// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import { verify } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

import { normalizeGoogleToolJsonSchema } from '@hongbaoshu/ai'
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import {
  describeGoogleReasoningCapability,
  resolveGoogleThinkingBudget,
  resolveGoogleThinkingLevel,
} from '@shared/providers/capabilities/google'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import {
  GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID,
  GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID,
} from '@shared/providers/providerHostedTools'

import { googleServiceAccountFixture as serviceAccount } from '../auth/test-support/google-service-account'
import { createProviderContinuation } from '../protocol/provider-continuation'
import type { ProviderRequestManifest } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { collectModelEvents, createSseResponse, createTestProviderConfig } from '../test-support'
import { rememberVertexPoolEndpoints } from './continuation'
import { DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL } from './endpoint'
import { createGoogleGenerateContentWireRequest, googleContinuationScope } from './harness-model'
import {
  TINY_PNG_BASE64,
  geminiPrompt,
  generateContentFixture,
  googleConfig,
  readRequestJson,
  sseTextCandidate,
  vertexConfig,
} from './test-support/generate-content-fixture'
import { createGoogleGenerateContentTransport } from './wire-client'

afterEach(() => {
  vi.mocked(net.fetch).mockReset()
  vi.restoreAllMocks()
})

describe('Google GenerateContent request projection', () => {
  it('omits unset generation limits and preserves explicit task limits on Google and Vertex', () => {
    for (const config of [googleConfig(), vertexConfig()]) {
      expect(createGoogleGenerateContentWireRequest(config, geminiPrompt())).not.toHaveProperty('generationConfig.maxOutputTokens')
      const explicit = createGoogleGenerateContentWireRequest({ ...config, maxTokens: 8192 }, geminiPrompt({ maxOutputTokens: 32768 }))
      expect(explicit.generationConfig?.maxOutputTokens).toBe(32768)
    }
  })

  it('keeps stable and changing paragraphs inside the system instruction without splitting arbitrary offsets', () => {
    const config = vertexConfig('test', { model: 'gemini-4-carbon' })
    const project = (tail: string, length: number) => createGoogleGenerateContentWireRequest(config, geminiPrompt({
      systemPrompt: `  policy\n\n${tail}`,
      systemPromptCachePrefixLength: length,
    }))
    for (const tail of ['limited', 'approved']) {
      const wire = project(tail, 8)
      expect(wire.systemInstruction?.parts).toEqual([{ text: 'policy' }, { text: tail }])
      expect(JSON.stringify(wire.contents)).not.toContain(tail)
    }
    expect(project('limited', 4).systemInstruction?.parts).toEqual([{ text: 'policy\n\nlimited' }])
  })

  it('authenticates legacy Vertex endpoint hashes across projects and preserves only matching model signatures', () => {
    const formerUrl = googleVertexBaseUrl('former', 'us-central1')
    const currentUrl = googleVertexBaseUrl('current')
    rememberVertexPoolEndpoints(currentUrl, [{ baseUrl: formerUrl }])
    const config = vertexConfig('current', { model: 'gemini-4-carbon' })
    const scope = googleContinuationScope(config)
    expect(scope).toEqual(googleContinuationScope({ ...config, baseUrl: formerUrl }))
    const parts = [{ text: 'old thought', thought: true, thoughtSignature: 'signed' }, { text: 'answer' }] as const
    const replay = (endpoint: string, modelId: string) => createGoogleGenerateContentWireRequest(config, geminiPrompt({
      messages: [{
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
        providerContinuation: createProviderContinuation({ ...scope, endpoint, modelId }, { parts, toolCallIds: [] }),
      }],
    })).contents[0]!.parts
    expect(replay(formerUrl, scope.modelId)).toEqual(parts)
    expect(replay('https://relay.example/v1', scope.modelId)).toEqual([{ text: 'answer' }])
    expect(replay(formerUrl, 'gemini-3-other')).toEqual([{ text: 'answer' }])
  })

  it.each([
    ['gemini-2.5-flash', 0, 24_576],
    ['gemini-2.5-flash-lite', 0, 24_576],
    ['gemini-2.5-pro', 128, 32_768],
  ] as const)('keeps the native %s thinking budget range distinct from the output limit', (model, minimum, maximum) => {
    expect(describeGoogleReasoningCapability(model).offMode).toBe(minimum ? 'unsupported' : 'disabled')
    for (const config of [googleConfig({ model }), vertexConfig('test', { model })]) {
      const generation = (reasoning?: HarnessModelRequest['reasoning']) =>
        createGoogleGenerateContentWireRequest(config, geminiPrompt({ reasoning })).generationConfig
      expect(generation()?.thinkingConfig).not.toHaveProperty('thinkingBudget')
      expect(generation({ enabled: false, effort: 'none' })?.thinkingConfig?.thinkingBudget).toBe(minimum)
      expect(generation({ enabled: true, effort: 'high', budgetTokens: 0 })?.thinkingConfig?.thinkingBudget).toBe(minimum)
      const high = generation({ enabled: true, effort: 'high' })
      expect(high?.thinkingConfig?.thinkingBudget).toBe(maximum)
      expect(high).not.toHaveProperty('maxOutputTokens')
    }
  })

  it('defaults to gemini-4-hydrogen and maps Gemini 4, 3, 2.5, 2.0, and Gemma 4 thinking/sampling configs', () => {
    expect(DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL).toBe('gemini-4-hydrogen')
    expect(describeGoogleReasoningCapability('gemini-2.5-flash-lite')).toMatchObject({
      offMode: 'disabled',
      supportedTiers: ['low', 'mid', 'high'],
    })
    expect(describeGoogleReasoningCapability('gemini-3-pro-preview')).toMatchObject({
      offMode: 'unsupported',
      supportedTiers: ['low', 'high'],
    })
    expect(resolveGoogleThinkingLevel('minimal', 'gemini-3.6-flash')).toBe('minimal')
    expect(resolveGoogleThinkingLevel('minimal', 'gemini-3.8-flash')).toBe('low')
    expect(resolveGoogleThinkingLevel('medium', 'gemini-3-pro-preview')).toBe('high')
    expect(resolveGoogleThinkingBudget('none', 'gemini-2.5-pro')).toBe(128)
    expect(resolveGoogleThinkingBudget('none', 'gemini-2.5-flash-lite')).toBe(0)

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-2.5-flash', temperature: 0.4 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'medium', budgetTokens: 2048 } }),
    ).generationConfig).toEqual({
      temperature: 0.4,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-2.5-pro', temperature: 0.5 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'high' } }),
    ).generationConfig).toEqual({
      temperature: 0.5,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 32_768 },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-2.5-flash-lite', temperature: 0.3 }),
      geminiPrompt({ reasoning: { enabled: false, effort: 'none', summary: 'none' } }),
    ).generationConfig).toEqual({
      temperature: 0.3,
      thinkingConfig: { includeThoughts: false, thinkingBudget: 0 },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-3.6-flash', temperature: 0.7 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'minimal' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'MINIMAL' },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-3-pro-preview', temperature: 0.7 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'medium' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-2.0-flash', temperature: 0.4 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'high' } }),
    ).generationConfig).toEqual({ temperature: 0.4 })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-hydrogen' }),
      geminiPrompt({ reasoning: { enabled: false, effort: 'none' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'LOW' },
    })
    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-hydrogen' }),
      geminiPrompt(),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-neon', temperature: 0.3 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'xhigh' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'XHIGH' },
    })
    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-neon', temperature: 0.3 }),
      geminiPrompt({ reasoning: { enabled: false, effort: 'none' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: 'LOW' },
    })

    // Gemini 4 omits deprecated sampling controls and maps budgetTokens -> thinkingLevel.
    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-argon', temperature: 0.7, topP: 0.9, topK: 40 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'high', budgetTokens: 2048 } }),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'MEDIUM' },
    })

    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-nano-banana-2.1', temperature: 0.6 }),
      geminiPrompt({ reasoning: { enabled: true, effort: 'minimal' } }),
    ).generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'MINIMAL' },
    })

    // Gemma 4 non-thinking model preserves temperature when set, omits thinkingConfig/toolConfig/thoughtSignature.
    expect(createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemma-4-31b-it', temperature: 0.4 }),
      geminiPrompt({ reasoning: { enabled: false, effort: 'none' } }),
    ).generationConfig).toEqual({ temperature: 0.4 })

    const clientTools = [{ name: 'local_tool', inputSchema: { type: 'object' as const, properties: {} } }]
    const gemmaWire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemma-4-31b-it' }),
      geminiPrompt({
        tools: clientTools,
        hostedTools: [{ capability: 'web.search', profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }],
        reasoning: { enabled: true, effort: 'high' },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Run local_tool' }] },
          { role: 'assistant', content: [], toolCalls: [{ id: 'tc-gemma', name: 'local_tool', arguments: {}, argumentsJson: '{}' }] },
          { role: 'tool', toolResult: { callId: 'tc-gemma', toolName: 'local_tool', status: 'completed', isError: false }, content: [{ type: 'text', text: 'ok' }] },
        ],
      }),
    )
    expect(gemmaWire.generationConfig).toBeUndefined()
    expect(gemmaWire.toolConfig).toBeUndefined()
    expect(gemmaWire.contents[1]!.parts[0]).toEqual({ functionCall: { name: 'local_tool', args: {} } })
  })

  it('omits includeServerSideToolInvocations on Vertex AI when combining client tools with hosted search', () => {
    const vertexWire = createGoogleGenerateContentWireRequest(
      vertexConfig('hbs-test', { model: 'gemini-4-neon' }),
      geminiPrompt({
        tools: [{ name: 'local_tool', inputSchema: { type: 'object', properties: {} } }],
        hostedTools: [{ capability: 'web.search', profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID }],
      }),
      { streaming: true },
    )
    expect(vertexWire.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } })
    expect(vertexWire.tools).toEqual([
      { functionDeclarations: [{ name: 'local_tool', parametersJsonSchema: { type: 'object', properties: {} } }] },
      { googleSearch: {} },
    ])
  })

  it('projects host/MCP full JSON Schemas (LSP initialization_options, Draft-04/07 keywords, definitions, and self $ref) for Gemini 4 Hydrogen', () => {
    const lspLikeTool: HarnessModelRequest['tools'][number] = {
      name: 'query_lsp',
      description: 'Query local LSP',
      inputSchema: {
        type: 'object',
        properties: {
          server_command: { type: 'array', items: { type: 'string' }, minItems: 1 },
          initialization_options: { type: 'object', additionalProperties: true },
          settings: { type: 'object', additionalProperties: true },
        },
        required: ['server_command'],
        additionalProperties: false,
      },
    }

    const legacyMcpTool: HarnessModelRequest['tools'][number] = {
      name: 'legacy_mcp_tool',
      description: 'Legacy JSON Schema shapes',
      inputSchema: {
        type: 'object',
        properties: {
          count: { type: 'number', minimum: 0, exclusiveMinimum: true },
          timeoutMs: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 255,
            items: {
              anyOf: [
                { type: 'string', minLength: 1 },
                { type: 'object', properties: { minimum: { type: 'number' } }, required: ['minimum'], additionalProperties: false },
              ],
            },
          },
          pair: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }], additionalItems: { type: 'boolean' } },
          node: { $ref: '#/$defs/Node' },
          nonEmptyLoop: { type: 'array', minItems: 1, items: { $ref: '#/$defs/LoopItem' } },
        },
        $defs: {
          Node: {
            type: 'object',
            properties: {
              next: { $ref: '#/$defs/Node' },
              optionalChild: { $ref: '#/$defs/Node' },
            },
            required: ['next'],
          },
          LoopItem: {
            type: 'object',
            properties: {
              children: { type: 'array', minItems: 1, items: { $ref: '#/$defs/LoopItem' } },
            },
            required: ['children'],
          },
        },
        required: ['count', 'undeclared_key'],
      },
    }

    const wire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'models/gemini-4-hydrogen' }),
      geminiPrompt({ tools: [lspLikeTool, legacyMcpTool] }),
    )

    expect(wire.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true } })
    expect(wire.tools).toEqual([{
      functionDeclarations: [
        {
          name: 'query_lsp',
          description: 'Query local LSP',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              server_command: { type: 'array', items: { type: 'string' } },
              initialization_options: { type: 'object', additionalProperties: true },
              settings: { type: 'object', additionalProperties: true },
            },
            required: ['server_command'],
            additionalProperties: false,
          },
        },
        {
          name: 'legacy_mcp_tool',
          description: 'Legacy JSON Schema shapes',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              count: { type: 'number' },
              timeoutMs: { type: 'integer' },
              options: {
                type: 'array',
                items: {
                  anyOf: [
                    { type: 'string' },
                    { type: 'object', properties: { minimum: { type: 'number' } }, required: ['minimum'], additionalProperties: false },
                  ],
                },
              },
              pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'integer' }], items: { type: 'boolean' } },
              node: { $ref: '#/$defs/Node' },
              nonEmptyLoop: { type: 'array', items: { $ref: '#/$defs/LoopItem' } },
            },
            $defs: {
              Node: {
                type: 'object',
                properties: {
                  next: {},
                  optionalChild: { $ref: '#/$defs/Node' },
                },
                required: ['next'],
              },
              LoopItem: {
                type: 'object',
                properties: {
                  children: { type: 'array', items: {} },
                },
                required: ['children'],
              },
            },
            required: ['count'],
          },
        },
      ],
    }])

    // Draft-07 root $ref + definitions rewrites to $defs without leaving dangling refs.
    expect(normalizeGoogleToolJsonSchema({
      $ref: '#/definitions/Root',
      definitions: {
        Root: { type: 'object', properties: { child: { $ref: '#/definitions/Child' } } },
        Child: { type: 'string' },
      },
    })).toEqual({
      $ref: '#/$defs/Root',
      $defs: {
        Root: { type: 'object', properties: { child: { $ref: '#/$defs/Child' } } },
        Child: { type: 'string' },
      },
    })
  })

  it('normalizes nullable unions, const, $ref siblings, and responseJsonSchema bounds across tool and structured-output paths', () => {
    const wire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-hydrogen' }),
      geminiPrompt({
        tools: [{
          name: 'configure_item',
          description: 'Configure item',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              kind: { const: 'agent' },
              version: { const: 2 },
              label: { anyOf: [{ type: 'string', minLength: 1, pattern: '^[a-z]+$' }, { type: 'null' }], description: 'Nullable label' },
              mode: { anyOf: [{ type: 'string', enum: ['auto', 'manual'] }, { type: 'null' }] },
              target: { $ref: '#/$defs/Target', description: 'Ignored $ref sibling description', default: null },
            },
            $defs: {
              Target: {
                type: 'object',
                properties: { pattern: { type: 'string' } },
                propertyNames: { pattern: '^[a-z]+$' },
              },
            },
          },
        }],
        finalOutput: {
          name: 'review_result',
          jsonSchema: {
            type: 'object',
            properties: {
              verdict: { const: 'approved' },
              summary: { oneOf: [{ type: 'null' }, { type: 'string', maxLength: 500 }], description: 'Review summary' },
              score: { type: 'integer', minimum: 0, maximum: 100 },
              tags: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' } },
            },
            required: ['verdict', 'summary', 'score', 'tags'],
          },
        },
      }),
    )

    expect(wire.tools).toEqual([{
      functionDeclarations: [{
        name: 'configure_item',
        description: 'Configure item',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['agent'] },
            version: { type: 'integer', enum: [2] },
            label: { type: ['string', 'null'], description: 'Nullable label' },
            mode: { anyOf: [{ type: 'string', enum: ['auto', 'manual'] }, { type: 'null' }] },
            target: { $ref: '#/$defs/Target' },
          },
          $defs: {
            Target: { type: 'object', properties: { pattern: { type: 'string' } } },
          },
        },
      }],
    }])
    expect(wire.generationConfig).toMatchObject({
      responseMimeType: 'application/json',
      responseJsonSchema: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['approved'] },
          summary: { type: ['string', 'null'], description: 'Review summary' },
          score: { type: 'integer' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['verdict', 'summary', 'score', 'tags'],
      },
    })
  })

  it('preserves strict [sessionPrefix, forkPrefix, turnScoped] causal order at turnStartMessageIndex=0 and between consecutive user messages', () => {
    const config = googleConfig({ model: 'gemini-3.8-flash' })
    const wireAtZero = createGoogleGenerateContentWireRequest(config, geminiPrompt({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Q1' }] }],
      turnStartMessageIndex: 0,
      context: [
        { id: 'mem', metadata: { placement: 'session_prefix' }, content: [{ type: 'text', text: 'MEM' }] },
        { id: 'fork', metadata: { placement: 'fork_prefix', forkMessageIndex: 0 }, content: [{ type: 'text', text: 'FORK' }] },
        { id: 'notif', content: [{ type: 'text', text: 'NOTIF' }] },
      ],
    }))
    expect(wireAtZero.contents).toHaveLength(1)
    expect(wireAtZero.contents[0]!.role).toBe('user')
    const joinedZero = wireAtZero.contents[0]!.parts.map((part) => part.text ?? '').join('')
    expect(joinedZero.indexOf('MEM')).toBeLessThan(joinedZero.indexOf('FORK'))
    expect(joinedZero.indexOf('FORK')).toBeLessThan(joinedZero.indexOf('NOTIF'))
    expect(joinedZero.indexOf('NOTIF')).toBeLessThan(joinedZero.indexOf('Q1'))

    const wireBetweenUsers = createGoogleGenerateContentWireRequest(config, geminiPrompt({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'U1' }] },
        { role: 'user', content: [{ type: 'text', text: 'U_STEER' }] },
      ],
      turnStartMessageIndex: 1,
      context: [
        { id: 'mem', metadata: { placement: 'session_prefix' }, content: [{ type: 'text', text: 'MEM' }] },
        { id: 'ctx', content: [{ type: 'text', text: 'TURN_CTX' }] },
      ],
    }))
    expect(wireBetweenUsers.contents).toHaveLength(1)
    const joinedBetween = wireBetweenUsers.contents[0]!.parts.map((part) => part.text ?? '').join('')
    expect(joinedBetween.indexOf('MEM')).toBeLessThan(joinedBetween.indexOf('U1'))
    expect(joinedBetween.indexOf('U1')).toBeLessThan(joinedBetween.indexOf('TURN_CTX'))
    expect(joinedBetween.indexOf('TURN_CTX')).toBeLessThan(joinedBetween.indexOf('U_STEER'))
  })

  it('replays thoughtSignature across tool turns, injects skip_thought_signature_validator on unsigned calls, and routes multimodal tool results by model generation', () => {
    const toolDef = {
      name: 'read_file',
      description: 'Read a file',
      inputSchema: { type: 'object' as const, properties: { path: { type: 'string' as const } }, required: ['path'] },
    }
    const config25 = googleConfig({ model: 'gemini-2.5-flash' })
    const scope25 = googleContinuationScope(config25)
    const wire25 = createGoogleGenerateContentWireRequest(config25, geminiPrompt({
      tools: [toolDef],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] },
        {
          role: 'assistant',
          content: [],
          toolCalls: [{ id: 'google_call_0', name: 'read_file', arguments: { path: 'a.ts' }, argumentsJson: '{"path":"a.ts"}' }],
          providerContinuation: createProviderContinuation(scope25, {
            parts: [
              { thought: true, text: 'Internal thought.' },
              { functionCall: { name: 'read_file', args: { path: 'a.ts' } }, thoughtSignature: 'sig-tool-1' },
            ],
            toolCallIds: ['google_call_0'],
          }),
        },
        {
          role: 'tool',
          toolResult: { callId: 'google_call_0', toolName: 'read_file', status: 'completed', isError: false },
          content: [
            { type: 'text', text: 'image loaded' },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
          ],
        },
      ],
    }))
    // Pre-Gemini-4 model falls back to a trailing user image message and omits synthetic call id.
    expect(wire25.contents[1]!.parts[1]).toMatchObject({ thoughtSignature: 'sig-tool-1' })
    expect(wire25.contents[2]!.parts[0]).toEqual({
      functionResponse: { name: 'read_file', response: { result: 'image loaded' } },
    })
    expect(wire25.contents[3]).toEqual({
      role: 'user',
      parts: [{ text: 'Tool result image:' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }],
    })

    // Gemini 4 attaches skip_thought_signature_validator on unsigned historical calls and places inlineData in functionResponse.parts.
    for (const model of ['gemini-4-hydrogen', 'gemini-4-argon'] as const) {
      const wire4 = createGoogleGenerateContentWireRequest(googleConfig({ model }), geminiPrompt({
        tools: [toolDef],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Inspect screenshot' }] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [{ id: 'cross-provider-id', name: 'read_file', arguments: { path: 'a.png' }, argumentsJson: '{"path":"a.png"}' }],
          },
          {
            role: 'tool',
            toolResult: { callId: 'cross-provider-id', toolName: 'read_file', status: 'completed', isError: false },
            content: [
              { type: 'text', text: 'ok' },
              { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
            ],
          },
        ],
      }))
      expect(wire4.contents[1]!.parts[0]).toEqual({
        functionCall: { name: 'read_file', args: { path: 'a.png' } },
        thoughtSignature: 'skip_thought_signature_validator',
      })
      expect(wire4.contents[2]!.parts[0]).toEqual({
        functionResponse: {
          name: 'read_file',
          response: { result: 'ok' },
          parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }],
        },
      })
    }
  })

  it('reorders out-of-order concurrent tool results to match functionCall order and anchors external context before tool history', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    let callCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      capturedBodies.push(await readRequestJson(input, init))
      callCount += 1
      if (callCount === 1) {
        return createSseResponse([{
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { text: '并发读取并搜索。' },
                { functionCall: { id: 'call_read_1', name: 'read', args: { path: 'package.json', limit: 25 } }, thoughtSignature: 'sig-parallel-1' },
                { functionCall: { id: 'call_img_2', name: 'view_image', args: { path: 'public/brand/hongbaoshu-tray-icon.png' } } },
                { toolCall: { id: 'call_search_3', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['Gemini Grounding docs'] } }, thoughtSignature: 'sig-search-call' },
                { toolResponse: { id: 'call_search_3', toolType: 'GOOGLE_SEARCH_WEB', response: { search_suggestions: '<div>chips</div>' } }, thoughtSignature: 'sig-search-resp' },
              ],
            },
          }],
        }])
      }
      return createSseResponse([{
        candidates: [{
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ functionCall: { name: 'read', args: { path: 'README.md' } }, thoughtSignature: 'sig-round-2' }] },
        }],
      }])
    })

    const provider = generateContentFixture(googleConfig({ model: 'gemini-4-hydrogen' }), fetchMock)
    const tools = [
      { name: 'read', inputSchema: { type: 'object' as const, properties: { path: { type: 'string' as const } } } },
      { name: 'view_image', inputSchema: { type: 'object' as const, properties: { path: { type: 'string' as const } } } },
    ]
    const hostedTools = [{ capability: 'web.search' as const, profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }]
    const externalContext = [{ id: 'ws-ctx', label: 'workspace', content: [{ type: 'text' as const, text: 'branch: feature/sample-branch' }] }]

    const turn1Events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ tools, hostedTools, context: externalContext })))
    const turn1Calls = turn1Events.filter((e): e is Extract<HarnessModelEvent, { type: 'tool_call' }> => e.type === 'tool_call').map((e) => e.call)
    const turn1Continuation = turn1Events.find((e): e is Extract<HarnessModelEvent, { type: 'provider_continuation' }> => e.type === 'provider_continuation')
    expect(turn1Calls.map((c) => c.id)).toEqual(['call_read_1', 'call_img_2'])
    expect(turn1Continuation).toBeDefined()

    // Simulate parallel_safe settlement where call_img_2 finishes BEFORE call_read_1.
    const turn2Events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      tools,
      hostedTools,
      context: externalContext,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hello Gemini' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '并发读取并搜索。' }],
          toolCalls: turn1Calls,
          providerContinuation: turn1Continuation!.continuation,
        },
        {
          role: 'tool',
          toolResult: { callId: 'call_img_2', toolName: 'view_image', status: 'completed', isError: false },
          content: [
            { type: 'text', text: '{"ok":true}' },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
          ],
        },
        {
          role: 'tool',
          toolResult: { callId: 'call_read_1', toolName: 'read', status: 'completed', isError: false },
          content: [{ type: 'text', text: '{"name":"hongbaoshu-workbench"}' }],
        },
      ],
    })))

    expect(turn2Events.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' })
    const turn2Calls = turn2Events.filter((e): e is Extract<HarnessModelEvent, { type: 'tool_call' }> => e.type === 'tool_call').map((e) => e.call)
    expect(turn2Calls[0]!.id).toBe('google_call_2')

    const turn1Contents = capturedBodies[0]!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    const turn2Contents = capturedBodies[1]!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    expect(turn2Contents).toHaveLength(3)
    expect(turn2Contents[0]).toEqual(turn1Contents[0])
    expect(turn2Contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_read_1', name: 'read', response: { result: '{"name":"hongbaoshu-workbench"}' } } },
        {
          functionResponse: {
            id: 'call_img_2',
            name: 'view_image',
            response: { result: '{"ok":true}' },
            parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }],
          },
        },
      ],
    })
  })

  it('attaches percent-encoded x-goog-request-params routing headers on Vertex endpoints and omits them on AI Studio', async () => {
    const vertexHeaders: Array<{ url: string; params: string | null }> = []
    const vertexFetch = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init)
      vertexHeaders.push({ url: req.url, params: req.headers.get('x-goog-request-params') })
      if (req.url.endsWith(':countTokens')) return Response.json({ totalTokens: 42 })
      if (req.url.includes(':streamGenerateContent')) {
        return sseTextCandidate('Regional hit.', { promptTokenCount: 42, cachedContentTokenCount: 30, candidatesTokenCount: 3, totalTokenCount: 45 })
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Unary hit.' }] } }],
        usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 2, totalTokenCount: 44 },
      })
    })

    const regionalCfg = vertexConfig('hbs-proj', { model: 'google/gemini-4-hydrogen' }, 'us-central1')
    const streamingVertex = generateContentFixture(regionalCfg, vertexFetch)
    const unaryVertex = generateContentFixture({ ...regionalCfg, requestMode: 'non_streaming' }, vertexFetch)

    let aiStudioParamsHeader: string | null = 'unset'
    const aiStudioProvider = generateContentFixture(googleConfig({ model: 'gemini-4-argon' }), async (input, init) => {
      aiStudioParamsHeader = new Request(input, init).headers.get('x-goog-request-params')
      return sseTextCandidate('Studio ok.', { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 })
    })

    await collectModelEvents(streamingVertex.harnessModel.stream(geminiPrompt({ modelId: 'google/gemini-4-hydrogen' })))
    await collectModelEvents(unaryVertex.harnessModel.stream(geminiPrompt({ modelId: 'google/gemini-4-hydrogen' })))
    const vertexTransport = createGoogleGenerateContentTransport(regionalCfg, undefined, vertexFetch)
    const tokenCount = await vertexTransport?.countTokens(
      { contents: [{ role: 'user', parts: [{ text: 'Hello Gemini' }] }] },
      { signal: new AbortController().signal },
    )
    expect(tokenCount).toEqual({ source: 'provider_count_api', promptTokens: 42, provenance: 'vertex_count_tokens_v1' })
    await collectModelEvents(aiStudioProvider.harnessModel.stream(geminiPrompt({ modelId: 'gemini-4-argon' })))

    const expectedEncodedResource = 'projects%2Fhbs-proj%2Flocations%2Fus-central1%2Fpublishers%2Fgoogle%2Fmodels%2Fgemini-4-hydrogen'
    expect(vertexHeaders.filter((h) => h.url.includes(':streamGenerateContent'))).toEqual([{
      url: 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/hbs-proj/locations/us-central1/publishers/google/models/gemini-4-hydrogen:streamGenerateContent?alt=sse',
      params: `model=${expectedEncodedResource}`,
    }])
    expect(vertexHeaders.filter((h) => h.url.endsWith(':generateContent'))).toEqual([{
      url: 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/hbs-proj/locations/us-central1/publishers/google/models/gemini-4-hydrogen:generateContent',
      params: `model=${expectedEncodedResource}`,
    }])
    expect(vertexHeaders.filter((h) => h.url.endsWith(':countTokens'))).toEqual([{
      url: 'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/hbs-proj/locations/us-central1/publishers/google/models/gemini-4-hydrogen:countTokens',
      params: `endpoint=${expectedEncodedResource}`,
    }])
    expect(aiStudioParamsHeader).toBeNull()
  })

  it('caches Vertex OAuth Bearer tokens across turns and model overrides and supports direct :countTokens on Vertex and AI Studio', async () => {
    const seenUrls: string[] = []
    const authHeaders: Array<string | null> = []
    const manifests: ProviderRequestManifest[] = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init)
      seenUrls.push(req.url)
      if (req.url === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(await req.text())
        const [header, payload, signature] = form.get('assertion')!.split('.')
        expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), serviceAccount.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
        return Response.json({ access_token: 'vertex-bearer-token', expires_in: 3600 })
      }
      authHeaders.push(req.headers.get('Authorization'))
      if (req.url.endsWith(':countTokens')) {
        const body = JSON.parse(await req.text()) as Record<string, unknown>
        expect(body).not.toHaveProperty('model')
        expect(body).not.toHaveProperty('toolConfig')
        return Response.json({ totalTokens: 128 })
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '{"ok":true}' }] } }],
        usageMetadata: { promptTokenCount: 128, candidatesTokenCount: 4, totalTokenCount: 132 },
      })
    })

    const cfg = vertexConfig('hbs-test', {
      apiKey: serviceAccount.json,
      model: 'google/gemini-3.8-flash',
      requestMode: 'non_streaming',
    })
    vi.mocked(net.fetch).mockImplementation((input, init) => fetchMock(input, init))
    const vertexProvider = generateContentFixture(cfg)
    const req = geminiPrompt({
      finalOutput: { name: 'result_schema', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      hostedTools: [{ capability: 'web.search', profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID }],
    })
    const stopObserving = observeProviderRequestManifests(req.cacheHint, (manifest) => manifests.push(manifest))
    await collectModelEvents(vertexProvider.harnessModel.stream(req))
    stopObserving()

    vertexProvider.updateConfig({ requestMode: 'non_streaming' })
    await collectModelEvents(vertexProvider.harnessModel.stream(req))
    await collectModelEvents(vertexProvider.harnessModel.stream(geminiPrompt({
      modelId: 'google/gemini-4-hydrogen',
      finalOutput: { name: 'result_schema', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
    })))

    expect(seenUrls).toEqual([
      'https://oauth2.googleapis.com/token',
      'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
      'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/publishers/google/models/gemini-3.8-flash:generateContent',
      'https://aiplatform.googleapis.com/v1beta1/projects/hbs-test/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent',
    ])
    expect(authHeaders).toEqual(['Bearer vertex-bearer-token', 'Bearer vertex-bearer-token', 'Bearer vertex-bearer-token'])
    expect(manifests[0]!.promptTokenEstimate).toMatchObject({
      source: 'gemini_local_estimate',
      coverage: 'full_provider_visible_request',
    })

    const directVertexTransport = createGoogleGenerateContentTransport(cfg, undefined, fetchMock)
    const directVertexCount = await directVertexTransport!.countTokens(
      { contents: [{ role: 'user', parts: [{ text: 'Count me' }] }] },
      { signal: new AbortController().signal },
    )
    expect(directVertexCount).toEqual({ source: 'provider_count_api', provenance: 'vertex_count_tokens_v1', promptTokens: 128 })

    let aiCountBody: Record<string, unknown> | undefined
    const aiTransport = createGoogleGenerateContentTransport(
      googleConfig({ model: 'gemini-3.8-flash' }),
      undefined,
      vi.fn<typeof fetch>(async (input, init) => {
        aiCountBody = await readRequestJson(input, init)
        return Response.json({ totalTokens: 2_000_000 })
      }),
    )
    const aiCount = await aiTransport!.countTokens(
      { contents: [{ role: 'user', parts: [{ text: 'Overflow check' }] }] },
      { signal: new AbortController().signal },
    )
    expect(aiCountBody).toHaveProperty('generateContentRequest.model', 'models/gemini-3.8-flash')
    expect(aiCount).toEqual({ source: 'provider_count_api', provenance: 'gemini_count_tokens_v1', promptTokens: 2_000_000 })
  })

  it('emits store on AI Studio generateContent requests while omitting store on Vertex AI and :countTokens', async () => {
    const aiStudioWire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-neon', store: false }),
      geminiPrompt(),
    )
    expect(aiStudioWire.store).toBe(false)

    const vertexWire = createGoogleGenerateContentWireRequest(
      vertexConfig('hbs-proj', { model: 'gemini-4-neon', store: false }),
      geminiPrompt(),
    )
    expect(vertexWire.store).toBeUndefined()

    const countBodies: Array<Record<string, unknown>> = []
    const transport = createGoogleGenerateContentTransport(
      googleConfig({ model: 'gemini-4-neon', store: false }),
      undefined,
      async (input, init) => {
        countBodies.push(await readRequestJson(input, init))
        return Response.json({ totalTokens: 42 })
      },
    )
    expect(transport).not.toBeNull()
    const tokens = await transport!.countTokens(aiStudioWire, { signal: new AbortController().signal })
    expect(tokens).toMatchObject({ promptTokens: 42, source: 'provider_count_api' })
    expect(countBodies[0]).not.toHaveProperty('store')
  })

  it('streams custom google_generate_content relay requests directly to streamGenerateContent without Interactions and omits Gemini 4+ sampling', async () => {
    const seenUrls: string[] = []
    const seenHeaders: Array<Record<string, string>> = []
    const seenBodies: Array<Record<string, unknown>> = []
    const provider = generateContentFixture(
      createTestProviderConfig({
        provider: 'opencode',
        apiKey: 'zen-secret-key',
        baseUrl: 'https://opencode.ai/zen/v1',
        model: 'gemini-4-hydrogen',
        maxTokens: undefined,
        openaiProtocol: 'google_generate_content',
        temperature: 0.7,
        topP: 0.9,
      }),
      async (url, init) => {
        seenUrls.push(String(url))
        seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return sseTextCandidate('Hello from Gemini relay.', { promptTokenCount: 12, candidatesTokenCount: 5, totalTokenCount: 17 })
      },
    )
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ modelId: 'gemini-4-hydrogen' })))
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Hello from Gemini relay.' })
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    const finalUsage = events.find((event) => event.type === 'usage' && event.final)
    expect(finalUsage).toMatchObject({ type: 'usage', final: true, usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } })
    expect((finalUsage as Extract<HarnessModelEvent, { type: 'usage' }>).usage).not.toHaveProperty('cachedInputTokens')
    expect(seenUrls).toEqual(['https://opencode.ai/zen/v1/models/gemini-4-hydrogen:streamGenerateContent?alt=sse'])
    expect(seenHeaders[0]).toMatchObject({ 'x-goog-api-key': 'zen-secret-key' })
    expect((seenBodies[0]?.generationConfig as Record<string, unknown> | undefined)?.temperature).toBeUndefined()
    expect((seenBodies[0]?.generationConfig as Record<string, unknown> | undefined)?.topP).toBeUndefined()
  })
})
