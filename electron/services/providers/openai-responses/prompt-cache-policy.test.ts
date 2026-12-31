// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  type HarnessCore,
  type HarnessModelRequest,
  type HarnessModelMessage,
  type HarnessModelEvent,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import type { ProviderConfig } from '../../ai/types'
import { createResponsesHarnessModel, createResponsesHarnessModelRequest } from './harness-model'
import { ResponsesWebSocketTransport } from './responses-websocket'
import { connectLoopbackResponsesSocket } from './test-support/loopback-responses-socket'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'
import { applyOpenAIResponsesPromptCachePolicy } from './prompt-cache-policy'
import type { OpenAIResponsesRequestBody } from './types'

vi.mock('electron', async () => (await import('../../../test-support/electron-mock')).createElectronMock().electronMock)
import { OpenAIResponsesProvider } from './provider'

import { base64ImagePart, createTestHarnessModelRequest, createTestProviderConfig, textPart as text } from '../test-support'

const SYSTEM = 'Follow current permissions and report only observed tool results.'
const tool: HarnessTool = {
  name: 'lookup',
  description: 'Read the requested record.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execute: () => ({ status: 'completed', content: [text('The record is ready.')] }),
}

function modelRequest(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
  return createTestHarnessModelRequest({
    modelId: undefined,
    sessionId: 'alpha', turnId: 'turn-1', systemPrompt: SYSTEM,
    messages: [{ role: 'user', content: [text('Read record A.')] }],
    context: [], tools: [tool],
    cacheHint: { key: 'session-alpha', stablePrefixMessageCount: 0 },
    ...overrides,
  })
}

function inputOf(request: OpenAIResponsesRequestBody): unknown[] {
  if (!Array.isArray(request.input)) throw new Error('Expected an ordered wire input array.')
  return request.input
}

async function run(core: HarnessCore, sessionId: string, question: string, settings: {
  systemPrompt?: string
  systemPromptCachePrefixLength?: number
} = { systemPrompt: SYSTEM }) {
  const events = []
  for await (const event of core.runTurn({
    sessionId, message: [text(question)],
    automaticTokenCompaction: false,
    ...settings,
  })) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
}

function outputFor(index: number) {
  return index === 0 ? [{
    type: 'reasoning', id: 'reasoning-1', encrypted_content: 'opaque-native-reasoning', summary: [],
  }, {
    type: 'function_call', id: 'call-item', call_id: 'lookup-1', name: 'lookup', arguments: '{}', status: 'completed',
  }] : [{
    type: 'message', id: `answer-${index}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: `Answer ${index}: the record was read; no write occurred.`, annotations: [] }],
  }]
}

function completion(index: number, model = 'gpt-5.6') {
  return {
    type: 'response.completed', sequence_number: 1,
    response: {
      id: `response-${index}`, object: 'response', created_at: 0, model, status: 'completed',
      output: outputFor(index), error: null, incomplete_details: null,
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    },
  }
}

describe('public OpenAI prompt cache policy', () => {
  it.each(['gpt-5.6', 'gpt-5.6-2026-09-01', 'gpt-6-luna', 'gpt-6.1-sol'])(
    'shares the stable instruction boundary across different sessions on %s', (model) => {
      const config = { provider: 'openai', model }
      const alpha = createResponsesHarnessModelRequest(config, modelRequest())
      const beta = createResponsesHarnessModelRequest(config, modelRequest({
        sessionId: 'beta', turnId: 'turn-2', cacheHint: { key: 'session-beta', stablePrefixMessageCount: 0 },
        messages: [{ role: 'user', content: [text('Summarize record B.')] }],
      }))
      expect(alpha.prompt_cache_key).toBe('session-alpha')
      expect(beta.prompt_cache_key).toBe('session-beta')
      expect(alpha).not.toHaveProperty('instructions')
      expect(alpha).not.toHaveProperty('prompt_cache_options')
      expect(alpha.input[0]).toEqual({ role: 'developer', content: [{
        type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit' },
      }] })
      expect(beta.input[0]).toEqual(alpha.input[0])
      expect(beta.tools).toEqual(alpha.tools)
      expect(beta.input[1]).not.toEqual(alpha.input[1])
      expect(JSON.stringify(beta.input)).not.toContain('Read record A.')
    },
  )

  it.each([SYSTEM, undefined])('changes only the request TTL, including for implicit-only input (%s)', systemPrompt => {
    const config = { provider: 'openai', model: 'gpt-5.6' }
    const input = modelRequest({ systemPrompt })
    const baseline = createResponsesHarnessModelRequest(config, input)
    expect(baseline).not.toHaveProperty('prompt_cache_options')
    expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '30m' }, input)).toStrictEqual(baseline)
    expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '12h' }, input))
      .toStrictEqual({ ...baseline, prompt_cache_options: { ttl: '12h' } })
    const disabled = createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: 'off' }, input)
    expect(disabled.prompt_cache_options).toEqual({ mode: 'explicit' })
    expect(JSON.stringify(disabled.input)).not.toContain('prompt_cache_breakpoint')
  })

  it('removes stale breakpoints from replayed message and tool output blocks without editing the source', () => {
    const config = { provider: 'openai', model: 'gpt-5.6' }
    const prior = createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '12h' }, modelRequest())
    const marked = { type: 'input_text' as const, text: 'Tool result.', prompt_cache_breakpoint: { mode: 'explicit' as const } }
    const input = [...prior.input, { type: 'function_call_output' as const, call_id: 'call', output: [marked] }]
    const disabled = applyOpenAIResponsesPromptCachePolicy({ ...config, openaiPromptCacheTtl: 'off' }, { ...prior, input })
    expect(disabled.prompt_cache_options).toEqual({ mode: 'explicit' })
    expect(inputOf(disabled)[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: SYSTEM }] })
    expect(inputOf(disabled).at(-1)).toMatchObject({ output: [{ type: 'input_text', text: marked.text }] })
    expect(JSON.stringify(disabled.input)).not.toContain('prompt_cache_breakpoint')
    expect(JSON.stringify(input).match(/prompt_cache_breakpoint/gu)).toHaveLength(2)
  })

  it.each<ProviderConfig>([
    { provider: 'openai', model: 'gpt-5.5' },
    { provider: 'openai', model: 'gpt-5.6', baseUrl: 'https://gateway.example/v1' },
    { provider: 'openai', model: 'gpt-5.6', protocolAdapterId: 'custom' },
    { provider: 'openai', model: 'gpt-5.6', authToken: 'account' },
    { provider: 'openai', model: 'gpt-5.6', keyless: true },
    { provider: 'openai', model: 'gpt-5.6', oauthCredentials: {
      provider: 'openai-codex', credentialId: 'id', access: 'token', refresh: 'refresh', expires: 1,
    } },
    { provider: 'openai-codex', model: 'gpt-6-luna' },
    { provider: 'moonshotai', model: 'kimi-k3', kimiPromptCacheTtl: '1h' },
    { provider: 'xai', model: 'gpt-5.6', baseUrl: 'https://api.openai.com/v1' },
  ])('ignores an inapplicable off preference on $provider $model $baseUrl', config => {
    expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: 'off' }, modelRequest()))
      .toStrictEqual(createResponsesHarnessModelRequest(config, modelRequest()))
  })

  it.each(['streaming', 'non_streaming'] as const)('disables both prefix writes and implicit caching on SDK HTTP %s', async requestMode => {
    const requests: OpenAIResponsesRequestBody[] = []
    const providerFetch: typeof fetch = async (input, init) => {
      requests.push(await new Request(input, init).json() as OpenAIResponsesRequestBody)
      const result = completion(requests.length, 'gpt-6.3-astra')
      return requestMode === 'non_streaming' ? Response.json(result.response)
        : new Response('data: ' + JSON.stringify(result) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    const provider = new OpenAIResponsesProvider({
      provider: 'openai', model: 'gpt-6.3-astra', apiKey: 'fixture', providerFetch, requestMode, openaiPromptCacheTtl: 'off',
    })
    const args = { prompt_cache_breakpoint: 'user value' }
    const request = modelRequest({
      systemPrompt: SYSTEM + ' Local settings.', systemPromptCachePrefixLength: SYSTEM.length,
      context: [{ content: [text('Shared rules.')], metadata: { placement: 'session_prefix' } }],
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { prompt_cache_breakpoint: { type: 'string' } } } }],
      messages: [
        ...modelRequest().messages,
        { role: 'assistant', content: [], toolCalls: [{ name: 'lookup', id: 'call', arguments: args, argumentsJson: JSON.stringify(args) }] },
        { role: 'tool', content: [text('OK')], toolResult: { callId: 'call', toolName: 'lookup', status: 'completed', isError: false } },
      ],
    })
    try {
      for (const turnId of ['first', 'second']) {
        const events = []
        for await (const event of provider.harnessModel.stream({ ...request, turnId })) events.push(event)
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(events).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ inputTokens: 100 }) }))
      }
      expect(requests.map(body => body.prompt_cache_options)).toEqual([
        { mode: 'explicit' }, { mode: 'explicit', comparison_response_id: 'response-1' },
      ])
      for (const body of requests) {
        expect(body.stream).toBe(requestMode === 'streaming')
        expect(body.prompt_cache_key).toBe('session-alpha')
        expect(body.tools?.[0]).toMatchObject({ parameters: { properties: { prompt_cache_breakpoint: { type: 'string' } } } })
        expect(inputOf(body).slice(0, 2)).toEqual([
          { role: 'developer', content: [{ type: 'input_text', text: request.systemPrompt }] },
          { role: 'user', content: [{ type: 'input_text', text: expect.stringContaining('Shared rules.') }] },
        ])
        expect(body.input).toContainEqual(expect.objectContaining({ type: 'function_call', arguments: JSON.stringify(args) }))
      }
    } finally { provider.destroy() }
  })

  it.each(['in_memory', '24h'] as const)('sends the selected earlier-model retention over SDK HTTP (%s)', async retention => {
    const requests: OpenAIResponsesRequestBody[] = []
    const providerFetch: typeof fetch = async (input, init) => {
      requests.push(await new Request(input, init).json() as OpenAIResponsesRequestBody)
      return Response.json(completion(requests.length, 'gpt-4.1').response)
    }
    const config = { provider: 'openai', model: 'gpt-5.6', baseUrl: 'https://eu.api.openai.com/v1' }
    const provider = new OpenAIResponsesProvider({
      ...config, apiKey: 'fixture', providerFetch, requestMode: 'non_streaming',
      openaiChatPromptCacheTtl: 'off', openaiPromptCacheTtl: '12h', openaiPromptCacheRetention: retention,
    })
    const request = modelRequest({ modelId: 'gpt-4.1' })
    try {
      const events = []
      for await (const event of provider.harnessModel.stream(request)) events.push(event)
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ model: 'gpt-4.1', prompt_cache_retention: retention,
        prompt_cache_key: createResponsesHarnessModelRequest(config, request).prompt_cache_key })
      expect(requests[0]).not.toHaveProperty('prompt_cache_options')
      expect(JSON.stringify(requests[0]?.input)).not.toContain('prompt_cache_breakpoint')
      expect(events.find(event => event.type === 'usage')?.usage).not.toHaveProperty('cacheWriteInputTokens')
    } finally { provider.destroy() }
  })

  it.each<ProviderConfig>([
    { provider: 'openai', model: 'gpt-5.6' },
    { provider: 'openai', model: 'gpt-5.5' },
    { provider: 'openai', model: 'gpt-4.1-mini' },
    { provider: 'openai', model: 'gpt-4.1', baseUrl: 'https://relay.example/v1' },
    { provider: 'openai', model: 'gpt-4.1', protocolAdapterId: 'adapter' },
    { provider: 'openai', model: 'gpt-4.1', authToken: 'token' },
    { provider: 'openai', model: 'gpt-4.1', keyless: true },
    { provider: 'openai', model: 'gpt-4.1', oauthCredentials: {
      provider: 'openai-codex', credentialId: 'id', access: 'token', refresh: 'refresh', expires: 1,
    } },
    { provider: 'openai-codex', model: 'gpt-5.4' },
    { provider: 'xai', model: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1' },
  ])('ignores Chat settings and unsupported retention on $provider $model $baseUrl', config => {
    expect(createResponsesHarnessModelRequest({
      ...config, openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '24h',
    }, modelRequest())).toStrictEqual(createResponsesHarnessModelRequest(config, modelRequest()))
  })

  it.each(['gpt-5.5', 'gpt-4.1', 'unlisted-model-alias'])(
    'keeps implicit caching and groups the public prefix on %s', (model) => {
      const config = { provider: 'openai', model }
      const alpha = createResponsesHarnessModelRequest(config, modelRequest())
      const beta = createResponsesHarnessModelRequest(config, modelRequest({
        sessionId: 'beta', cacheHint: { key: 'session-beta', stablePrefixMessageCount: 0 },
        messages: [{ role: 'user', content: [text('A different question.')] }],
      }))
      expect(alpha.instructions).toBe(SYSTEM)
      expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '12h' }, modelRequest())).toStrictEqual(alpha)
      expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheRetention: 'default' }, modelRequest())).toStrictEqual(alpha)
      expect(alpha).not.toHaveProperty('prompt_cache_retention')
      expect(alpha.input[0]).toMatchObject({ role: 'user' })
      expect(alpha.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u)
      expect(beta.prompt_cache_key).toBe(alpha.prompt_cache_key)
      expect(JSON.stringify(alpha)).not.toContain('prompt_cache_breakpoint')
      expect(createResponsesHarnessModelRequest(config, modelRequest({ systemPrompt: 'New instructions.' })).prompt_cache_key)
        .not.toBe(alpha.prompt_cache_key)
      expect(createResponsesHarnessModelRequest(config, modelRequest({ tools: [] })).prompt_cache_key)
        .not.toBe(alpha.prompt_cache_key)
    },
  )

  it.each(['https://api.openai.com/v1/', 'https://api.openai.com:443/v1', 'HTTPS://API.OPENAI.COM/v1'])(
    'recognizes the official API endpoint %s', (baseUrl) => {
      const request = createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5.6', baseUrl }, modelRequest())
      expect(request.prompt_cache_key).toBe('session-alpha')
      expect(request.input[0]).toMatchObject({ role: 'developer' })
    },
  )

  it('places the boundary before changing system suffixes and separately projected system messages', () => {
    const prefix = ' \nShared 😀 instructions.'
    const requestFor = (suffix: string) => createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5.6' }, modelRequest({
      systemPrompt: `${prefix}\n\n${suffix} \n`, systemPromptCachePrefixLength: prefix.length,
      messages: [{ role: 'system', content: [text('Turn-specific system context.')] }, ...modelRequest().messages],
    }))
    const alpha = requestFor('Workspace A permissions.')
    const beta = requestFor('Workspace B permissions.')
    const contentOf = (wire: typeof alpha) => {
      const first = wire.input[0]
      if (!first || !('role' in first) || first.role !== 'developer' || !('content' in first) || !Array.isArray(first.content)) throw new Error('Expected developer instructions')
      return first.content
    }
    const alphaContent = contentOf(alpha)
    const betaContent = contentOf(beta)
    expect(alphaContent[0]).toEqual({ type: 'input_text', text: prefix.trimStart(), prompt_cache_breakpoint: { mode: 'explicit' } })
    expect(betaContent[0]).toEqual(alphaContent[0])
    expect(alphaContent[1]).toEqual({ type: 'input_text', text: '\n\nWorkspace A permissions.\n\nTurn-specific system context.' })
    expect(betaContent[1]).toEqual({ type: 'input_text', text: '\n\nWorkspace B permissions.\n\nTurn-specific system context.' })
    expect(alphaContent.map((part) => part.type === 'input_text' ? part.text : '').join(''))
      .toBe(`${prefix.trimStart()}\n\nWorkspace A permissions.\n\nTurn-specific system context.`)
    expect(alpha.tools).toEqual(beta.tools)
    expect(alpha.input.slice(1)).toEqual(beta.input.slice(1))
  })

  it('keeps a legacy public-prefix group stable across dynamic suffix changes', () => {
    const prefix = 'Stable system instructions.'
    const requestFor = (suffix: string) => createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5.5' }, modelRequest({
      systemPrompt: `${prefix}\n\n${suffix}`, systemPromptCachePrefixLength: prefix.length,
    }))
    const alpha = requestFor('Workspace A permissions.')
    const beta = requestFor('Workspace B permissions.')
    expect(alpha.prompt_cache_key).toBe(beta.prompt_cache_key)
    expect(alpha.instructions).not.toBe(beta.instructions)
    expect(alpha.instructions).toBe(`${prefix}\n\nWorkspace A permissions.`)
    expect(beta.instructions).toBe(`${prefix}\n\nWorkspace B permissions.`)
  })

  it('leaves caching implicit for tools-only input and an explicitly non-shared system', () => {
    const config = { provider: 'openai', model: 'gpt-5.6' }
    const toolsOnly = createResponsesHarnessModelRequest(config, modelRequest({ systemPrompt: undefined }))
    expect(toolsOnly.prompt_cache_key).toBe('session-alpha')
    expect(toolsOnly).not.toHaveProperty('instructions')
    expect(toolsOnly.input[0]).toMatchObject({ role: 'user' })
    expect(JSON.stringify(toolsOnly)).not.toContain('prompt_cache_breakpoint')
    expect(toolsOnly.tools).toEqual(createResponsesHarnessModelRequest(config, modelRequest()).tools)
    const dynamicSystem = createResponsesHarnessModelRequest(config, modelRequest({ systemPromptCachePrefixLength: 0 }))
    expect(dynamicSystem.input[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: SYSTEM }] })
    expect(JSON.stringify(dynamicSystem)).not.toContain('prompt_cache_breakpoint')
    expect(dynamicSystem).not.toHaveProperty('prompt_cache_options')
  })

  it('does not transfer Kimi Chat preferences to Responses or replace explicit request options', () => {
    const config = { provider: 'moonshotai', model: 'kimi-k3', kimiChatPromptCacheTtl: '1h' } as const
    const wire = createResponsesHarnessModelRequest(config, modelRequest())
    expect(wire).not.toHaveProperty('prompt_cache_options')
    const explicit = { ...wire, prompt_cache_options: { mode: 'implicit' as const } }
    expect(applyOpenAIResponsesPromptCachePolicy({ ...config, kimiPromptCacheTtl: '1h' }, explicit)).toEqual(explicit)
  })

  it('groups legacy requests by cache-sensitive rendering rather than output sampling controls', () => {
    const config = { provider: 'openai', model: 'gpt-5.5' }
    const base = createResponsesHarnessModelRequest(config, modelRequest())
    const keyFor = (changes: Partial<OpenAIResponsesRequestBody>) => applyOpenAIResponsesPromptCachePolicy(config, { ...base, ...changes }).prompt_cache_key
    for (const changes of [
      { model: 'gpt-4.1' }, { reasoning: { effort: 'high' as const } }, { parallel_tool_calls: false },
      { text: { verbosity: 'low' as const } }, { text: { format: { type: 'json_object' as const } } },
    ]) expect(keyFor(changes)).not.toBe(base.prompt_cache_key)
    for (const changes of [
      { max_output_tokens: 300 }, { temperature: 0.3 }, { top_p: 0.8 }, { reasoning: { summary: 'auto' as const } },
    ]) expect(keyFor(changes)).toBe(base.prompt_cache_key)
  })

  it.each(['gpt-5.6', 'gpt-6-luna', 'gpt-6.2-sol'])(
    'moves instructions into a leading developer message without explicit breakpoints on openai-codex %s', (model) => {
      const longKey = 'session-' + 'a'.repeat(80)
      const config = createTestProviderConfig({ provider: 'openai-codex', model })
      const request = createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '12h' }, modelRequest({
        cacheHint: { key: longKey, stablePrefixMessageCount: 0 },
      }))
      expect(request).not.toHaveProperty('instructions')
      expect(request.prompt_cache_key).toBe(longKey.slice(0, 64))
      expect(request).not.toHaveProperty('prompt_cache_options')
      expect(request.input[0]).toEqual({
        role: 'developer',
        content: [{ type: 'input_text', text: SYSTEM }],
      })
      expect(request.input[1]).toMatchObject({ role: 'user' })
      expect(JSON.stringify(request)).not.toContain('prompt_cache_breakpoint')
    },
  )

  it('keeps the shared stage prefix and current permissions in separate subscription developer items', () => {
    const prefix = 'Shared policy 😀.'
    const wire = (permissions: string) => createResponsesHarnessModelRequest({ provider: 'openai-codex', model: 'gpt-6.2-sol' }, modelRequest({
      systemPrompt: prefix + '\n\n' + permissions, systemPromptCachePrefixLength: prefix.length,
      context: [{ content: [text('Host stage')], metadata: { placement: 'session_prefix', separateSystemPromptCacheBlocks: true } }],
    }))
    const planner = wire('Read only.'), executor = wire('Current workspace edits admitted.')
    expect(planner.input[0]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: prefix }] })
    expect(executor.input[0]).toEqual(planner.input[0])
    expect(executor.input[1]).toEqual({ role: 'developer', content: [{ type: 'input_text', text: '\n\nCurrent workspace edits admitted.' }] })
    expect(executor.input.slice(2)).toEqual(planner.input.slice(2))
    expect(executor).not.toHaveProperty('instructions')
  })

  it.each<ProviderConfig>([
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'xai', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1' },
    { provider: 'openai-codex', model: 'gpt-5.5' },
    { provider: 'openai', model: 'gpt-6-luna', baseUrl: 'https://gateway.example/v1' },
    { provider: 'openai', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com.example/v1' },
    { provider: 'openai', model: 'gpt-6-luna', baseUrl: 'http://api.openai.com/v1' },
    { provider: 'openai', model: 'gpt-6-luna', baseUrl: 'https://api.openai.com/v1?gateway=custom' },
  ])('preserves existing caching on $provider $baseUrl', (config) => {
    const request = createResponsesHarnessModelRequest(config, modelRequest())
    expect(createResponsesHarnessModelRequest({ ...config, openaiPromptCacheTtl: '12h' }, modelRequest())).toStrictEqual(request)
    expect(request).not.toHaveProperty('prompt_cache_options')
    expect(request.prompt_cache_key).toBe('session-alpha')
    expect(request.instructions).toBe(SYSTEM)
    expect(request.input[0]).toMatchObject({ role: 'user' })
    expect(JSON.stringify(request)).not.toContain('prompt_cache_breakpoint')
  })

  it.each(['gpt-5.6', 'gpt-5.5'])('keeps stateless history, native reasoning, recovery and compaction in the SDK-serialized %s cache group', async (modelId) => {
    const requests: OpenAIResponsesRequestBody[] = []
    const fetchFixture: typeof fetch = async (_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected the SDK JSON request body.')
      const request = JSON.parse(init.body) as OpenAIResponsesRequestBody
      const index = requests.push(request) - 1
      return new Response(`event: response.completed\ndata: ${JSON.stringify(completion(index, modelId))}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const provider = new OpenAIResponsesProvider({
      provider: 'openai', model: modelId, apiKey: 'local-fixture-only', providerFetch: fetchFixture, openaiPromptCacheTtl: '12h',
    })
    try {
      const storage = createInMemoryHarnessStorage()
      const options = { model: provider.harnessModel, tools: [tool], storage, compactor: createModelHarnessCompactor(provider.harnessModel) }
      const core = createHarnessCore(options)
      const settingsFor = (sessionId: string) => ({
        systemPrompt: `${SYSTEM}\n\nCurrent workspace: ${sessionId}.`, systemPromptCachePrefixLength: SYSTEM.length,
      })
      await run(core, 'alpha', 'Read record A.', settingsFor('alpha'))
      await run(core, 'beta', 'Summarize record B.', settingsFor('beta'))
      await run(core, 'alpha', 'Continue with record A.', settingsFor('alpha'))
      const recovered = createHarnessCore(options)
      await recovered.recoverSession('alpha')
      await run(recovered, 'alpha', 'Continue after recovery.', {})
      expect((await recovered.compactSession({ sessionId: 'alpha' })).status).toBe('compacted')
      await run(recovered, 'alpha', 'Verify the record without changing it.', {})

      expect(requests).toHaveLength(7)
      for (const [index, request] of requests.entries()) {
        expect(request.tools).toEqual(requests[0]!.tools)
        const settings = settingsFor(index === 2 ? 'beta' : 'alpha')
        if (modelId === 'gpt-5.6') {
          const sameSession = index > 0 && index !== 2 && index !== 3
          expect(request.prompt_cache_options).toEqual({
            ttl: '12h', ...(sameSession && { comparison_response_id: 'response-' + (index - 1) }),
          })
          expect(inputOf(request)[0]).toEqual({ role: 'developer', content: [
            { type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit' } },
            { type: 'input_text', text: settings.systemPrompt.slice(SYSTEM.length) },
          ] })
          if (index === 2) expect(request.prompt_cache_key).not.toBe(requests[0]!.prompt_cache_key)
          else expect(request.prompt_cache_key).toBe(requests[0]!.prompt_cache_key)
        } else {
          expect(request).not.toHaveProperty('prompt_cache_options')
          expect(request.instructions).toBe(settings.systemPrompt)
          expect(request.prompt_cache_key).toBe(requests[0]!.prompt_cache_key)
        }
      }
      for (const [before, after] of [[0, 1], [1, 3], [3, 4], [4, 5]]) {
        const prefix = inputOf(requests[before!]!)
        expect(inputOf(requests[after!]!).slice(0, prefix.length)).toEqual(prefix)
      }
      expect(JSON.stringify(requests[4]!.input)).toContain('opaque-native-reasoning')
      expect(JSON.stringify(requests[2]!.input)).not.toContain('Read record A.')
      const summaryIndex = modelId === 'gpt-5.6' ? 1 : 0
      expect(inputOf(requests[6]!)[summaryIndex]).toMatchObject({ role: 'user' })
      expect(JSON.stringify(inputOf(requests[6]!)[summaryIndex])).toContain('先前对话的模型摘要，供继续任务时参考')
      expect((await recovered.getSession('alpha'))?.messages[0]?.content).toEqual([text('Read record A.')])
      expect((await recovered.getSession('alpha'))?.systemPromptCachePrefixLength).toBe(SYSTEM.length)
    } finally { provider.destroy() }
  })

  it.each(['openai', 'openai-codex'])('keeps %s WebSocket effort updates in the new suffix and retains the request baseline', async provider => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture WebSocket address.')
    const transport = new ResponsesWebSocketTransport(`http://127.0.0.1:${address.port}/v1`, { Authorization: 'Bearer fixture' }, connectLoopbackResponsesSocket)
    const frames: Record<string, unknown>[] = []
    server.on('connection', socket => socket.on('message', bytes => {
      const index = frames.push(JSON.parse(bytes.toString()) as Record<string, unknown>)
      socket.send(JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: `response-${index}` } }))
      socket.send(JSON.stringify(completion(index, 'gpt-6-sol')))
    }))
    try {
      const model = createResponsesHarnessModel({
        getConfig: () => ({ provider, model: 'gpt-6-sol', ...(provider === 'openai-codex' ? { baseUrl: 'https://chatgpt.com/backend-api/codex' } : {}) }),
        getTransport: () => ({ stream: async (request, options) => transport.stream(request, options) }),
        registerAbortController: () => () => {},
      })
      const messages: HarnessModelMessage[] = []
      const samples: ResponsesWebSocketSample[] = []
      for (const [index, effort] of (['high', 'low', 'high'] as const).entries()) {
        messages.push({ role: 'user', content: [text(`Input ${index}`)] })
        const events: HarnessModelEvent[] = []
        const request = modelRequest({ requestId: `ws-${index}`, messages, tools: [], reasoning: { enabled: true, effort } })
        let readSample: (() => ResponsesWebSocketSample | undefined) | undefined
        let manifestItems: number | undefined
        const stop = observeProviderRequestManifests(request.cacheHint, (manifest, read) => {
          manifestItems = manifest.messageSignatures.length
          readSample = read
        })
        try { for await (const event of model.stream(request)) events.push(event) } finally { stop() }
        const sample = readSample?.()
        expect(sample?.firstResponseEventMs).toBeGreaterThanOrEqual(0)
        expect(sample?.sentInputItems).toBe((frames[index].input as unknown[]).length)
        expect(manifestItems).toBe(sample?.fullInputItems)
        samples.push(sample!)
        expect(events.some(event => event.type === 'error')).toBe(false)
        const continuation = events.find(event => event.type === 'provider_continuation')!
        messages.push({ role: 'assistant', content: [text(events.flatMap(event => event.type === 'text_delta' ? [event.delta] : []).join(''))], providerContinuation: continuation.continuation })
      }
      expect(frames.map(frame => frame.reasoning)).toEqual([{ effort: 'high' }, { effort: 'high' }, { effort: 'high' }])
      expect(samples.map(sample => sample.mode)).toEqual(['full', 'delta', 'delta'])
      expect(new Set(samples.map(sample => sample.connectionId)).size).toBe(1)
      for (const index of [1, 2]) {
        expect(frames[index]).toMatchObject({ previous_response_id: `response-${index}`, input: [
          { type: 'configuration_update', reasoning: { effort: index === 1 ? 'low' : 'high' } },
          { role: 'user', content: [{ type: 'input_text', text: `Input ${index}` }] },
        ] })
        expect(frames[index].input).toHaveLength(2)
      }
    } finally {
      transport.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(['enabled', 'disabled'] as const)('replays the original WS screenshot over HTTP and compacts with compression %s', async compression => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture WebSocket address.')
    const config = createTestProviderConfig({ provider: 'openai', model: 'gpt-6.1-terra', providerFetch: vi.fn() })
    const socketProvider = new OpenAIResponsesProvider(config, {
      connectWebSocket: (_url, headers, observer) => connectLoopbackResponsesSocket(`ws://127.0.0.1:${address.port}/v1/responses`, headers, observer),
    })
    let seq = 0
    const frames: OpenAIResponsesRequestBody[] = []
    server.on('connection', socket => socket.on('message', bytes => {
      frames.push(JSON.parse(bytes.toString()))
      const done = completion(seq++, config.model)
      socket.send(JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: done.response.id } }))
      socket.send(JSON.stringify({ ...done, response: { ...done.response, image: { context_compression: compression } } }))
    }))
    const requests: OpenAIResponsesRequestBody[] = []
    const http = new OpenAIResponsesProvider({ ...config, providerFetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return new Response(`data: ${JSON.stringify(completion(seq++, config.model))}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } })
    } })
    try {
      const storage = createInMemoryHarnessStorage()
      const screenshot = base64ImagePart()
      const tools: HarnessTool[] = [{ ...tool, execute: () => ({ status: 'completed', content: [screenshot] }) }]
      await run(createHarnessCore({ storage, tools, model: socketProvider.harnessModel }), 'with-image', 'Read the record.')
      expect(frames).toHaveLength(2)
      expect(frames[0]?.image).toBeUndefined()
      expect(frames[1]?.image).toEqual({ context_compression: compression })
      expect(JSON.stringify(frames[1]?.input)).toContain(screenshot.source.data)
      const model = http.harnessModel
      const recovered = createHarnessCore({ storage, tools, model, compactor: createModelHarnessCompactor(model) })
      await recovered.recoverSession('with-image')
      await run(recovered, 'with-image', 'Continue without changing the record.')
      await run(recovered, 'other', 'Independent session.')
      expect((await recovered.compactSession({ sessionId: 'with-image' })).status).toBe('compacted')
      expect(requests).toHaveLength(3)
      expect(requests[1]?.image).toBeUndefined()
      for (const index of [0, 2]) {
        expect(requests[index]?.image).toEqual({ context_compression: compression })
        expect(JSON.stringify(requests[index]?.input)).toContain(screenshot.source.data)
      }
    } finally {
      http.destroy()
      socketProvider.destroy()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('omits top-level image compression on ChatGPT subscription even after receiving compression receipts or legacy continuations', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture WebSocket address.')
    const config = createTestProviderConfig({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
    })
    const transport = new ResponsesWebSocketTransport(`http://127.0.0.1:${address.port}/v1`, { Authorization: 'Bearer fixture' }, connectLoopbackResponsesSocket)
    let seq = 0
    const frames: OpenAIResponsesRequestBody[] = []
    server.on('connection', socket => socket.on('message', bytes => {
      frames.push(JSON.parse(bytes.toString()))
      const done = completion(seq++, config.model)
      socket.send(JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: done.response.id } }))
      socket.send(JSON.stringify({ ...done, response: { ...done.response, image: { context_compression: 'enabled' } } }))
    }))
    try {
      const storage = createInMemoryHarnessStorage()
      const screenshot = base64ImagePart()
      const tools: HarnessTool[] = [{ ...tool, execute: () => ({ status: 'completed', content: [screenshot] }) }]
      const model = createResponsesHarnessModel({
        getConfig: () => config,
        getTransport: () => ({ stream: async (request, options) => transport.stream(request, options) }),
        registerAbortController: () => () => {},
      })
      const core = createHarnessCore({ storage, tools, model })
      await run(core, 'codex-image', 'Read the record.')
      expect(frames).toHaveLength(2)
      expect(frames[0]?.image).toBeUndefined()
      expect(frames[1]?.image).toBeUndefined()
      expect(JSON.stringify(frames[1]?.input)).toContain(screenshot.source.data)
      const persisted = await core.getSession('codex-image')
      const assistant = persisted?.messages.find(message => message.role === 'assistant' && message.providerContinuation)
      expect(assistant?.providerContinuation?.data).not.toHaveProperty('imageContextCompression')

      // Legacy persisted sessions that already recorded imageContextCompression must also omit top-level image.
      const { createProviderContinuation } = await import('../protocol/provider-continuation')
      const { createResponsesHarnessModelRequest } = await import('./harness-request')
      const legacyContinuation = createProviderContinuation({
        provider: 'openai-codex', protocol: 'openai-responses', modelId: 'gpt-6.2-sol', endpoint: config.baseUrl!,
      }, { imageContextCompression: 'enabled', outputItems: [] })
      const wire = createResponsesHarnessModelRequest(config, createTestHarnessModelRequest({
        modelId: config.model,
        messages: [
          { role: 'user', content: [screenshot] },
          { role: 'assistant', content: [text('Done.')], providerContinuation: legacyContinuation },
          { role: 'user', content: [text('Continue.')] },
        ],
      }))
      expect(wire.image).toBeUndefined()
      expect(JSON.stringify(wire.input)).toContain(screenshot.source.data)
    } finally {
      transport.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('continues tool calls over one WebSocket and sends full history when cache options change', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture WebSocket address.')
    const config = createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-6.3-astra', providerFetch: vi.fn() })
    let connections = 0
    const provider = new OpenAIResponsesProvider({ ...config, openaiPromptCacheTtl: '12h' }, {
      connectWebSocket: (_url, headers, observer) => {
        connections++
        return connectLoopbackResponsesSocket(`ws://127.0.0.1:${address.port}/v1/responses`, headers, observer)
      },
    })
    const frames: Record<string, unknown>[] = []
    server.on('connection', socket => socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
      const index = frames.push(frame) - 1
      socket.send(JSON.stringify({ type: 'response.created', sequence_number: 0, response: { id: `response-${index}` } }))
      const done = completion(index, config.model)
      socket.send(JSON.stringify({ ...done, response: { ...done.response, image: { context_compression: 'enabled' } } }))
    }))
    try {
      const core = createHarnessCore({ model: provider.harnessModel, tools: [tool] })
      const settings = {
        systemPrompt: `${SYSTEM}\n\nCurrent workspace: alpha.`, systemPromptCachePrefixLength: SYSTEM.length,
      }
      await run(core, 'ws-alpha', 'Read record A.', settings)
      expect(frames).toHaveLength(2)
      expect(frames[0]!.prompt_cache_options).toEqual({ ttl: '12h' })
      expect(frames[0]!.image).toBeUndefined()
      expect(frames[1]!.image).toEqual({ context_compression: 'enabled' })
      expect(frames[1]!.prompt_cache_options).toEqual({ ttl: '12h', comparison_response_id: 'response-0' })
      expect((frames[0]!.input as unknown[])[0]).toEqual({ role: 'developer', content: [
        { type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit' } },
        { type: 'input_text', text: '\n\nCurrent workspace: alpha.' },
      ] })
      expect(frames[1]).toMatchObject({
        previous_response_id: 'response-0',
        input: [{ type: 'function_call_output', call_id: 'lookup-1' }],
      })
      expect(frames[1]!.input).toHaveLength(1)
      provider.updateConfig({ ...config, openaiPromptCacheTtl: 'off' })
      await run(core, 'ws-alpha', 'Continue after turning caching off.', settings)
      await run(core, 'ws-alpha', 'Continue once more.', settings)
      provider.updateConfig({ ...config, openaiPromptCacheTtl: '30m' })
      await run(core, 'ws-alpha', 'Return to default caching.', settings)
      expect(connections).toBe(1)
      expect(config.providerFetch).not.toHaveBeenCalled()
      expect(frames.map(frame => frame.previous_response_id)).toEqual([null, 'response-0', null, 'response-2', null])
      for (const index of [2, 3]) {
        expect(frames[index]!.prompt_cache_options).toEqual({ mode: 'explicit', comparison_response_id: 'response-' + (index - 1) })
        expect(JSON.stringify(frames[index]!.input)).not.toContain('prompt_cache_breakpoint')
      }
      expect(frames[2]!.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'lookup-1' }))
      expect(frames[3]!.input).toHaveLength(1)
      expect(frames[4]!.prompt_cache_options).toEqual({ comparison_response_id: 'response-3' })
      expect((frames[4]!.input as unknown[])[0]).toEqual((frames[0]!.input as unknown[])[0])
    } finally {
      provider.destroy()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('supports prefix-only 12h TTL, skips sharedSessionPrefix 12h breakpoints across dynamic system suffixes, and classifies Rosalind generations accurately', () => {
    const sharedContext: HarnessModelRequest['context'] = [
      {
        id: 'workspace-agents-instructions',
        label: 'AGENTS.md',
        metadata: { source: 'workspace-agents-instructions', placement: 'session_prefix' },
        content: [text('Shared repository rules.')],
      },
      {
        id: 'agent-identity:task-1',
        metadata: { placement: 'session_prefix', cacheScope: 'instance' },
        content: [text('{"taskId":"task-1"}')],
      },
    ]
    const reqWithDynamicSuffix = modelRequest({
      systemPrompt: `${SYSTEM}\n\nWorkspace-specific suffix.`,
      systemPromptCachePrefixLength: SYSTEM.length,
      context: sharedContext,
    })
    const reqStaticSystem = modelRequest({
      systemPrompt: SYSTEM,
      systemPromptCachePrefixLength: SYSTEM.length,
      context: sharedContext,
    })

    // With a dynamic system suffix, 12h_prefix keeps the first 12h breakpoint on
    // the stable system prefix and skips the trailing 12h breakpoint on
    // sharedSessionPrefix so the mutable suffix is never billed at the 12h rate.
    const prefix12hWithDynamic = createResponsesHarnessModelRequest({
      provider: 'openai',
      model: 'gpt-6.2.1',
      openaiProtocol: 'chat_completions',
      modelProtocols: { 'gpt-6.2.1': 'responses' },
      openaiPromptCacheTtl: '12h_prefix',
    }, reqWithDynamicSuffix)
    expect(prefix12hWithDynamic).not.toHaveProperty('prompt_cache_options')
    expect(prefix12hWithDynamic.input[0]).toEqual({
      role: 'developer',
      content: [
        { type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } },
        { type: 'input_text', text: '\n\nWorkspace-specific suffix.' },
      ],
    })
    expect(JSON.stringify(prefix12hWithDynamic.input[1])).not.toContain('prompt_cache_breakpoint')
    expect(JSON.stringify(prefix12hWithDynamic.input[2])).not.toContain('prompt_cache_breakpoint')

    // Without a dynamic system suffix, 12h_prefix still places a 12h breakpoint on sharedSessionPrefix.
    const prefix12hStatic = createResponsesHarnessModelRequest({
      provider: 'openai',
      model: 'gpt-6-rosalind',
      openaiPromptCacheTtl: '12h_prefix',
    }, reqStaticSystem)
    expect(prefix12hStatic).not.toHaveProperty('prompt_cache_options')
    expect(prefix12hStatic.input[0]).toEqual({
      role: 'developer',
      content: [
        { type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } },
      ],
    })
    expect(prefix12hStatic.input[1]).toMatchObject({
      role: 'user',
      content: [expect.objectContaining({
        type: 'input_text',
        prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' },
      })],
    })
    expect(JSON.stringify(prefix12hStatic.input[2])).not.toContain('prompt_cache_breakpoint')

    // Default 30m keeps the sharedSessionPrefix explicit breakpoint even with a dynamic system suffix.
    const default30mWithDynamic = createResponsesHarnessModelRequest({
      provider: 'openai',
      model: 'gpt-6.2.1',
      openaiPromptCacheTtl: '30m',
    }, reqWithDynamicSuffix)
    expect(default30mWithDynamic.input[1]).toMatchObject({
      role: 'user',
      content: [expect.objectContaining({
        type: 'input_text',
        prompt_cache_breakpoint: { mode: 'explicit' },
      })],
    })

    // Full-session 12h also stays active when a chat_completions channel overrides one model to responses.
    const full12h = createResponsesHarnessModelRequest({
      provider: 'openai',
      model: 'gpt-daybreak-blue-latest',
      openaiProtocol: 'chat_completions',
      modelProtocols: { 'gpt-daybreak-blue-latest': 'responses' },
      openaiPromptCacheTtl: '12h',
    }, reqWithDynamicSuffix)
    expect(full12h.prompt_cache_options).toEqual({ ttl: '12h' })
    expect(full12h.input[0]).toEqual({
      role: 'developer',
      content: [
        { type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit' } },
        { type: 'input_text', text: '\n\nWorkspace-specific suffix.' },
      ],
    })
    expect(full12h.input[1]).toMatchObject({
      role: 'user',
      content: [expect.objectContaining({
        type: 'input_text',
        prompt_cache_breakpoint: { mode: 'explicit' },
      })],
    })

    // Legacy GPT-5.5 Rosalind models must not receive explicit breakpoints or 12h request TTL.
    for (const legacyModel of ['gpt-rosalind-research', 'gpt-rosalind-discovery'] as const) {
      for (const ttl of ['30m', '12h_prefix', '12h'] as const) {
        const legacy = createResponsesHarnessModelRequest({
          provider: 'openai',
          model: legacyModel,
          openaiPromptCacheTtl: ttl,
        }, reqStaticSystem)
        expect(legacy.instructions).toBe(SYSTEM)
        expect(legacy).not.toHaveProperty('prompt_cache_options')
        expect(JSON.stringify(legacy.input)).not.toContain('prompt_cache_breakpoint')
      }
    }

    const fineTuned = createResponsesHarnessModelRequest({
      provider: 'openai',
      model: 'ft:gpt-5.6:org:custom:1',
      openaiPromptCacheTtl: '12h_prefix',
    }, modelRequest())
    expect(fineTuned.input[0]).toMatchObject({
      role: 'developer',
      content: [{ type: 'input_text', text: SYSTEM, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } }],
    })
  })
})
