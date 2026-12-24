// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import { resolveEffectiveChannelProtocolPreference } from '@shared/providers/openaiProtocol'
import { RUNTIME_PROMPT_IMAGE_MAX_COUNT } from '@shared/runtime/context/runtimePromptImage'
import { afterEach, describe, expect, it, vi } from 'vitest'

const providerVcrHarness = vi.hoisted(() => ({
  runProviderVcr: vi.fn(async (options: { create: () => Promise<unknown> }) => (
    await options.create()
  )),
}))

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

vi.mock('../testing/provider-vcr-harness', async (importOriginal) => ({
  ...await importOriginal<typeof import('../testing/provider-vcr-harness')>(),
  runProviderVcr: providerVcrHarness.runProviderVcr,
}))

import type { ProviderConfig } from '../../ai/types'
import { approximateFullProviderRequestTokens } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import {
  collectModelEvents,
  createTestProviderConfig,
  createTestToolCall,
  createTestToolResultMessage,
} from '../test-support'
import {
  createOpenAICompatibleHarnessModelRequest,
  projectHarnessModelRequestToOpenAICompatible,
} from './openai-compatible-harness-model'
import {
  CONFIG,
  FINAL_OUTPUT_CONTRACT,
  OPTIONAL_FINAL_OUTPUT_CONTRACT,
  TOOL_RESULT_PNG_DATA,
  chunk,
  completionCreateMock,
  completionStream,
  createModelWithClient,
  modelRequest,
  nestedObjectSchema,
  text,
  toolResultImage,
  urlImage,
} from './test-support/harness-model-fixture'

afterEach(() => {
  vi.unstubAllEnvs()
  providerVcrHarness.runProviderVcr.mockClear()
  vi.mocked(net.fetch).mockReset()
})

describe('OpenAI-compatible raw HarnessModel request projection', () => {
  it('disables storage for official Chat including search and leaves external routes untouched', () => {
    const modelId = 'gpt-5-search-api'
    const config = createTestProviderConfig({ ...CONFIG, provider: 'openai', model: modelId, baseUrl: 'https://api.openai.com/v1' })
    const wire = (changes: Partial<ProviderConfig>) =>
      createOpenAICompatibleHarnessModelRequest({ ...config, ...changes }, modelRequest({ modelId, tools: [] }))
    expect(wire({ requestMode: 'non_streaming' })).toMatchObject({ stream: false, store: false })
    for (const changes of [
      { provider: 'custom' }, { baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'plugin' },
      { oauthCredentials: { provider: 'xai' as const, access: 'test', refresh: 'test', expires: 1, credentialId: 'test' } },
    ]) expect(wire(changes)).not.toHaveProperty('store')
  })

  it.each(['gpt-5.4', 'gpt-5.4-mini-2026-03-17', 'gpt-5.4-nano'])(
    'allows the default non-reasoning effort for %s with a per-model Chat override',
    modelId => {
      const config = createTestProviderConfig({
        ...CONFIG, model: modelId, openaiProtocol: 'responses', modelProtocols: { [modelId]: 'chat_completions' },
      })
      expect(resolveEffectiveChannelProtocolPreference(config)).toBe('chat_completions')
      const request = modelRequest({ modelId, tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} } }] })
      const wire = createOpenAICompatibleHarnessModelRequest(config, request)
      expect(wire.tools).toMatchObject([{ type: 'function' }])
      expect(wire).not.toHaveProperty('reasoning_effort')
      expect(() => createOpenAICompatibleHarnessModelRequest(config, {
        ...request, reasoning: { enabled: true, effort: 'medium' },
      })).toThrow('Turn reasoning off or select Responses')
    },
  )

  it.each([
    ['gpt-5.4-pro', false], ['gpt-5.5-pro', false], ['gpt-5.5', true], ['gpt-5.5-2026-04-23', true],
    ['gpt-5.6', true], ['gpt-5.6-sol', true], ['gpt-5.6-terra', true], ['gpt-5.6-luna', true],
    ['gpt-6-astra', false], ['gpt-6.1-sol', false], ['gpt-6.1-terra', false],
    ['gpt-6.3-astra', false], ['gpt-6.2-astra', false], ['gpt-6.2-sol', false], ['gpt-6-sol', true], ['gpt-6-luna', true],
  ] as const)('honors the official Chat function-tool contract for %s, independent of JSON Schema output', async (modelId, allowsNone) => {
    const config = createTestProviderConfig({ ...CONFIG, model: modelId, baseUrl: 'https://eu.api.openai.com/v1' })
    const create = completionCreateMock(() => completionStream(chunk({ content: 'ok' }, 'stop')))
    const { model } = createModelWithClient(create, config)
    const tools = [{ name: 'inspect', inputSchema: { type: 'object' as const, properties: {} } }]
    const base = modelRequest({ modelId, tools })
    expect(model.capabilities?.toolCalls).toBe(allowsNone)
    for (const reasoning of [undefined, { enabled: true, effort: 'medium' } as const]) {
      const events = await collectModelEvents(model.stream({ ...base, reasoning }))
      expect(events).toContainEqual(expect.objectContaining({
        type: 'error',
        code: 'openai_compatible_harness_request_invalid',
        message: expect.stringContaining('Responses'),
      }))
    }
    expect(create).not.toHaveBeenCalled()
    const disabled = { ...base, reasoning: { enabled: false, effort: 'none' } as const }
    if (allowsNone) {
      expect(createOpenAICompatibleHarnessModelRequest(config, disabled)).toMatchObject({ reasoning_effort: 'none', tools: [{ type: 'function' }] })
    } else {
      expect(() => createOpenAICompatibleHarnessModelRequest(config, disabled)).toThrow('requires the Responses API')
    }
    expect(createOpenAICompatibleHarnessModelRequest(config, modelRequest({ modelId }))).not.toHaveProperty('tools')
    const structured = createOpenAICompatibleHarnessModelRequest(config, modelRequest({ modelId, finalOutput: FINAL_OUTPUT_CONTRACT }))
    expect(structured).toMatchObject({ response_format: { type: 'json_schema' } })
    expect(structured).not.toHaveProperty('tools')
    expect(createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...config, baseUrl: 'https://gateway.example/v1' }),
      base,
    )).toHaveProperty('tools')
  })

  it.each([
    ['gpt-5.5', 'max', 'xhigh'], ['gpt-5.5-2026-04-23', 'none', 'none'],
    ['gpt-5.6', 'none', 'none'], ['gpt-5.6', 'medium', 'medium'], ['gpt-5.6', undefined, undefined],
    ['gpt-5.6-sol', 'none', 'none'], ['gpt-5.6-luna', 'max', 'max'],
    ['gpt-6.1-sol', 'minimal', 'low'], ['gpt-6.2-astra', 'minimal', 'low'],
  ] as const)('projects official Chat sampling for %s at %s', (modelId, effort, expected) => {
    const request = modelRequest({ modelId, reasoning: effort === undefined ? undefined : { enabled: effort !== 'none', effort } })
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({
      ...CONFIG,
      provider: 'openai',
      model: modelId,
      baseUrl: 'https://api.openai.com/v1',
      temperature: 0.3,
      topP: 0.9,
    }), request)
    expect(wire.model).toBe(modelId)
    expect(wire.reasoning_effort).toBe(expected)
    expect(wire.temperature).toBe(expected === 'none' ? 0.3 : undefined)
    expect(wire.top_p).toBe(expected === 'none' ? 0.9 : undefined)
  })

  it('keeps Chat tools, reasoning and sampling together for a relay using the GPT-5.6 alias', () => {
    const modelId = 'gpt-5.6'
    const request = modelRequest({
      modelId, reasoning: { enabled: true, effort: 'medium' },
      tools: [{ name: 'inspect', inputSchema: { type: 'object', properties: {} } }],
    })
    expect(createOpenAICompatibleHarnessModelRequest({
      ...CONFIG, model: modelId, baseUrl: 'https://relay.example/v1', temperature: 0.3, topP: 0.9,
    }, request)).toMatchObject({
      model: modelId, tools: [{ type: 'function' }], reasoning_effort: 'medium', temperature: 0.3, top_p: 0.9,
    })
  })

  it.each([
    [undefined, undefined],
    [{ enabled: true, effort: 'high' }, 'enabled'],
    [{ enabled: false, effort: 'high' }, 'disabled'],
    [{ enabled: true, effort: 'none' }, 'disabled'],
  ] as const)('sends MiMo Chat penalties only with thinking off (%j)', (reasoning, mode) => {
    const modelId = 'mimo-v2.6-pro'
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({
      provider: 'xiaomi_mimo', model: modelId, frequencyPenalty: -0.2, presencePenalty: 0.3,
    }), modelRequest({ modelId, reasoning }))
    expect(wire.thinking).toEqual(mode ? { type: mode } : undefined)
    expect(wire.frequency_penalty).toBe(mode === 'disabled' ? -0.2 : undefined)
    expect(wire.presence_penalty).toBe(mode === 'disabled' ? 0.3 : undefined)
  })

  it('checks only the effective MiMo Chat parameters before sending', async () => {
    const modelId = 'mimo-v2.6-pro'
    const config = createTestProviderConfig({
      provider: 'xiaomi_mimo', model: modelId, temperature: 1.8, topP: 0, maxTokens: 131_073,
    })
    const request = modelRequest({ modelId, maxOutputTokens: 131_072 })
    const implicit = createOpenAICompatibleHarnessModelRequest(config, request)
    expect(implicit).toHaveProperty('max_completion_tokens', 131_072)
    expect(implicit).not.toHaveProperty('temperature')
    expect(implicit).not.toHaveProperty('top_p')
    expect(() => createOpenAICompatibleHarnessModelRequest(config, modelRequest({ modelId })))
      .toThrow(/max_completion_tokens.*131073.*131072/u)

    const off = modelRequest({ ...request, reasoning: { enabled: false, effort: 'none' } })
    const create = completionCreateMock(() => completionStream())
    const events = await collectModelEvents(createModelWithClient(create, config).model.stream(off))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error', retryable: false, message: expect.stringMatching(/temperature.*1\.8.*1\.5.*top_p.*0\.01/u),
    }))
    expect(create).not.toHaveBeenCalled()
    expect(createOpenAICompatibleHarnessModelRequest({ ...config, temperature: 1.5, topP: 0.01 }, off))
      .toMatchObject({ temperature: 1.5, top_p: 0.01, max_completion_tokens: 131_072 })
    for (const extra of [{ baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'plugin' }, { provider: 'custom' }]) {
      expect(createOpenAICompatibleHarnessModelRequest({ ...config, ...extra }, off)).toMatchObject({ temperature: 1.8, top_p: 0 })
    }
  })

  it.each(['gpt-5.4', 'gpt-5.5', 'gpt-5.6-sol', 'gpt-6-sol', 'gpt-daybreak'])('unifies %s Chat image details across user, context and tool images', modelId => {
    const original = { ...toolResultImage(), detail: 'original' as const }
    const low = { ...toolResultImage(), detail: 'low' as const }
    const high = { ...toolResultImage(), detail: 'high' as const }
    const projected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      modelId,
      context: [{ id: 'reference', content: [high] }],
      messages: [
        { role: 'user', content: [original, { ...original, detail: 'auto' }] },
        { role: 'assistant', content: [], toolCalls: [createTestToolCall('inspection', 'inspect', {})] },
        { role: 'tool', content: [high, low], toolResult: { callId: 'inspection', toolName: 'inspect', status: 'completed', isError: false } },
      ],
    }), createTestProviderConfig({ ...CONFIG, model: modelId }))
    const parts = projected.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
    expect(parts.filter((part) => part.type === 'image_url').map((part) => part.image_url.detail))
      .toEqual(['original', 'original', 'original', 'original', 'low'])
  })

  it('keeps the desktop tool detail when an ordinary upload in the same request uses original', () => {
    const high = { ...toolResultImage(), detail: 'high' as const }
    const modelId = 'gpt-5.5'
    const projected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      modelId,
      messages: [
        { role: 'user', content: [high] },
        { role: 'assistant', content: [], toolCalls: [createTestToolCall('screen', 'observe', {})] },
        { role: 'tool', content: [high], toolResult: { callId: 'screen', toolName: 'observe', status: 'completed', isError: false } },
      ],
    }), createTestProviderConfig({ ...CONFIG, model: modelId }))
    const parts = projected.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    expect(parts.filter(part => part.type === 'image_url').map(part => part.image_url.detail)).toEqual(['original', 'high'])
  })

  it('keeps Chat image detail unchanged on unknown gateways and custom adapters', () => {
    const modelId = 'gpt-5.5'
    const request = modelRequest({ modelId, messages: [{ role: 'user', content: [{ ...toolResultImage(), detail: 'high' }] }] })
    for (const overrides of [{ baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'custom' }]) {
      const wire = createOpenAICompatibleHarnessModelRequest({ ...CONFIG, ...overrides, model: modelId }, request)
      expect(wire.messages).toMatchObject([{ role: 'user', content: [{ type: 'image_url', image_url: { detail: 'high' } }] }])
    }
  })

  it.each([
    ['deepseek', 'deepseek-flash', 'https://api.deepseek.com', true],
    ['qwen', 'qwen4-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', true],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'https://ark.cn-beijing.volces.com/api/v3', true],
    ['deepseek', 'deepseek-flash', 'https://relay.example/v1', false],
    ['deepseek', 'deepseek-chat', 'https://api.deepseek.com', false],
    ['custom', 'qwen4-max', 'https://relay.example/v1', false],
  ] as const)('projects explicit low for supported %s tool images on %s at %s', (provider, model, baseUrl, supported) => {
    const call = createTestToolCall('crop', 'inspect', {})
    const image = toolResultImage()
    const projected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      modelId: model,
      messages: [
        { role: 'user', content: [text('Inspect')] },
        { role: 'assistant', content: [], toolCalls: [call] },
        { ...createTestToolResultMessage(call, 'Done'), content: [image, { ...image, detail: 'low' }] },
      ],
    }), createTestProviderConfig({ provider, model, baseUrl }))
    const parts = projected.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    expect(parts.filter(part => part.type === 'image_url').map(part => part.image_url.detail))
      .toEqual([undefined, supported ? 'low' : undefined])
  })

  it.each([
    ['https://tokenhub.tencentmaas.com/v1', 'original'],
    ['https://relay.example/v1', 'high'],
  ])('keeps explicit original for native Hy4 Chat only on the official endpoint (%s)', (baseUrl, detail) => {
    const projected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      modelId: 'hy4',
      messages: [{ role: 'user', content: [{ ...toolResultImage(), detail: 'original' }] }],
    }), createTestProviderConfig({ provider: 'tencent_hunyuan', model: 'hy4', baseUrl }))
    expect(projected.messages).toMatchObject([{ role: 'user', content: [{ type: 'image_url', image_url: { detail } }] }])
  })

  it('requires a model selection for OpenAI and preserves the gateway fallback', () => {
    const request = modelRequest({ modelId: undefined })
    expect(() => createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model: undefined, maxTokens: undefined }),
      request,
    )).toThrow('Choose a model')
    expect(createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model: undefined, maxTokens: undefined, baseUrl: 'https://relay.example/v1' }),
      request,
    )).toMatchObject({ model: 'gpt-6.2-sol' })
  })

  it('accepts complete image labels, long presigned https image URLs, and rejects URL credentials', () => {
    const longLabelProjected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{ role: 'user', content: [{ ...toolResultImage(), name: '图片😀'.repeat(90) + '.png' }] }],
    }), CONFIG)
    expect(longLabelProjected.messages[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${TOOL_RESULT_PNG_DATA}` } }],
    })

    const longPresignedUrl = `https://storage.example.com/bucket/asset.png?X-Amz-Signature=${'a'.repeat(12_000)}`
    const urlProjected = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{
        role: 'user',
        content: [{ ...urlImage(longPresignedUrl), name: '', width: 800, height: undefined }],
      }],
    }), CONFIG)
    expect(urlProjected.messages[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: longPresignedUrl } }],
    })
    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{ role: 'user', content: [urlImage('https://user:secret@example.com/asset.png')] }],
    }), CONFIG)).toThrow(/image URL must be credential-free HTTPS/)
  })

  it('observes the exact final SDK request with the full-request UTF-8 fallback', async () => {
    const create = completionCreateMock(() => completionStream(chunk({}, 'stop')))
    const request = modelRequest()
    const observe = vi.fn()
    const stopObserving = observeProviderRequestManifests(request.cacheHint, observe)

    await collectModelEvents(createModelWithClient(create).model.stream(request))
    stopObserving()

    expect(create).toHaveBeenCalledOnce()
    expect(observe).toHaveBeenCalledOnce()
    const finalRequest = create.mock.calls[0]?.[0]
    const manifest = observe.mock.calls[0]?.[0]
    expect(manifest).toMatchObject({
      protocol: 'openai-compatible',
      operation: 'chat.completions.create',
      promptTokenEstimate: {
        source: 'utf8_approximation',
        provenance: 'utf8_bytes_per_token_v1_images',
      },
    })
    expect(manifest.promptTokenEstimate.promptTokens).toBe(
      approximateFullProviderRequestTokens(finalRequest).promptTokens,
    )
    expect(finalRequest).toHaveProperty('prompt_cache_key')
  })

  it('publishes a local estimate without a tokenizer request before sampling', async () => {
    vi.mocked(net.fetch).mockClear()
    const create = completionCreateMock(() => completionStream(chunk({}, 'stop')))
    const request = modelRequest({ modelId: 'gemini-3.8-flash' })
    const observe = vi.fn()
    const stopObserving = observeProviderRequestManifests(request.cacheHint, observe)

    await collectModelEvents(createModelWithClient(create, createTestProviderConfig({
      ...CONFIG,
      provider: 'google',
      model: 'gemini-3.8-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    })).model.stream(request))
    stopObserving()

    expect(net.fetch).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledOnce()
    expect(observe.mock.calls[0]?.[0].promptTokenEstimate).toMatchObject({
      source: 'gemini_local_estimate',
      coverage: 'full_provider_visible_request',
    })
  })

  it('projects systems, text, exact adjacent tool transactions, context, and schemas', () => {
    const callA = Object.freeze({
      id: 'call-a',
      name: 'read',
      arguments: Object.freeze({ path: 'a.txt' }),
      argumentsJson: '{ "path": "a.txt" }',
    })
    const callB = createTestToolCall('call-b', 'read', { path: 'b.txt' })
    const request = modelRequest({
      systemPrompt: 'Host system',
      messages: [
        { role: 'system', content: [text('Session system')] },
        { role: 'user', content: [text('Check both.')] },
        { role: 'assistant', content: [text('Checking.')], toolCalls: [callA, callB] },
        createTestToolResultMessage(callB, 'B'),
        createTestToolResultMessage(callA, 'A'),
        { role: 'user', content: [text('Summarize.')] },
      ],
      context: [{ id: 'location', label: 'Current position', content: [text('Entrance A')] }],
      tools: [{
        name: 'read',
        description: 'Read one file.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }],
    })

    const projection = projectHarnessModelRequestToOpenAICompatible(request, CONFIG)

    expect(projection.messages).toEqual([
      { role: 'system', content: 'Host system\n\nSession system' },
      { role: 'user', content: 'Check both.' },
      {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [
          { id: 'call-a', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } },
          { id: 'call-b', type: 'function', function: { name: 'read', arguments: '{"path":"b.txt"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-a', content: 'A' },
      { role: 'tool', tool_call_id: 'call-b', content: 'B' },
      { role: 'user', content: 'Summarize.' },
      {
        role: 'user',
        content: '[Harness external context "Current position"]\nEntrance A\n[End Harness external context]\n',
      },
    ])
    expect(projection.tools).toEqual([{
      type: 'function',
      function: {
        name: 'read',
        description: 'Read one file.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
    }])
  })

  it('appends a compaction instruction after external context without rewriting the wire prefix', () => {
    const prefix = {
      systemPrompt: 'Stable system',
      messages: [
        { role: 'user' as const, content: [text('Keep this.')] },
        { role: 'assistant' as const, content: [text('Kept.')] },
      ],
      context: [{ id: 'workspace', content: [text('branch=main')] }],
      tools: [{
        name: 'lookup',
        inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
      }],
    } satisfies Partial<HarnessModelRequest>
    const normal = projectHarnessModelRequestToOpenAICompatible(modelRequest(prefix), CONFIG)
    const compact = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      ...prefix,
      trailingUserInstruction: 'Create the continuation summary.',
    }), CONFIG)

    expect(compact.messages.slice(0, normal.messages.length)).toEqual(normal.messages)
    expect(compact.messages.at(-1)).toEqual({
      role: 'user',
      content: 'Create the continuation summary.',
    })
    expect(compact.tools).toEqual(normal.tools)
  })

  it('keeps paired tool text and lowers ordered tool-result images beside the transaction', () => {
    const callA = createTestToolCall('call-a', 'view_image', { path: 'a.png' })
    const callB = createTestToolCall('call-b', 'view_image', { path: 'b.png' })
    const request = modelRequest({
      messages: [
        { role: 'user', content: [text('Inspect both.')] },
        { role: 'assistant', content: [], toolCalls: [callA, callB] },
        {
          role: 'tool',
          content: [text('B-before'), urlImage('https://example.com/b.png'), text('-after')],
          toolResult: { callId: 'call-b', toolName: 'view_image', status: 'completed', isError: false },
        },
        {
          role: 'tool',
          content: [toolResultImage(), text('A')],
          toolResult: { callId: 'call-a', toolName: 'view_image', status: 'completed', isError: false },
        },
        { role: 'assistant', content: [text('Both images are readable.')] },
        { role: 'user', content: [text('Continue.')] },
      ],
      cacheHint: Object.freeze({ key: 'history-with-tool-images', stablePrefixMessageCount: 5 }),
    })

    const projection = projectHarnessModelRequestToOpenAICompatible(request, CONFIG)

    expect(projection.messages).toEqual([
      { role: 'user', content: 'Inspect both.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call-a', type: 'function', function: { name: 'view_image', arguments: '{"path":"a.png"}' } },
          { id: 'call-b', type: 'function', function: { name: 'view_image', arguments: '{"path":"b.png"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-a', content: 'A' },
      { role: 'tool', tool_call_id: 'call-b', content: 'B-before-after' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Host tool-result images for call "call-a" follow.' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${TOOL_RESULT_PNG_DATA}` } },
          { type: 'text', text: 'Host tool-result images for call "call-b" follow.' },
          { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
        ],
      },
      { role: 'assistant', content: 'Both images are readable.' },
      { role: 'user', content: 'Continue.' },
    ])
  })

  it('lowers ordered user and external-context images through the same provider-safe boundary', () => {
    const request = modelRequest({
      messages: [{ role: 'user', content: [text('User-before'), toolResultImage(), text('-after')] }],
      context: [{
        id: 'map-context',
        label: 'Floor map',
        content: [text('Context-before'), urlImage('https://example.com/floor-map.png'), text('-after')],
      }],
    })

    const projection = projectHarnessModelRequestToOpenAICompatible(request, CONFIG)

    expect(projection.messages).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: 'User-before' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TOOL_RESULT_PNG_DATA}`, detail: 'high' } },
        { type: 'text', text: '-after' },
      ],
    }, {
      role: 'user',
      content: [
        { type: 'text', text: '[Harness external context "Floor map"]\nContext-before' },
        { type: 'image_url', image_url: { url: 'https://example.com/floor-map.png' } },
        { type: 'text', text: '-after\n[End Harness external context]\n' },
      ],
    }])
  })

  it('uses a status-neutral marker for images from a failed non-view tool result', () => {
    const call = createTestToolCall('call-inspect', 'inspect_asset', { id: 'asset-1' })
    const projection = projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [
        { role: 'user', content: [text('Inspect it.')] },
        { role: 'assistant', content: [], toolCalls: [call] },
        {
          role: 'tool',
          content: [text('Inspection failed.'), toolResultImage()],
          toolResult: { callId: call.id, toolName: call.name, status: 'failed', isError: true },
        },
      ],
    }), CONFIG)

    expect(projection.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Host tool-result images for call "call-inspect" follow.' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TOOL_RESULT_PNG_DATA}` } },
      ],
    })
    expect(JSON.stringify(projection.messages.at(-1))).not.toMatch(/completed|view_image/u)
  })

  it('does not reuse the user-upload count limit for historical, context or tool images', () => {
    const admittedUserContent = [
      text('Images'),
      ...Array.from({ length: RUNTIME_PROMPT_IMAGE_MAX_COUNT }, (_value, index) => (
        urlImage(`https://example.com/user-${index}.png`)
      )),
    ]
    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{ role: 'user', content: admittedUserContent }],
      context: [{ content: [urlImage('https://example.com/context-overflow.png')] }],
    }), CONFIG)).not.toThrow()

    const call = createTestToolCall('call-overflow', 'inspect_asset', {})
    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [
        { role: 'user', content: admittedUserContent },
        { role: 'assistant', content: [], toolCalls: [call] },
        {
          role: 'tool',
          content: [urlImage('https://example.com/tool-overflow.png')],
          toolResult: { callId: call.id, toolName: call.name, status: 'failed', isError: true },
        },
      ],
    }), CONFIG)).not.toThrow()
  })

  it('projects DeepSeek thinking and sampling together without injecting them into history', () => {
    const modelId = 'deepseek-flash'
    const deepseekConfig = createTestProviderConfig({
      ...CONFIG,
      provider: 'deepseek',
      model: modelId,
      baseUrl: 'https://api.deepseek.com',
      topP: 0.97,
      frequencyPenalty: 0.3,
      presencePenalty: 0.2,
    })
    const project = (reasoning?: HarnessModelRequest['reasoning']) =>
      createOpenAICompatibleHarnessModelRequest(deepseekConfig, modelRequest({ modelId, reasoning }))
    for (const [effort, expected] of [
      ['minimal', 'low'], ['low', 'low'], ['medium', 'high'], ['high', 'high'], ['xhigh', 'high'], ['max', 'max'],
    ] as const) {
      const wire = project({ enabled: true, effort })
      expect(wire).toMatchObject({ model: modelId, thinking: { type: 'enabled' }, reasoning_effort: expected, top_p: 0.97 })
      expect(wire).not.toHaveProperty('temperature')
      expect(wire).not.toHaveProperty('frequency_penalty')
      expect(wire).not.toHaveProperty('presence_penalty')
    }
    const implicit = project()
    expect(implicit).not.toHaveProperty('thinking')
    expect(implicit).not.toHaveProperty('reasoning_effort')
    expect(implicit).not.toHaveProperty('temperature')
    expect(implicit).toHaveProperty('top_p', 0.97)
    for (const enabled of [false, true]) {
      const disabled = project({ enabled, effort: 'none' })
      expect(disabled).toMatchObject({ thinking: { type: 'disabled' }, temperature: 0.2 })
      expect(disabled).not.toHaveProperty('reasoning_effort')
    }
    const enabled = createOpenAICompatibleHarnessModelRequest(deepseekConfig, modelRequest({
      modelId,
      messages: [{ role: 'user', content: [text('Think.')] }],
      reasoning: { enabled: true, effort: 'max', budgetTokens: 32_000, summary: 'auto' },
    }))

    expect(enabled).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'max',
      stream: true,
      stream_options: { include_usage: true },
    })
    expect(JSON.stringify(enabled.messages)).not.toContain('budgetTokens')
    expect(JSON.stringify(enabled.messages)).not.toContain('reasoning_effort')
    expect(enabled).not.toHaveProperty('reasoning')
  })

  it('projects native JSON Schema while keeping the GPT-6+ token-field, reasoning, and model binding rules', () => {
    const openAICompatible = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-6-astra' }),
      modelRequest({ modelId: 'gpt-6-astra', finalOutput: FINAL_OUTPUT_CONTRACT }),
    )
    expect(openAICompatible).toMatchObject({
      model: 'gpt-6-astra',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'route_decision', strict: true, schema: FINAL_OUTPUT_CONTRACT.jsonSchema },
      },
    })
    expect(openAICompatible).not.toHaveProperty('tools')
    expect(openAICompatible).not.toHaveProperty('tool_choice')
    expect(openAICompatible).not.toHaveProperty('temperature')
    expect(openAICompatible).toHaveProperty('max_completion_tokens', 2_048)
    expect(openAICompatible).not.toHaveProperty('max_tokens')

    const gpt62SolOff = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-6.2-sol' }),
      modelRequest({ modelId: 'gpt-6.2-sol', finalOutput: FINAL_OUTPUT_CONTRACT, reasoning: { enabled: false, effort: 'none' } }),
    )
    expect(gpt62SolOff).not.toHaveProperty('temperature')
    expect(gpt62SolOff).toHaveProperty('reasoning_effort', 'low')

    const gpt6SolOff = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-6-sol' }),
      modelRequest({ modelId: 'gpt-6-sol', reasoning: { enabled: false, effort: 'none' } }),
    )
    expect(gpt6SolOff).toHaveProperty('temperature', 0.2)
    expect(gpt6SolOff).toHaveProperty('reasoning_effort', 'none')
    expect(gpt6SolOff).toHaveProperty('max_completion_tokens', 2_048)
    expect(gpt6SolOff).not.toHaveProperty('max_tokens')

    for (const modernModel of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-astra', 'new-openai-model']) {
      const modernWire = createOpenAICompatibleHarnessModelRequest(
        createTestProviderConfig({ ...CONFIG, model: modernModel }),
        modelRequest({ modelId: modernModel }),
      )
      expect(modernWire).toHaveProperty('max_completion_tokens', 2_048)
      expect(modernWire).not.toHaveProperty('max_tokens')
    }

    const customCompatible = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://proxy.example/v1', model: 'custom-model' }),
      modelRequest({ modelId: 'custom-model' }),
    )
    expect(customCompatible).toHaveProperty('max_tokens', 2_048)
    expect(customCompatible).not.toHaveProperty('max_completion_tokens')
    expect(customCompatible).toHaveProperty('temperature', 0.2)

    expect(() => createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, provider: 'deepseek', model: 'deepseek-v4-flash', finalOutputJsonSchemaCapabilityOverride: false }),
      modelRequest({ modelId: 'deepseek-v4-flash', finalOutput: FINAL_OUTPUT_CONTRACT }),
    )).toThrow(/disabled/u)

    expect(() => createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      modelId: 'gpt-5-mini',
      finalOutput: FINAL_OUTPUT_CONTRACT,
    }))).toThrow(/model binding/u)
  })

  it('uses the explicit capability override and encoding route instead of a model-name whitelist', () => {
    const create = completionCreateMock(() => completionStream(chunk({}, 'stop')))
    for (const model of ['gpt-4o', 'gpt-4o-2024-08-06', 'new-openai-model']) {
      const config = createTestProviderConfig({ ...CONFIG, model })
      expect(createModelWithClient(create, config).model.capabilities?.finalOutputJsonSchema).toBe(true)
      expect(createOpenAICompatibleHarnessModelRequest(config, modelRequest({
        modelId: model,
        finalOutput: FINAL_OUTPUT_CONTRACT,
      }))).toMatchObject({ response_format: { type: 'json_schema' } })
    }
    const disabled = createTestProviderConfig({ ...CONFIG, finalOutputJsonSchemaCapabilityOverride: false })
    expect(createModelWithClient(create, disabled).model.capabilities?.finalOutputJsonSchema).not.toBe(true)
    expect(() => createOpenAICompatibleHarnessModelRequest(disabled, modelRequest({
      finalOutput: FINAL_OUTPUT_CONTRACT,
    }))).toThrow(/disabled/)

    const gateway = createTestProviderConfig({
      ...CONFIG,
      provider: 'custom-compatible',
      model: 'gateway-model',
      baseUrl: 'https://gateway.example/v1',
    })
    expect(createModelWithClient(create, gateway).model.capabilities?.finalOutputJsonSchema).toBeUndefined()
    expect(createOpenAICompatibleHarnessModelRequest(gateway, modelRequest({
      modelId: gateway.model,
      finalOutput: FINAL_OUTPUT_CONTRACT,
    }))).toMatchObject({ response_format: { type: 'json_schema' } })
    expect(createModelWithClient(
      create,
      createTestProviderConfig({ ...gateway, finalOutputJsonSchemaCapabilityOverride: true }),
    ).model.capabilities?.finalOutputJsonSchema).toBe(true)
    expect(create).not.toHaveBeenCalled()
  })

  it('distinguishes Bailian Chat JSON Object from region-specific JSON Schema support', () => {
    const beijing = 'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    const singapore = 'https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
    const flash = createTestProviderConfig({ provider: 'qwen', model: 'deepseek-v4-flash-0731', baseUrl: beijing })
    const supports = (config: typeof flash) => createModelWithClient(vi.fn(), config).model.capabilities?.finalOutputJsonSchema
    const project = (config: typeof flash) => createOpenAICompatibleHarnessModelRequest(
      config, modelRequest({ modelId: config.model, finalOutput: FINAL_OUTPUT_CONTRACT }),
    )
    expect(supports(flash)).toBeUndefined()
    expect(() => project(flash)).toThrow(/JSON-schema/u)
    expect(project({ ...flash, finalOutputJsonSchemaCapabilityOverride: true })).toMatchObject({ response_format: { type: 'json_schema' } })
    expect(project({ ...flash, baseUrl: 'https://relay.example/v1' })).toHaveProperty('response_format')
    expect(supports({ ...flash, protocolAdapterId: 'example' })).toBe(true)
    expect(supports({ ...flash, model: 'qwen4-max', baseUrl: singapore })).toBe(true)
    expect(supports({ ...flash, model: 'deepseek-v4-pro' })).toBe(true)
    for (const model of ['deepseek-v4.1-other', 'deepseek-v4-flash-9999', 'deepseek-v4.1-flash-9999']) {
      expect(supports({ ...flash, model })).toBeUndefined()
    }
    for (const model of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214']) {
      const config = { ...flash, model }
      expect(supports(config)).toBe(true)
      expect(supports({ ...config, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' })).toBe(true)
      expect(supports({ ...config, baseUrl: singapore })).toBeUndefined()
      expect(supports({ ...config, baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' })).toBeUndefined()
      expect(supports({ ...config, baseUrl: 'https://relay.example/v1' })).toBeUndefined()
      expect(supports({ ...config, baseUrl: singapore, finalOutputJsonSchemaCapabilityOverride: true })).toBe(true)
      expect(supports({ ...config, finalOutputJsonSchemaCapabilityOverride: false })).toBeUndefined()
      expect(project(config)).toMatchObject({ response_format: { type: 'json_schema', json_schema: { strict: true } } })
    }
  })

  it('does not promote GLM JSON object support to strict schema support', () => {
    const config = createTestProviderConfig({ provider: 'zhipuai', model: 'glm-5.4', maxTokens: undefined })
    const req = modelRequest({ modelId: config.model, finalOutput: FINAL_OUTPUT_CONTRACT })
    expect(createModelWithClient(vi.fn(), config).model.capabilities?.finalOutputJsonSchema).toBeUndefined()
    expect(() => createOpenAICompatibleHarnessModelRequest(config, req)).toThrow(/JSON-schema/u)
    for (const extra of [{ baseUrl: 'https://relay.example/v1' }, { finalOutputJsonSchemaCapabilityOverride: true }]) {
      expect(createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ ...config, ...extra }), req))
        .toHaveProperty('response_format.type', 'json_schema')
    }
  })

  it.each([
    ['openai', 'gpt-5'], ['deepseek', 'deepseek-flash'], ['moonshotai', 'kimi-k3'], ['custom', 'relay-model'],
  ])('omits an unconfigured Chat output ceiling for %s / %s', (provider, model) => {
    const wire = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ provider, model, maxTokens: undefined }),
      modelRequest({ modelId: model }),
    )

    expect(wire).not.toHaveProperty('max_completion_tokens')
    expect(wire).not.toHaveProperty('max_tokens')
  })

  it('lowers optional Core contracts into strict OpenAI wire schemas at every object', () => {
    const request = createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: OPTIONAL_FINAL_OUTPUT_CONTRACT,
    }))

    expect(request.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'optional_route_decision',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            direction: { type: 'string', enum: ['left', 'right'] },
            note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            details: {
              anyOf: [{
                type: 'object',
                properties: {
                  floor: { type: 'integer' },
                  wing: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                },
                required: ['floor', 'wing'],
                additionalProperties: false,
              }, { type: 'null' }],
            },
            tags: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] },
            nullableMarker: { type: 'null' },
          },
          required: ['direction', 'note', 'details', 'tags', 'nullableMarker'],
          additionalProperties: false,
        },
      },
    })
    expect(JSON.stringify(request.response_format)).not.toMatch(
      /minLength|maxLength|minimum|maximum|minItems|maxItems|minProperties|maxProperties/u,
    )
  })

  it('fails closed on unsupported final-output combinators and callable tool coexistence', () => {
    expect(() => createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: {
        name: 'unsupported_combinator',
        jsonSchema: {
          type: 'object',
          properties: { value: { oneOf: [{ const: 'left' }, { const: 'right' }] } },
          required: ['value'],
          additionalProperties: false,
        },
      },
    }))).toThrow(/const and oneOf.*not supported.*final-output projection/u)

    expect(() => createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: FINAL_OUTPUT_CONTRACT,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    }))).toThrow(/cannot be combined with callable tools/u)
  })

  it('projects deeply nested and large-enum schemas without local heuristic rejection', () => {
    expect(() => createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: { name: 'deep_schema', jsonSchema: nestedObjectSchema(11) },
    }))).not.toThrow()

    expect(() => createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest({
      finalOutput: {
        name: 'large_enum_values',
        jsonSchema: {
          type: 'object',
          properties: {
            value: {
              type: 'string',
              enum: Array.from({ length: 1_001 }, (_, index) => `value-${index}`),
            },
          },
          required: ['value'],
          additionalProperties: false,
        },
      },
    }))).not.toThrow()
  })

  it('fails closed on invalid image bytes and malformed or non-adjacent tool transactions', () => {
    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      context: [{
        content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }],
      }],
    }), CONFIG)).toThrow(/base64 image bytes could not be validated safely/u)

    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [
        { role: 'system', content: [text('System')], toolCalls: [] },
        { role: 'user', content: [text('Hello')] },
      ],
    }), CONFIG)).toThrow(/system messages cannot carry tool protocol data/u)

    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{ role: 'user', content: [text('Hello')], toolCalls: [] }],
    }), CONFIG)).toThrow(/user messages cannot carry tool calls/u)

    const emptyCallsTool = createTestToolCall('call-empty-tool-calls', 'read', {})
    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [
        { role: 'assistant', content: [], toolCalls: [emptyCallsTool] },
        { ...createTestToolResultMessage(emptyCallsTool, 'done'), toolCalls: [] },
      ],
    }), CONFIG)).toThrow(/tool result messages cannot carry tool calls/u)

    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{ role: 'assistant', content: [], toolCalls: [createTestToolCall('call-1', 'read', { path: 'a.txt' })] }],
    }), CONFIG)).toThrow(/missing one or more results/u)

    expect(() => projectHarnessModelRequestToOpenAICompatible(modelRequest({
      messages: [{
        role: 'assistant',
        content: [],
        toolCalls: [{ id: 'call-1', name: 'read', arguments: { path: 'a.txt' }, argumentsJson: '{"path":"different.txt"}' }],
      }],
    }), CONFIG)).toThrow(/do not match/u)
  })
})

describe('OpenAI-compatible prompt cache keys, breakpoints, and VCR redaction', () => {
  it('uses one stable hashed prompt cache key only for the official OpenAI endpoint', async () => {
    const officialRequests: Record<string, unknown>[] = []
    const officialCreate = completionCreateMock((request) => {
      officialRequests.push(request)
      return completionStream(chunk({}, 'stop'))
    })
    const officialModel = createModelWithClient(
      officialCreate,
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://api.openai.com/v1' }),
    ).model
    const cacheRequest = modelRequest({
      cacheHint: Object.freeze({ key: 'raw-harness-stable-prefix', stablePrefixMessageCount: 1 }),
    })

    await collectModelEvents(officialModel.stream(cacheRequest))
    await collectModelEvents(officialModel.stream(cacheRequest))

    expect(officialRequests).toHaveLength(2)
    expect(officialRequests[0]).toHaveProperty('store', false)
    expect(officialRequests[0]?.prompt_cache_key).toMatch(/^[a-f0-9]{64}$/u)
    expect(officialRequests[1]?.prompt_cache_key).toBe(officialRequests[0]?.prompt_cache_key)
    expect(officialRequests[0]?.prompt_cache_key).not.toBe(cacheRequest.cacheHint.key)

    // Official OpenAI regional data-residency endpoints also receive a hashed prompt_cache_key.
    const regionalRequests: Record<string, unknown>[] = []
    const regionalCreate = completionCreateMock((request) => {
      regionalRequests.push(request)
      return completionStream(chunk({}, 'stop'))
    })
    await collectModelEvents(createModelWithClient(
      regionalCreate,
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://eu.api.openai.com/v1' }),
    ).model.stream(cacheRequest))
    expect(regionalRequests[0]?.prompt_cache_key).toBe(officialRequests[0]?.prompt_cache_key)
    expect(regionalRequests[0]).toHaveProperty('store', false)

    for (const config of [
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://compatible.example.invalid/v1' }),
      createTestProviderConfig({ ...CONFIG, provider: 'deepseek', baseUrl: 'https://api.openai.com/v1' }),
      createTestProviderConfig({ ...CONFIG, baseUrl: 'http://api.openai.com/v1' }),
    ] satisfies ProviderConfig[]) {
      const requests: Record<string, unknown>[] = []
      const create = completionCreateMock((request) => {
        requests.push(request)
        return completionStream(chunk({}, 'stop'))
      })
      await collectModelEvents(createModelWithClient(create, config).model.stream(cacheRequest))
      expect(requests).toHaveLength(1)
      expect(requests[0]).not.toHaveProperty('prompt_cache_key')
      expect(requests[0]).not.toHaveProperty('store')
    }
  })

  it('redacts image bytes only in the VCR request while preserving the live request and input', async () => {
    vi.stubEnv('HBS_VCR_MODE', 'record')
    let liveRequest: Record<string, unknown> | undefined
    const create = completionCreateMock((request) => {
      liveRequest = request
      return completionStream(chunk({}, 'stop'))
    })
    const request = modelRequest({
      messages: [{ role: 'user', content: [text('Inspect this image.'), toolResultImage()] }],
    })
    const inputSnapshot = JSON.stringify(request)
    const originalDataUrl = `data:image/png;base64,${TOOL_RESULT_PNG_DATA}`

    await collectModelEvents(createModelWithClient(create).model.stream(request))

    expect(providerVcrHarness.runProviderVcr).toHaveBeenCalledOnce()
    const vcrOptions = providerVcrHarness.runProviderVcr.mock.calls[0]?.[0] as { request?: unknown }
    const serializedVcrRequest = JSON.stringify(vcrOptions.request)
    const serializedLiveRequest = JSON.stringify(liveRequest)
    expect(serializedVcrRequest).not.toContain(originalDataUrl)
    expect(serializedVcrRequest).toMatch(/data:image\/png;base64,\[redacted:sha256:[a-f0-9]{64}\]/u)
    expect(serializedLiveRequest).toContain(originalDataUrl)
    expect(JSON.stringify(request)).toBe(inputSnapshot)
  })

  it('projects GPT-5.6+ official OpenAI Chat Completions breakpoints while avoiding 12h spans over dynamic system suffixes', () => {
    const prefix = 'Stable persona instructions.'
    const sharedContext: HarnessModelRequest['context'] = [
      {
        id: 'workspace-agents-instructions',
        metadata: { source: 'workspace-agents-instructions', placement: 'session_prefix' },
        content: [text('Shared repository guide.')],
      },
      {
        id: 'agent-identity:sub-1',
        metadata: { placement: 'session_prefix', cacheScope: 'instance' },
        content: [text('{"taskId":"sub-1"}')],
      },
    ]
    const requestWithDynamicSuffix = modelRequest({
      modelId: 'gpt-5.6',
      systemPrompt: `${prefix}\n\nWorkspace permissions.`,
      systemPromptCachePrefixLength: prefix.length,
      context: sharedContext,
    })
    const wireDynamic12h = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-5.6', openaiPromptCacheTtl: '12h_prefix' }),
      requestWithDynamicSuffix,
    )
    expect(createOpenAICompatibleHarnessModelRequest({ ...CONFIG, openaiPromptCacheTtl: '12h' }, requestWithDynamicSuffix))
      .toStrictEqual(wireDynamic12h)
    expect(createOpenAICompatibleHarnessModelRequest({
      ...CONFIG, openaiPromptCacheTtl: 'off', openaiChatPromptCacheTtl: '12h_prefix',
    }, requestWithDynamicSuffix)).toStrictEqual(wireDynamic12h)
    expect(wireDynamic12h).not.toHaveProperty('prompt_cache_options')
    const dynamicMessages = wireDynamic12h.messages as unknown[]
    expect(dynamicMessages[0]).toEqual({
      role: 'developer',
      content: [
        { type: 'text', text: prefix, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } },
        { type: 'text', text: '\n\nWorkspace permissions.' },
      ],
    })
    expect(JSON.stringify(dynamicMessages[1])).not.toContain('prompt_cache_breakpoint')
    expect(JSON.stringify(dynamicMessages[2])).not.toContain('prompt_cache_breakpoint')

    // Without a dynamic system suffix, 12h_prefix still marks sharedSessionPrefix with a 12h breakpoint.
    const requestStaticSystem = modelRequest({
      modelId: 'gpt-6-rosalind',
      systemPrompt: prefix,
      systemPromptCachePrefixLength: prefix.length,
      context: sharedContext,
    })
    const wireStatic12h = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-6-rosalind', openaiPromptCacheTtl: '12h_prefix' }),
      requestStaticSystem,
    )
    const staticMessages = wireStatic12h.messages as unknown[]
    expect(staticMessages[0]).toEqual({
      role: 'developer',
      content: [{ type: 'text', text: prefix, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } }],
    })
    expect(staticMessages[1]).toEqual({
      role: 'user',
      content: [{
        type: 'text',
        text: '[Harness external context "workspace-agents-instructions"]\nShared repository guide.\n[End Harness external context]\n',
        prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' },
      }],
    })
    expect(JSON.stringify(staticMessages[2])).not.toContain('prompt_cache_breakpoint')

    // Default 30m retains the 30m sharedSessionPrefix breakpoint even when a dynamic system suffix is present.
    const wireDynamic30m = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-5.6', openaiPromptCacheTtl: '30m' }),
      requestWithDynamicSuffix,
    )
    expect(createOpenAICompatibleHarnessModelRequest({
      ...CONFIG, openaiPromptCacheTtl: '12h', openaiChatPromptCacheTtl: '30m',
    }, requestWithDynamicSuffix)).toStrictEqual(wireDynamic30m)
    expect(createOpenAICompatibleHarnessModelRequest({
      ...CONFIG,
      model: 'gpt-5.6',
      openaiPromptCacheTtl: 'off',
    }, requestWithDynamicSuffix)).toStrictEqual(wireDynamic30m)
    expect((wireDynamic30m.messages as unknown[])[1]).toEqual({
      role: 'user',
      content: [{
        type: 'text',
        text: '[Harness external context "workspace-agents-instructions"]\nShared repository guide.\n[End Harness external context]\n',
        prompt_cache_breakpoint: { mode: 'explicit' },
      }],
    })

    // Legacy GPT-5.5 Rosalind models stay on plain system messages without explicit breakpoints.
    const legacyWire = createOpenAICompatibleHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, model: 'gpt-rosalind-research', openaiPromptCacheTtl: '12h_prefix' }),
      modelRequest({ ...requestStaticSystem, modelId: 'gpt-rosalind-research' }),
    )
    expect(JSON.stringify(legacyWire.messages)).not.toContain('prompt_cache_breakpoint')
    expect((legacyWire.messages as Array<{ role?: string }>)[0]?.role).toBe('system')
  })

  it.each<ProviderConfig>([
    { provider: 'openai', baseUrl: 'https://relay.example/v1' },
    { provider: 'openai', protocolAdapterId: 'adapter' },
    { provider: 'openai', authToken: 'token' },
    { provider: 'openai', keyless: true },
    { provider: 'openai', oauthCredentials: {
      provider: 'openai-codex', credentialId: 'id', access: 'token', refresh: 'refresh', expires: 1,
    } },
    { provider: 'openai-codex' },
    { provider: 'custom', baseUrl: 'https://api.openai.com/v1' },
  ])('ignores direct OpenAI Chat cache preferences on other routes ($provider $baseUrl)', config => {
    for (const modelId of ['gpt-5.6', 'gpt-4.1']) {
      const request = modelRequest({ modelId, systemPrompt: 'Stable rules.' })
      expect(createOpenAICompatibleHarnessModelRequest({
        ...config, openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '24h',
      }, request)).toStrictEqual(createOpenAICompatibleHarnessModelRequest(config, request))
    }
  })

  it('keeps Chat caching off without a prefix and omits retention on models without a choice', () => {
    const config = { ...CONFIG, openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: '24h' } as const
    const disabled = createOpenAICompatibleHarnessModelRequest(config, modelRequest({ modelId: 'gpt-5.6' }))
    expect(disabled.prompt_cache_options).toEqual({ mode: 'explicit' })
    expect(disabled).not.toHaveProperty('prompt_cache_retention')
    for (const modelId of ['gpt-5.5', 'gpt-4.1-mini', 'unknown']) {
      const request = modelRequest({ modelId })
      expect(createOpenAICompatibleHarnessModelRequest(config, request))
        .toStrictEqual(createOpenAICompatibleHarnessModelRequest(CONFIG, request))
    }
    expect(createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest())).not.toHaveProperty('prompt_cache_retention')
    expect(createOpenAICompatibleHarnessModelRequest({ ...CONFIG, openaiPromptCacheRetention: 'default' }, modelRequest()))
      .toStrictEqual(createOpenAICompatibleHarnessModelRequest(CONFIG, modelRequest()))
  })
})
