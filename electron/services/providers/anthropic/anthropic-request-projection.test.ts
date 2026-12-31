// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { AnthropicWireRequest } from './harness-contract'
import {
  snapshotHarnessFinalOutput,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import { createHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import { describe, expect, it, vi } from 'vitest'

import type { ProviderConfig } from '../../ai/types'
import * as chatStoredFile from '../../persistence/chat-stored-file'
import { bindProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { createTestProviderConfig } from '../test-support'
import {
  createAnthropicHarnessModelRequest,
  projectHarnessModelRequestToAnthropicMessages,
  type AnthropicHarnessModelTransport,
} from './anthropic-harness-model'
import {
  CONFIG,
  FINAL_OUTPUT,
  anthropicConfig,
  collectModelEvents,
  contentBlocks,
  createModelWithTransport,
  finalMessage,
  immediateStream,
  modelRequest,
  text,
  toolCall,
  toolResult,
} from './test-support/anthropic-harness-fixture'

describe('Anthropic request projection — messages, tools, and output budgets', () => {
  it('projects leading system text, multimodal user/context tails, tools, and cache settings', () => {
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      systemPrompt: 'Host system',
      maxOutputTokens: 512,
      messages: [
        { role: 'system', content: [text('Session system')] },
        {
          role: 'user',
          content: [
            text('Where am I?'),
            { type: 'image', source: { type: 'url', url: 'https://example.com/map.png' }, detail: 'high' },
          ],
        },
      ],
      context: [{
        id: 'location',
        label: 'Current position',
        content: [
          text('Entrance A'),
          { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'aGVsbG8=' } },
        ],
      }],
      tools: [{
        name: 'lookup_location',
        description: 'Look up a location.',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      }],
    }))

    expect(wire.system).toEqual([{ type: 'text', text: 'Host system\n\nSession system', cache_control: { type: 'ephemeral' } }])
    expect(wire.max_tokens).toBe(512)
    expect(wire.cache_control).toEqual({ type: 'ephemeral' })
    expect(wire.tools).toEqual([expect.objectContaining({ name: 'lookup_location' })])
    expect(wire.tool_choice).toEqual({ type: 'auto' })
    expect(wire.messages).toHaveLength(2)
    expect(wire.messages[0]?.role).toBe('user')
    expect(contentBlocks(wire.messages[0]!).map((block) => block.type)).toEqual(['text', 'image'])
    expect(wire.messages[1]?.role).toBe('user')
    expect(contentBlocks(wire.messages[1]!).map((block) => block.type)).toEqual(['text', 'text', 'image', 'text'])
  })

  it('uses model capacities and explicit limits without inferring a ceiling from a gateway or thinking budget', () => {
    const config = anthropicConfig({ maxTokens: undefined })
    expect(createAnthropicHarnessModelRequest(config, modelRequest()).max_tokens).toBe(128_000)
    expect(createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-sonnet-4-5-20250929', maxTokens: undefined }),
      modelRequest({ modelId: 'claude-sonnet-4-5-20250929' }),
    ).max_tokens).toBe(64_000)
    expect(createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-3-7-sonnet-20250219', maxTokens: undefined }),
      modelRequest({ modelId: 'claude-3-7-sonnet-20250219' }),
    ).max_tokens).toBe(64_000)
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ maxTokens: 12_345 }), modelRequest()).max_tokens).toBe(12_345)
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ maxTokens: 12_345 }), modelRequest({ maxOutputTokens: 2_345 })).max_tokens).toBe(2_345)
    const custom = anthropicConfig({ baseUrl: 'https://gateway.test', maxTokens: undefined })
    expect(createAnthropicHarnessModelRequest(custom, modelRequest())).not.toHaveProperty('max_tokens')
    const thinking = createAnthropicHarnessModelRequest(custom, modelRequest({
      reasoning: { enabled: true, effort: 'high', budgetTokens: 20_000 },
    }))
    expect(thinking).not.toHaveProperty('max_tokens')
    expect(thinking.thinking).toMatchObject({ type: 'enabled', budget_tokens: 20_000 })
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ baseUrl: 'https://gateway.test', maxTokens: 19_000 }), modelRequest()).max_tokens).toBe(19_000)
  })

  it('keeps native Messages capacities scoped to the actual provider and endpoint', () => {
    const project = (provider: string, model: string, baseUrl?: string, protocolAdapterId?: string) =>
      createAnthropicHarnessModelRequest(anthropicConfig({ provider, model, baseUrl, protocolAdapterId, maxTokens: undefined }), modelRequest({ modelId: model }))
    expect(project('deepseek', 'deepseek-flash', 'https://api.deepseek.com/anthropic')).not.toHaveProperty('max_tokens')
    expect(project('moonshotai', 'kimi-k3.1-pro', 'https://api.moonshot.cn/anthropic')).toHaveProperty('max_tokens', 1_048_576)
    expect(project('moonshotai', 'kimi-k3.2-flash', 'https://api.moonshot.cn/anthropic')).toHaveProperty('max_tokens', 1_048_576)
    expect(project('moonshotai', 'kimi-k3', 'https://api.moonshot.ai/anthropic/v1')).toHaveProperty('max_tokens', 1_048_576)
    expect(project('moonshotai', 'kimi-k3', 'https://relay.example/anthropic')).not.toHaveProperty('max_tokens')
    expect(project('moonshotai', 'kimi-k3', 'https://api.moonshot.cn/anthropic', 'test:adapter')).not.toHaveProperty('max_tokens')
    expect(project('anthropic', 'claude-opus-4-99')).not.toHaveProperty('max_tokens')
    expect(project('minimax', 'MiniMax-future')).not.toHaveProperty('max_tokens')
  })

  it('appends a compaction instruction after external context without rewriting the wire prefix', () => {
    const prefix = {
      systemPrompt: 'Stable system',
      messages: [
        { role: 'user' as const, content: [text('Keep this.')] },
        { role: 'assistant' as const, content: [text('Kept.')] },
      ],
      context: [{ id: 'workspace', content: [text('branch=main')] }],
      tools: [{ name: 'lookup', inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false } }],
    } satisfies Partial<HarnessModelRequest>
    const normal = createAnthropicHarnessModelRequest(CONFIG, modelRequest(prefix))
    const compact = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      ...prefix,
      trailingUserInstruction: 'Create the continuation summary.',
    }))

    expect(compact.messages.slice(0, normal.messages.length)).toEqual(normal.messages)
    expect(compact.messages.at(-1)).toEqual({ role: 'user', content: 'Create the continuation summary.' })
    expect(compact.system).toEqual(normal.system)
    expect(compact.tools).toEqual(normal.tools)
    expect(compact.cache_control).toEqual(normal.cache_control)
  })

  it.each(['cancelled', 'indeterminate'] as const)('projects an invalid-argument call with its recorded %s result after a valid peer', (status) => {
    const invalid: HarnessToolCall = { id: 'invalid-input', name: 'read', arguments: null, argumentsJson: '[1,2]' }
    const valid = toolCall('valid-input')
    const wire = projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages: [
      { role: 'user', content: [text('Read records.')] },
      { role: 'assistant', content: [], toolCalls: [invalid, valid] },
      toolResult(invalid, `Recorded ${status} result.`, status),
      toolResult(valid, 'Record contents.'),
    ] }))
    const assistant = contentBlocks(wire[1]!)
    const results = contentBlocks(wire[2]!)
    expect(assistant).toContainEqual({ type: 'text', text: `[Invalid-argument tool call: ${JSON.stringify({
      id: invalid.id, name: invalid.name, argumentsJson: invalid.argumentsJson,
    })}]` })
    expect(assistant.filter((block) => block.type === 'tool_use')).toHaveLength(1)
    expect(results[0]).toMatchObject({ type: 'tool_result', tool_use_id: assistant.find((block) => block.type === 'tool_use')!.id })
    expect(results.slice(1)).toEqual([
      { type: 'text', text: `[Recorded tool result: ${JSON.stringify({ callId: invalid.id, status })}]` },
      { type: 'text', text: `Recorded ${status} result.` },
    ])
  })

  it('rejects a completed result paired with invalid arguments', () => {
    const invalid: HarnessToolCall = { id: 'invalid-input', name: 'read', arguments: null, argumentsJson: '[1]' }
    expect(() => projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages: [
      { role: 'user', content: [text('Read records.')] },
      { role: 'assistant', content: [], toolCalls: [invalid] },
      toolResult(invalid, 'Claimed success.'),
    ] }))).toThrow(/invalid arguments cannot have a successful result/u)
  })

  it('groups and reorders all results from one assistant tool transaction', () => {
    const first = toolCall('same', 'read')
    const second = toolCall('other', 'grep')
    const messages: HarnessModelMessage[] = [
      { role: 'user', content: [text('Inspect both.')] },
      { role: 'assistant', content: [text('Checking.')], toolCalls: [first, second] },
      toolResult(second, 'second result'),
      toolResult(first, 'first result'),
    ]
    const wire = projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages }))

    expect(wire).toHaveLength(3)
    const assistantBlocks = contentBlocks(wire[1]!)
    const resultBlocks = contentBlocks(wire[2]!)
    expect(assistantBlocks.map((block) => block.type)).toEqual(['text', 'tool_use', 'tool_use'])
    expect(resultBlocks.map((block) => block.type)).toEqual(['tool_result', 'tool_result'])
    expect(resultBlocks.map((block) => block.tool_use_id)).toEqual(
      assistantBlocks.slice(1).map((block) => block.id),
    )
    expect(resultBlocks.map((block) => block.content)).toEqual([
      [{ type: 'text', text: 'first result' }],
      [{ type: 'text', text: 'second result' }],
    ])
  })

  it('namespaces repeated historical call ids deterministically without rewriting an appended prefix', () => {
    const repeated = toolCall('toolu_same', 'read')
    const history: HarnessModelMessage[] = [
      { role: 'user', content: [text('First')] },
      { role: 'assistant', content: [], toolCalls: [repeated] },
      toolResult(repeated, 'one'),
      { role: 'assistant', content: [], toolCalls: [repeated] },
      toolResult(repeated, 'two'),
    ]
    const first = projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages: history }))
    const appended = projectHarnessModelRequestToAnthropicMessages(modelRequest({
      messages: [...history, { role: 'user', content: [text('Continue')] }],
    }))
    const ids = first.flatMap((message) => contentBlocks(message).flatMap((block) => (
      block.type === 'tool_use' ? [block.id] : []
    )))

    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    expect(JSON.stringify(appended.slice(0, first.length))).toBe(JSON.stringify(first))
    expect(projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages: history })))
      .toEqual(first)
  })

  it.each([
    ['missing result', [
      { role: 'assistant', content: [], toolCalls: [toolCall('missing')] },
    ]],
    ['orphan result', [toolResult(toolCall('orphan'), 'bad')]],
    ['mismatched name', [
      { role: 'assistant', content: [], toolCalls: [toolCall('mismatch', 'read')] },
      {
        ...toolResult(toolCall('mismatch', 'grep'), 'bad'),
        toolResult: { callId: 'mismatch', toolName: 'grep', status: 'completed', isError: false },
      },
    ]],
    ['inconsistent error state', [
      { role: 'assistant', content: [], toolCalls: [toolCall('error-state')] },
      {
        role: 'tool',
        content: [text('bad')],
        toolResult: { callId: 'error-state', toolName: 'read', status: 'failed', isError: false },
      },
    ]],
    ['duplicate batch id', [
      { role: 'assistant', content: [], toolCalls: [toolCall('duplicate'), toolCall('duplicate')] },
    ]],
  ] satisfies readonly (readonly [string, readonly HarnessModelMessage[]])[])('%s fails closed', (_name, messages) => {
    expect(() => projectHarnessModelRequestToAnthropicMessages(modelRequest({ messages })))
      .toThrow(/Invalid Harness Core Anthropic projection/u)
  })

  it('rejects non-leading system messages and unsafe image URLs while allowing long HTTPS URLs', () => {
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [
        { role: 'user', content: [text('hello')] },
        { role: 'system', content: [text('late')] },
      ],
    }))).toThrow(/system messages must precede/u)
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [{
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: 'http://example.com/a.png' } }],
      }],
    }))).toThrow(/credential-free HTTPS/u)
    const longHttpsUrl = `https://example.com/a.png?sig=${'x'.repeat(12_000)}`
    expect(createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [{
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: longHttpsUrl } }],
      }],
    })).messages).toHaveLength(1)
  })

  it('omits empty or whitespace-only text blocks across user media, assistant tool calls, tool results, and native replay', () => {
    const scope = { provider: CONFIG.provider, protocol: 'anthropic-messages' as const, modelId: CONFIG.model!, endpoint: 'https://api.anthropic.com' }
    const nativeCall = toolCall('call_empty_text', 'read', { path: 'README.md' })
    const portableCall = toolCall('call_portable_empty', 'read', { path: 'README.md' })
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [
        {
          role: 'user',
          content: [
            text(''),
            text('   \n\t '),
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
        {
          role: 'assistant',
          content: [text('   ')],
          toolCalls: [nativeCall],
          providerContinuation: createProviderContinuation(scope, {
            content: [
              { type: 'thinking', thinking: 'Inspecting image.', signature: 'sig-1' },
              { type: 'text', text: '  ' },
              { type: 'tool_use', id: 'call_empty_text', name: 'read', input: { path: 'README.md' } },
            ],
            stopReason: 'tool_use',
          }),
        },
        toolResult(nativeCall, '   '),
        { role: 'assistant', content: [text('')], toolCalls: [portableCall] },
        toolResult(portableCall, ''),
      ],
    }))

    expect(wire.messages).toEqual([
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Inspecting image.', signature: 'sig-1' },
          { type: 'tool_use', id: 'call_empty_text', name: 'read', input: { path: 'README.md' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_empty_text', content: '' }] },
      { role: 'assistant', content: [expect.objectContaining({ type: 'tool_use', name: 'read' })] },
      { role: 'user', content: [expect.objectContaining({ type: 'tool_result', content: '' })] },
    ])
  })

  it('skips continuation-only empty assistant messages when replayed across models or unsigned thinking', () => {
    const foreignScope = {
      provider: CONFIG.provider,
      protocol: 'anthropic-messages' as const,
      modelId: 'claude-opus-4-6',
      endpoint: 'https://api.anthropic.com',
    }
    const sameScope = {
      provider: CONFIG.provider,
      protocol: 'anthropic-messages' as const,
      modelId: CONFIG.model!,
      endpoint: 'https://api.anthropic.com',
    }
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [
        { role: 'user', content: [text('Search first')] },
        {
          role: 'assistant',
          content: [],
          providerContinuation: createProviderContinuation(foreignScope, {
            content: [{ type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'hbs' } }],
            stopReason: 'pause_turn',
          }),
        },
        {
          role: 'assistant',
          content: [],
          providerContinuation: createProviderContinuation(sameScope, {
            content: [{ type: 'thinking', thinking: 'unsigned thought' }],
            stopReason: 'end_turn',
          }),
        },
        { role: 'user', content: [text('Continue now')] },
      ],
    }))

    expect(wire.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Search first' }] },
      { role: 'user', content: [{ type: 'text', text: 'Continue now' }] },
    ])
  })
})

describe('Anthropic request projection — system cache boundaries and TTL', () => {
  it('does not silently replace an explicit off or budget with Kimi Flash default max reasoning', () => {
    const model = 'kimi-k3.2-flash'
    const config = anthropicConfig({ provider: 'moonshotai', model, baseUrl: 'https://api.moonshot.cn/anthropic' })
    expect(() => createAnthropicHarnessModelRequest(config, modelRequest({
      modelId: model, reasoning: { enabled: false, effort: 'none' },
    }))).toThrow('always enables thinking')
    expect(() => createAnthropicHarnessModelRequest(config, modelRequest({
      modelId: model, reasoning: { enabled: true, effort: 'high', budgetTokens: 5000 },
    }))).toThrow('output_config.effort')
  })

  it('isolates Kimi Messages long writes from relays, plugins, other providers and unsupported models', () => {
    const base: ProviderConfig = createTestProviderConfig({
      provider: 'moonshotai',
      apiKey: undefined,
      maxTokens: undefined,
      model: 'kimi-k3',
      baseUrl: 'https://api.moonshot.cn/anthropic',
      kimiMessagesPromptCacheTtl: '1h',
    })
    const wire = (overrides: Partial<ProviderConfig>, fingerprint?: string) => {
      const route = createTestProviderConfig({ ...base, ...overrides })
      return createAnthropicHarnessModelRequest(route, modelRequest({ modelId: route.model }), undefined, fingerprint)
    }
    expect(wire({}).cache_control?.ttl).toBe('1h')
    for (const body of [
      wire({ provider: 'custom' }), wire({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic' }),
      wire({ provider: 'anthropic', model: 'claude-sonnet-4-6', baseUrl: 'https://api.anthropic.com' }),
      wire({ baseUrl: 'https://api.moonshot.cn/v1' }), wire({ baseUrl: 'https://gateway.example/anthropic' }),
      wire({ baseUrl: 'https://api.moonshot.cn/tenant/anthropic' }), wire({ baseUrl: 'https://api.moonshot.cn.evil.test/anthropic' }),
      wire({ baseUrl: 'http://api.moonshot.cn/anthropic' }), wire({ baseUrl: 'https://api.moonshot.cn/anthropic?x=1' }),
      wire({ model: 'kimi-k2.6' }), wire({ model: 'kimi-k3-highspeed' }), wire({ model: 'gateway/kimi-k3' }),
      wire({ protocolAdapterId: 'test:adapter' }), wire({}, 'adapter'),
      wire({ oauthCredentials: { provider: 'xai', access: 'a', refresh: 'r', expires: 1, credentialId: 'id' } }),
    ]) expect(body.cache_control?.ttl).not.toBe('1h')
  })

  it('omits markers on native replay blocks without editing tool inputs or the saved continuation', () => {
    const args = { cache_control: 'saved argument' }
    const call = { id: 'call', name: 'lookup', arguments: args, argumentsJson: JSON.stringify(args) }
    const block = { type: 'tool_use', id: call.id, name: call.name, input: args }
    const content = [{ ...block, cache_control: { type: 'ephemeral' } }]
    const providerContinuation = createProviderContinuation({
      provider: 'anthropic', modelId: 'claude-sonnet-4-6', protocol: 'anthropic-messages', endpoint: 'https://api.anthropic.com',
    }, { content })
    const wire = createAnthropicHarnessModelRequest({ ...CONFIG, anthropicPromptCacheTtl: 'off' }, modelRequest({
      messages: [...modelRequest().messages, { role: 'assistant', content: [], toolCalls: [call], providerContinuation }, toolResult(call, 'Done.')],
    }))
    expect(wire.messages[1]?.content).toEqual([block])
    expect(providerContinuation.data.content).toEqual(content)
  })

  it.each<Partial<ProviderConfig>>([
    { baseUrl: 'https://gateway.example/v1' },
    { provider: 'google-vertex', baseUrl: 'https://gateway.example/v1' },
    { provider: 'custom-gateway', baseUrl: 'https://api.anthropic.com' },
    { protocolAdapterId: 'custom' },
    { keyless: true },
    { authToken: 'account' },
    { oauthCredentials: { provider: 'xai', credentialId: 'id', access: 'token', refresh: 'refresh', expires: 1 } },
  ])('ignores an inapplicable off preference on %o', overrides => {
    const config = { ...CONFIG, ...overrides }
    const request = modelRequest({ systemPrompt: 'System guidance.' })
    expect(createAnthropicHarnessModelRequest({ ...config, anthropicPromptCacheTtl: 'off' }, request))
      .toStrictEqual(createAnthropicHarnessModelRequest(config, request))
  })

  it('applies 1h prompt cache TTL uniformly across official Anthropic cache breakpoints and ignores it on compatible relays', () => {
    const request = modelRequest({
      systemPrompt: 'System guidance.',
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    })
    const official1h = createAnthropicHarnessModelRequest(anthropicConfig({ anthropicPromptCacheTtl: '1h' }), request)
    expect(official1h.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(official1h.system).toEqual([{ type: 'text', text: 'System guidance.', cache_control: { type: 'ephemeral', ttl: '1h' } }])
    expect(official1h.tools?.[0]).toMatchObject({ cache_control: { type: 'ephemeral', ttl: '1h' } })

    const relay1h = createAnthropicHarnessModelRequest(
      anthropicConfig({ baseUrl: 'https://gateway.example/v1', anthropicPromptCacheTtl: '1h' }),
      request,
    )
    expect(relay1h.cache_control).toEqual({ type: 'ephemeral' })
    expect(relay1h.system).toEqual([{ type: 'text', text: 'System guidance.', cache_control: { type: 'ephemeral' } }])
  })

  it('caches tools-only prefixes without introducing system text or rewriting ordinary tool definitions', () => {
    const request = modelRequest({ tools: [
      { name: 'read', inputSchema: { type: 'object', properties: {} } },
      { name: 'lookup', inputSchema: { type: 'object', properties: {} } },
    ] })
    const wire = createAnthropicHarnessModelRequest(CONFIG, request)
    expect(wire.system).toBeUndefined()
    expect(wire.tools).toEqual([
      { name: 'read', input_schema: { type: 'object', properties: {} } },
      { name: 'lookup', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } },
    ])
    const gatewayWire = createAnthropicHarnessModelRequest(anthropicConfig({ baseUrl: 'https://gateway.example/v1' }), request)
    expect(gatewayWire.tools).toEqual(wire.tools)
    expect(wire.cache_control).toEqual({ type: 'ephemeral' })
    expect(request.tools[1]).not.toHaveProperty('cache_control')
    expect(createAnthropicHarnessModelRequest(CONFIG, modelRequest()).system).toBeUndefined()
  })

  it('writes the same tools prefix when independent sessions use different system instructions', () => {
    const tools = [
      { name: 'read', description: 'Read an admitted file.', inputSchema: { type: 'object' as const, properties: {} } },
      { name: 'lookup', description: 'Look up a record.', inputSchema: { type: 'object' as const, properties: {} } },
    ]
    const first = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      sessionId: 'session-project-a', systemPrompt: 'Use workspace A and its current permissions.', tools,
      messages: [{ role: 'user', content: [text('Analyze the code.')] }],
    }))
    const second = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      sessionId: 'session-project-b', systemPrompt: 'Use workspace B and its current permissions.', tools,
      messages: [{ role: 'user', content: [text('Explain the documentation.')] }],
    }))

    expect(second.tools).toEqual(first.tools)
    expect(first.tools?.[0]).not.toHaveProperty('cache_control')
    expect(first.tools?.[1]).toMatchObject({ name: 'lookup', cache_control: { type: 'ephemeral' } })
    expect(second.system).not.toEqual(first.system)
    expect(first.system).toEqual([{ type: 'text', text: 'Use workspace A and its current permissions.', cache_control: { type: 'ephemeral' } }])
    expect(second.system).toEqual([{ type: 'text', text: 'Use workspace B and its current permissions.', cache_control: { type: 'ephemeral' } }])
    expect(second.messages).not.toEqual(first.messages)
    expect(second.cache_control).toEqual(first.cache_control)
  })

  it('maps a Host UTF-16 system boundary through trimming and preserves subsequent system messages exactly', () => {
    const shared = '😀 Shared rules.\n\n'
    const leadingWhitespace = ' \t'
    const prefixLength = (leadingWhitespace + shared).length
    const project = (workspace: string) => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      sessionId: `session-${workspace}`,
      systemPrompt: `${leadingWhitespace}${shared}Workspace ${workspace}.\n `,
      systemPromptCachePrefixLength: prefixLength,
      messages: [
        { role: 'system', content: [text(' Additional session instructions. ')] },
        { role: 'user', content: [text(`Inspect ${workspace}.`)] },
      ],
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    }))
    const first = project('A')
    const second = project('B')
    const firstSystem = Array.isArray(first.system) ? first.system : []
    const secondSystem = Array.isArray(second.system) ? second.system : []

    expect(firstSystem).toEqual([
      { type: 'text', text: shared, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Workspace A.\n\nAdditional session instructions.', cache_control: { type: 'ephemeral' } },
    ])
    expect(firstSystem.map(block => block.text).join('')).toBe(`${shared}Workspace A.\n\nAdditional session instructions.`)
    expect(secondSystem[0]).toEqual(firstSystem[0])
    expect(secondSystem[1]?.text).toBe('Workspace B.\n\nAdditional session instructions.')
    expect(second.tools).toEqual(first.tools)
    expect(first.tools?.[0]).toMatchObject({ cache_control: { type: 'ephemeral' } })
    expect(first.cache_control).toEqual({ type: 'ephemeral' })
  })

  it.each(['absent', 'zero', 'trimmed-away', 'end'] as const)('avoids an extra system block for a %s shared boundary', (boundary) => {
    const systemPrompt = ' \t😀 Shared rules.\n '
    const prefixLength = boundary === 'zero' ? 0 : boundary === 'trimmed-away' ? 2 : systemPrompt.length
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      systemPrompt,
      ...(boundary === 'absent' ? {} : { systemPromptCachePrefixLength: prefixLength }),
    }))
    expect(wire.system).toEqual([{ type: 'text', text: '😀 Shared rules.', cache_control: { type: 'ephemeral' } }])
  })

  it('keeps a fully stable primary system prompt separate from additional leading system content', () => {
    const systemPrompt = ' Stable primary system. '
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      systemPrompt, systemPromptCachePrefixLength: systemPrompt.length,
      messages: [
        { role: 'system', content: [text('Additional system content.')] },
        { role: 'user', content: [text('Continue.')] },
      ],
    }))
    expect(wire.system).toEqual([
      { type: 'text', text: 'Stable primary system.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '\n\nAdditional system content.', cache_control: { type: 'ephemeral' } },
    ])
  })

  it('places an explicit cache breakpoint after shared session prefixes before per-task agent-identity within the 4-block Anthropic ceiling', () => {
    const sharedSystem = 'Stable persona instructions.\n\n'
    const fullSystem = `${sharedSystem}Workspace tool surface and permissions.`
    const tools = [{ name: 'read', inputSchema: { type: 'object' as const, properties: {} } }]
    const buildSubagentRequest = (taskId: string, prompt: string) => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      sessionId: `child-${taskId}`,
      systemPrompt: fullSystem,
      systemPromptCachePrefixLength: sharedSystem.length,
      tools,
      context: [
        {
          id: 'workspace-agents-instructions',
          label: 'Workspace AGENTS.md — repository conventions',
          metadata: { source: 'workspace-agents-instructions', placement: 'session_prefix' },
          content: [text('Shared repository AGENTS.md guidance.')],
        },
        {
          id: `agent-identity:${taskId}`,
          metadata: { placement: 'session_prefix', cacheScope: 'instance' },
          content: [text(`{"taskId":${JSON.stringify(taskId)}}`)],
        },
        {
          id: 'plugin-role:pkg:executor',
          metadata: { placement: 'session_prefix', cacheScope: 'shared' },
          content: [text('Shared plugin role instructions.')],
        },
      ],
      messages: [{ role: 'user', content: [text(prompt)] }],
    }))

    const first = buildSubagentRequest('task-1', 'Fix file A.')
    const second = buildSubagentRequest('task-2', 'Fix file B.')

    expect(first.tools).toEqual(second.tools)
    expect(first.system).toEqual([
      { type: 'text', text: sharedSystem, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Workspace tool surface and permissions.' },
    ])
    expect(second.system).toEqual(first.system)

    const firstPrefixBlocks = contentBlocks(first.messages[0]!)
    const secondPrefixBlocks = contentBlocks(second.messages[0]!)
    const breakpointIndex = firstPrefixBlocks.findIndex(block => 'cache_control' in block && block.cache_control !== undefined)
    expect(breakpointIndex).toBeGreaterThan(0)
    expect(breakpointIndex).toBeLessThan(firstPrefixBlocks.length - 1)
    expect(firstPrefixBlocks[breakpointIndex]).toMatchObject({
      type: 'text',
      text: '\n[End Harness external context]\n',
      cache_control: { type: 'ephemeral' },
    })
    expect(secondPrefixBlocks.slice(0, breakpointIndex + 1)).toEqual(firstPrefixBlocks.slice(0, breakpointIndex + 1))
    const sharedText = JSON.stringify(firstPrefixBlocks.slice(0, breakpointIndex + 1))
    const instanceText = JSON.stringify(firstPrefixBlocks.slice(breakpointIndex + 1))
    expect(sharedText).toContain('Shared repository AGENTS.md guidance.')
    expect(sharedText).toContain('Shared plugin role instructions.')
    expect(sharedText).not.toContain('task-1')
    expect(instanceText).toContain('task-1')

    const countCacheControls = (wire: typeof first) => [
      ...(wire.tools ?? []).flatMap(tool => tool.cache_control ? [tool.cache_control] : []),
      ...(Array.isArray(wire.system) ? wire.system.flatMap(block => block.cache_control ? [block.cache_control] : []) : []),
      ...wire.messages.flatMap(msg => contentBlocks(msg).flatMap(block => 'cache_control' in block && block.cache_control ? [block.cache_control] : [])),
      ...(wire.cache_control ? [wire.cache_control] : []),
    ]
    expect(countCacheControls(first)).toHaveLength(4)
    expect(countCacheControls(second)).toHaveLength(4)
  })
})

describe('Anthropic request projection — sampling controls, effort, and structured schemas', () => {
  it('sends only supported sampling controls on MiniMax hosted DeepSeek-Flash Messages', () => {
    const modelId = 'DeepSeek-Flash'
    const config = createTestProviderConfig({
      provider: 'minimax', model: modelId, baseUrl: 'https://api.minimax.io/anthropic', temperature: 2, topP: 1,
    })
    const wire = (reasoning?: HarnessModelRequest['reasoning'], overrides?: Partial<ProviderConfig>) =>
      createAnthropicHarnessModelRequest({ ...config, ...overrides }, modelRequest({ modelId, reasoning }))
    const off = { enabled: false, effort: 'none' } as const
    expect(wire()).not.toHaveProperty('thinking')
    expect(wire()).toHaveProperty('top_p', 1)
    expect(wire()).not.toHaveProperty('temperature')
    expect(wire({ enabled: true, effort: 'xhigh' }, { topP: 0.95 }))
      .toMatchObject({ output_config: { effort: 'xhigh' }, top_p: 0.95 })
    expect(wire(off)).toMatchObject({ thinking: { type: 'disabled' }, temperature: 2 })
    expect(wire(off)).not.toHaveProperty('top_p')
    for (const topP of [0.94, 1.1, undefined]) expect(wire(undefined, { topP })).not.toHaveProperty('top_p')
    for (const temperature of [-1, 2.1, undefined]) expect(wire(off, { temperature })).not.toHaveProperty('temperature')
    for (const overrides of [{ baseUrl: 'https://api.minimax.io.example/anthropic' }, { protocolAdapterId: 'test:adapter' }]) {
      expect(wire(undefined, overrides)).not.toHaveProperty('top_p')
      expect(wire(off, overrides)).not.toHaveProperty('temperature')
    }
  })

  it('preserves Flash top_p and uses effort instead of a Claude token budget on official DeepSeek Messages', () => {
    const modelId = 'deepseek-flash'
    const config = createTestProviderConfig({
      provider: 'deepseek', model: modelId, baseUrl: 'https://api.deepseek.com/anthropic/v1',
      temperature: 0.4, topP: 0.97, maxTokens: 2048,
    })
    const wire = (reasoning?: HarnessModelRequest['reasoning'], overrides?: Partial<ProviderConfig>) =>
      createAnthropicHarnessModelRequest({ ...config, ...overrides }, modelRequest({ modelId, reasoning }))
    for (const reasoning of [undefined, { enabled: true, effort: 'high' }] as const) {
      expect(wire(reasoning)).toHaveProperty('top_p', 0.97)
      expect(wire(reasoning)).not.toHaveProperty('temperature')
    }
    const budget = wire({ enabled: true, effort: 'max', budgetTokens: 32000 })
    expect(budget).toMatchObject({ top_p: 0.97, max_tokens: 2048, output_config: { effort: 'max' } })
    expect(budget.thinking).not.toHaveProperty('budget_tokens')
    const disabled = wire({ enabled: true, effort: 'none' })
    expect(disabled).toMatchObject({ thinking: { type: 'disabled' }, temperature: 0.4 })
    expect(disabled).not.toHaveProperty('output_config')
    for (const overrides of [
      { baseUrl: 'https://api.deepseek.com.example/anthropic' }, { protocolAdapterId: 'test:adapter' }, { provider: 'custom' },
    ]) {
      expect(wire({ enabled: true, effort: 'high' }, overrides)).not.toHaveProperty('top_p')
    }
  })

  it('maps a tool-free Core final-output contract to Anthropic output_config', () => {
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: FINAL_OUTPUT,
    }))

    expect(wire.output_config).toEqual({
      format: {
        type: 'json_schema',
        schema: FINAL_OUTPUT.jsonSchema,
      },
    })
    expect(wire).not.toHaveProperty('tools')
    expect(wire).not.toHaveProperty('tool_choice')
    expect(createAnthropicHarnessModelRequest(CONFIG, modelRequest()))
      .not.toHaveProperty('output_config')
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: FINAL_OUTPUT,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    }))).toThrow(/structured-final-output sampling must be tool-free/u)
  })

  it('lowers numeric bounds on the wire without weakening the Core contract', () => {
    const issued = {
      name: 'numeric_bounds',
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scores: {
            type: 'object',
            additionalProperties: false,
            properties: { action_risk: { type: 'number', minimum: 0, maximum: 1 } },
            required: ['action_risk'],
          },
        },
        required: ['scores'],
      },
    } as const
    const finalOutput = Object.freeze({ name: issued.name, jsonSchema: issued.schema })
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({ finalOutput }))

    expect(wire.output_config).toEqual({
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            scores: {
              type: 'object',
              properties: { action_risk: { type: 'number', description: '{minimum: 0, maximum: 1}' } },
              required: ['action_risk'],
              additionalProperties: false,
            },
          },
          required: ['scores'],
          additionalProperties: false,
        },
      },
    })
    expect(issued.schema.properties.scores).toMatchObject({
      properties: { action_risk: { type: 'number', minimum: 0, maximum: 1 } },
    })
    expect(() => snapshotHarnessFinalOutput(finalOutput, { scores: { action_risk: 1.1 } }))
      .toThrow(/less than or equal to 1/u)
  })

  it('preserves supported schema structure while lowering every Core-only bound', () => {
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: {
        name: 'bounded_result',
        jsonSchema: {
          type: 'object',
          minProperties: 1,
          maxProperties: 2,
          properties: {
            label: { type: 'string', enum: ['short', 'long'], minLength: 1, maxLength: 12 },
            flags: { type: 'array', items: { type: 'boolean' }, minItems: 1, maxItems: 3 },
          },
          required: ['label'],
        },
      },
    }))

    expect(wire.output_config).toEqual({
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          description: '{minProperties: 1, maxProperties: 2}',
          properties: {
            label: { type: 'string', description: '{minLength: 1, maxLength: 12}', enum: ['short', 'long'] },
            flags: { type: 'array', description: '{maxItems: 3}', items: { type: 'boolean' }, minItems: 1 },
          },
          required: ['label'],
          additionalProperties: false,
        },
      },
    })
  })

  it('preserves nested anyOf and const constraints in final output', () => {
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: {
        name: 'unsupported_combinator',
        jsonSchema: {
          type: 'object',
          properties: { value: { anyOf: [{ const: 'left' }, { const: 'right' }] } },
          required: ['value'],
          additionalProperties: false,
        },
      },
    }))).not.toThrow()
  })

  it('accepts 25+ optional parameters without local heuristic rejection', () => {
    const optionalProperties = (count: number) => Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`optional_${index + 1}`, { type: 'string' as const }]),
    )
    expect(createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: {
        name: 'optional_30',
        jsonSchema: { type: 'object' as const, properties: optionalProperties(30), additionalProperties: false as const },
      },
    })).output_config?.format).toMatchObject({
      type: 'json_schema',
      schema: {
        properties: expect.objectContaining({
          optional_1: { type: 'string' },
          optional_25: { type: 'string' },
          optional_30: { type: 'string' },
        }),
      },
    })
  })

  it.each([
    'claude-fable-5',
    'claude-mythos-5',
    'claude-mythos-5-2',
    'claude-mythos-preview',
    'claude-opus-4-7',
    'claude-opus-4-8',
    'claude-opus-5',
    'claude-opus-5-5-20260922',
    'claude-sonnet-5',
  ])('omits unsupported non-default temperature for %s', (model) => {
    const config = anthropicConfig({ baseUrl: 'https://gateway.example/v1', model, temperature: 0.2 })
    const wire = createAnthropicHarnessModelRequest(config, modelRequest({ modelId: model }))
    expect(wire).not.toHaveProperty('temperature')
  })

  it('omits temperature on between_tools effort projection', () => {
    const betweenToolsWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-sonnet-5-5', temperature: 0.4 }),
      modelRequest({ modelId: 'claude-sonnet-5-5', reasoning: { enabled: false, effort: 'none' } }),
    )
    expect(betweenToolsWire.thinking).toEqual({ type: 'between_tools' })
    expect(betweenToolsWire.output_config).toEqual({ effort: 'low' })
    expect(betweenToolsWire).not.toHaveProperty('temperature')
  })

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'])('skips xhigh but keeps max for official %s without metadata', (model) => {
    const wire = (effort: 'xhigh' | 'max', baseUrl?: string) => createAnthropicHarnessModelRequest(
      anthropicConfig({ model, baseUrl }),
      modelRequest({ modelId: model, reasoning: { enabled: true, effort } }),
    )
    expect(wire('xhigh').output_config?.effort).toBe('high')
    expect(wire('max').output_config?.effort).toBe('max')
    expect(wire('xhigh', 'https://relay.example').output_config?.effort).toBe('xhigh')
  })

  it('omits temperature on official 2026-10-21 Anthropic and preserves it on compatible 2023-06-01 gateways for older models', () => {
    const model = 'claude-haiku-4-5'
    const officialWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ model, temperature: 0.2, topP: 0.9, topK: 40 }),
      modelRequest({ modelId: model }),
    )
    expect(officialWire).not.toHaveProperty('temperature')
    expect(officialWire).not.toHaveProperty('top_p')
    expect(officialWire).not.toHaveProperty('top_k')

    const gatewayWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ baseUrl: 'https://gateway.example/v1', model, temperature: 0.2 }),
      modelRequest({ modelId: model }),
    )
    expect(gatewayWire).toHaveProperty('temperature', 0.2)
  })

  it('honors adaptive effort, exact thinking budgets, and explicit disable without mixing temperature', () => {
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ temperature: 0.3 }), modelRequest({
      reasoning: { enabled: true, effort: 'high', summary: 'auto' },
    }))).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } })
    const manual = createAnthropicHarnessModelRequest(anthropicConfig({ temperature: 0.3 }), modelRequest({
      reasoning: { enabled: true, effort: 'high', budgetTokens: 2048 },
    }))
    expect(manual.thinking).toEqual({ type: 'enabled', budget_tokens: 2048, display: 'summarized' })
    expect(manual).not.toHaveProperty('temperature')
    expect(createAnthropicHarnessModelRequest(CONFIG, modelRequest({ reasoning: { enabled: false, effort: 'none' } })).thinking)
      .toEqual({ type: 'disabled' })
  })

  it.each([
    'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
    'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-1', 'claude-mythos-5-2',
  ])('preserves signed thinking and sends the binding beta when the prefix changes on %s', async modelId => {
    const content = [{ type: 'thinking', thinking: '', signature: 'signed-state' }, text('First answer')]
    const stream = vi.fn<AnthropicHarnessModelTransport['stream']>(() =>
      immediateStream([], { ...finalMessage({ content }), model: modelId }))
    const { model } = createModelWithTransport({ stream }, () => anthropicConfig({ model: modelId }))
    const first = modelRequest({
      modelId, reasoning: { enabled: true, effort: 'high' }, systemPrompt: 'Initial instructions',
      tools: [{ name: 'lookup', description: 'Original tool', inputSchema: { type: 'object', properties: {} } }],
    })
    const events = await collectModelEvents(model.stream(first))
    const continuation = events.find(event => event.type === 'provider_continuation')
    if (!continuation) throw new Error('Missing native continuation')
    const second = modelRequest({
      ...first, turnId: 'turn-2', systemPrompt: 'Revised instructions',
      tools: [{ ...first.tools[0]!, description: 'Revised tool' }],
      messages: [
        ...first.messages,
        { role: 'assistant', content: [text('First answer')], providerContinuation: continuation.continuation },
        { role: 'user', content: [text('Continue')] },
      ],
    })
    expect((await collectModelEvents(model.stream(second))).at(-1)).toMatchObject({ type: 'done' })
    expect(stream).toHaveBeenCalledTimes(2)
    for (const [wire, options] of stream.mock.calls) {
      expect(wire.thinking).toEqual({
        type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' },
      })
      expect(options.headers?.['anthropic-beta']).toBe('thinking-binding-controls-2026-08-01')
    }
    const replay = stream.mock.calls[1]![0]
    expect(replay.system).toMatchObject([{ text: 'Revised instructions' }])
    expect(replay.tools).toMatchObject([{ description: 'Revised tool' }])
    expect(replay.messages[1]?.content).toEqual(content)
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ model: modelId }), { ...second, reasoning: undefined }).thinking)
      .toEqual({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
  })

  it.each<Partial<ProviderConfig>>([
    { protocolAdapterId: 'test:adapter' }, { keyless: true }, { provider: 'custom' }, { provider: 'google-vertex' },
  ])('does not infer native thinking binding from the model name alone on %o', overrides => {
    const model = 'claude-mythos-5-1'
    const input = modelRequest({ modelId: model, reasoning: { enabled: true, effort: 'high' } })
    expect(createAnthropicHarnessModelRequest(anthropicConfig({ model, ...overrides }), input).thinking)
      .toEqual({ type: 'adaptive', display: 'summarized' })
  })

  it.each([
    { model: 'claude-haiku-5-5', enabled: false, type: 'disabled' },
    { model: 'claude-sonnet-5-5', enabled: false, type: 'between_tools' },
    { model: 'claude-opus-5', enabled: true, type: 'adaptive' },
    { model: 'claude-mythos-5-1', enabled: true, type: 'adaptive', baseUrl: 'https://relay.example' },
  ])('omits the binding field and beta for $model $type $baseUrl', async ({ model, enabled, type, baseUrl }) => {
    const content = [{ type: 'thinking', thinking: 'Previous step', signature: 'signed-state' }, text('First answer')]
    const stream = vi.fn<AnthropicHarnessModelTransport['stream']>(() =>
      immediateStream([], { ...finalMessage({ content }), model }))
    const harness = createModelWithTransport({ stream }, () => anthropicConfig({ model, baseUrl }))
    const request = modelRequest({
      modelId: model, reasoning: enabled ? { enabled: true, effort: 'high' } : { enabled: false, effort: 'none' },
      messages: [
        ...modelRequest().messages,
        { role: 'assistant', content: [text('First answer')], providerContinuation: createProviderContinuation({
          provider: 'anthropic', protocol: 'anthropic-messages', modelId: model, endpoint: baseUrl ?? 'https://api.anthropic.com',
        }, { content }) },
        { role: 'user', content: [text('Continue')] },
      ],
    })
    expect((await collectModelEvents(harness.model.stream(request))).at(-1)).toMatchObject({ type: 'done' })
    const [wire, options] = stream.mock.calls[0]!
    expect(wire.messages[1]?.content).toEqual(content)
    expect(wire.thinking?.type).toBe(type)
    expect(wire.thinking).not.toHaveProperty('block_binding')
    expect(options.headers?.['anthropic-beta']).toBeUndefined()
  })

  it('projects Anthropic Fast Mode speed tier on supported Claude 5.x models and rejects unsupported models', () => {
    const fastWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-opus-5-5' }),
      modelRequest({ modelId: 'claude-opus-5-5', speedTier: 'fast' }),
    )
    expect(fastWire.speed).toBe('fast')
    const standardWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-fable-5-2' }),
      modelRequest({ modelId: 'claude-fable-5-2', speedTier: 'standard' }),
    )
    expect(standardWire).not.toHaveProperty('speed')
    expect(() => createAnthropicHarnessModelRequest(
      anthropicConfig({ model: 'claude-sonnet-4-6' }),
      modelRequest({ modelId: 'claude-sonnet-4-6', speedTier: 'fast' }),
    )).toThrow(/unavailable/u)
  })
})

describe('Anthropic request projection — PDF documents and image request batches', () => {
  it('projects PDF file parts into native Anthropic document blocks and keeps non-PDF files as text fallback', () => {
    const pdfBase64 = Buffer.from('%PDF-1.7\nhello').toString('base64')
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [{
        role: 'user',
        content: [
          { type: 'file', name: 'spec.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: pdfBase64 } },
          { type: 'file', name: 'remote.pdf', source: { type: 'url', mediaType: 'application/pdf', url: 'https://example.com/doc.pdf' } },
          { type: 'file', name: 'sheet.xlsx', source: { type: 'base64', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: 'AAAA' } },
          text('Summarize the PDFs.'),
        ],
      }],
    }))
    expect(wire.messages[0]?.content).toEqual([
      { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
      { type: 'document', title: 'remote.pdf', source: { type: 'url', url: 'https://example.com/doc.pdf' } },
      { type: 'text', text: expect.stringContaining('sheet.xlsx') },
      { type: 'text', text: 'Summarize the PDFs.' },
    ])
  })

  it('preserves the image-budget WeakMap hook and overlays pre-resolved host-backed PDFs across image resize retries', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\nhost-backed-body')
    const pdfBase64 = pdfBytes.toString('base64')
    const storedUrl = createHbsStoredFileContentUrl({
      id: 'a'.repeat(32),
      byteLength: pdfBytes.byteLength,
      sha256: `sha256:${createHash('sha256').update(pdfBytes).digest('hex')}`,
    })
    const originalImageBase64 = Buffer.from('original-image-bytes').toString('base64')
    const resizedImageBase64 = Buffer.from('small-img').toString('base64')
    const pdfPart = { type: 'file' as const, name: 'spec.pdf', source: { type: 'url' as const, mediaType: 'application/pdf', url: storedUrl } }
    const originalImagePart = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png' as const, data: originalImageBase64 } }
    const resizedImagePart = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png' as const, data: resizedImageBase64 } }
    const req = modelRequest({ messages: [{ role: 'user', content: [originalImagePart, pdfPart, text('Inspect both.')] }] })
    const expectedResizedContent = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: resizedImageBase64 } },
      { type: 'text', text: '[HBS image preparation: resized]' },
      { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
      { type: 'text', text: 'Inspect both.' },
    ]

    const readBytesSpy = vi.spyOn(chatStoredFile, 'readChatAttachmentBytes').mockResolvedValue(pdfBytes)
    const sentWires: AnthropicWireRequest[] = []
    let prepareCallbackInvoked = false
    const unbind = bindProviderImageRequestPreparation(req, async (project, initialWire) => {
      prepareCallbackInvoked = true
      const initialTyped = initialWire as AnthropicWireRequest
      expect(initialTyped.messages[0]?.content).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: originalImageBase64 } },
        { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
        { type: 'text', text: 'Inspect both.' },
      ])
      const resizedWire = project({
        ...req,
        messages: [{ role: 'user', content: [resizedImagePart, text('[HBS image preparation: resized]'), pdfPart, text('Inspect both.')] }],
      }) as AnthropicWireRequest
      expect(resizedWire.messages[0]?.content).toEqual(expectedResizedContent)
      return resizedWire as typeof initialWire
    })
    const { model } = createModelWithTransport({
      stream: (wire) => {
        sentWires.push(wire)
        return immediateStream([], finalMessage({ content: [text('Done.')] }))
      },
    })
    try {
      const events = await collectModelEvents(model.stream(req))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(prepareCallbackInvoked).toBe(true)
      expect(readBytesSpy).toHaveBeenCalledTimes(1)
      expect(sentWires).toHaveLength(1)
      expect(sentWires[0]!.messages[0]?.content).toEqual(expectedResizedContent)
    } finally {
      unbind()
      readBytesSpy.mockRestore()
    }
  })

  it('does not impose a partner-only image size cap on the selected Anthropic endpoint', () => {
    const data = Buffer.alloc(6 * 1024 * 1024).toString('base64')
    const request = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }] }],
    }))
    expect(request.messages[0].content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }])
  })

  it('keeps a full admitted batch for the endpoint and preserves an actual 413 failure', async () => {
    const data = Buffer.alloc(20 * 1024 * 1024).toString('base64')
    const input = modelRequest({
      messages: [{
        role: 'user',
        content: Array.from({ length: 2 }, () => ({ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data } })),
      }],
    })
    const error = Object.assign(new Error('413 request_too_large: endpoint request size exceeded'), { status: 413 })
    const requests: AnthropicWireRequest[] = []
    const transport: AnthropicHarnessModelTransport = { stream(request) { requests.push(request); throw error } }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(input))
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'anthropic_http_413',
      retryable: false,
      message: expect.stringContaining('request-size limit'),
    })])
    expect(requests).toHaveLength(1)
    const content = requests[0]!.messages[0]!.content as Array<{ source: { data: string } }>
    expect(content.map(part => part.source.data === data)).toEqual([true, true])
    expect(input.messages[0]!.content).toHaveLength(2)
  })
})
