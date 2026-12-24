// SPDX-License-Identifier: MPL-2.0
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { afterEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => vi.fn<typeof fetch>())
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: transport } }).electronMock)

import {
  admitHarnessCoreModelDispatch,
  createHarnessCoreModelDispatchLease,
} from '../../ai/provider-manager-harness-core-model'
import type { DirectModelChatParams } from '../../ai/types'
import { collectModelEvents, createTestHarnessModelRequest, createTestProviderConfig, textPart } from '../test-support'
import type {
  AnthropicHarnessMessageStream,
  AnthropicHarnessModelTransport,
} from './anthropic-harness-model'
import { AnthropicMessagesProvider } from './anthropic-messages'

describe('Anthropic raw Harness model Provider integration', () => {
  type MutableProviderInternals = {
    client: { messages: AnthropicHarnessModelTransport } | null
    createClient: () => { messages: AnthropicHarnessModelTransport } | null
    abortControllersBySession: Map<string, Set<AbortController>>
  }

  function modelRequest(
    overrides: Partial<HarnessModelRequest> = {},
  ): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'session-a',
      turnId: 'turn-a',
      modelId: 'claude-sonnet-4-6',
      messages: [{
        role: 'user',
        content: [textPart('Sample once.')],
      }],
      cacheHint: { key: 'cache-a', stablePrefixMessageCount: 0 },
      ...overrides,
    })
  }

  function directRoute(
    overrides: Partial<DirectModelExecutionRoute> = {},
  ): DirectModelExecutionRoute {
    return {
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      authOwner: 'host',
      ...overrides,
    }
  }

  function directParams(
    overrides: Partial<DirectModelChatParams> = {},
  ): DirectModelChatParams {
    return {
      messages: [{ role: 'user', content: 'Sample once.' }],
      sessionId: 'session-a',
      model: 'claude-sonnet-4-6',
      hostExecutionRoute: directRoute(),
      allowedTools: [],
      capabilityEntries: [],
      mcpServerAssets: [],
      requiresStructuredTools: false,
      ...overrides,
    }
  }

  function finalMessage(input: Readonly<{
    id?: string
    model?: string
    text?: string
  }> = {}) {
    return {
      id: input.id ?? 'msg-test',
      type: 'message',
      role: 'assistant',
      model: input.model ?? 'claude-sonnet-4-6',
      content: [{ type: 'text', text: input.text ?? 'raw answer' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      stop_details: null,
      container: null,
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        cache_read_input_tokens: 1,
        cache_creation_input_tokens: 0,
      },
    } as never
  }

  function completedTransport(
    message = finalMessage(),
    rawEvents: readonly unknown[] = [],
  ): AnthropicHarnessModelTransport & {
    stream: ReturnType<typeof vi.fn<AnthropicHarnessModelTransport['stream']>>
  } {
    const stream = vi.fn<AnthropicHarnessModelTransport['stream']>((_request, _options) => ({
      async *[Symbol.asyncIterator]() {
        for (const event of rawEvents) yield event
      },
      finalMessage: async () => message,
    }))
    return { stream }
  }

  function installTransport(
    provider: AnthropicMessagesProvider,
    mockTransport: AnthropicHarnessModelTransport,
  ): MutableProviderInternals {
    const internals = provider as unknown as MutableProviderInternals
    internals.client = { messages: mockTransport }
    return internals
  }

  afterEach(() => {
    transport.mockReset()
  })

  it.each([
    ['claude-official-fixture', 24_000, true],
    ['claude-sonnet-4-6', 128_000, false],
  ] as const)('uses the official output capacity for non-streaming Messages on %s', async (model, maxTokens, needsDiscovery) => {
    const fetch = transport.mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname === `/v1/models/${model}`) {
        expect(new Headers(init?.headers).get('anthropic-version')).toBe('2026-10-21')
        return Response.json({ id: model, max_tokens: maxTokens })
      }
      expect(url.pathname).toBe('/v1/messages')
      expect(JSON.parse(String(init?.body))).toMatchObject({ model, max_tokens: maxTokens, stream: false })
      return Response.json(finalMessage({ model }))
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'test-key', model, requestMode: 'non_streaming' })
    try {
      await expect(collectModelEvents(provider.harnessModel.stream(modelRequest({ modelId: model })))).resolves.toContainEqual(expect.objectContaining({ type: 'done' }))
      await expect(collectModelEvents(provider.harnessModel.stream(modelRequest({ modelId: model, turnId: 'turn-b' })))).resolves.toContainEqual(expect.objectContaining({ type: 'done' }))
      expect(fetch).toHaveBeenCalledTimes(needsDiscovery ? 3 : 2)
    } finally { provider.destroy() }
  })

  it('still dispatches without inventing a limit when official model discovery fails', async () => {
    const model = 'claude-future-preview'
    const fetch = transport.mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname === `/v1/models/${model}`) {
        return new Response('Not Found', { status: 404 })
      }
      expect(url.pathname).toBe('/v1/messages')
      const body = JSON.parse(String(init?.body))
      expect(body).toMatchObject({ model, stream: false })
      expect(body).not.toHaveProperty('max_tokens')
      return Response.json(finalMessage({ model }))
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'test-key', model, requestMode: 'non_streaming' })
    try {
      await expect(collectModelEvents(provider.harnessModel.stream(modelRequest({ modelId: model }))))
        .resolves.toContainEqual(expect.objectContaining({ type: 'done' }))
      await expect(collectModelEvents(provider.harnessModel.stream(modelRequest({ modelId: model }))))
        .resolves.toContainEqual(expect.objectContaining({ type: 'done' }))
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally { provider.destroy() }
  })

  it.each(['stop', 'destroy'] as const)('cancels model discovery on %s without opening a Messages request', async action => {
    const model = 'claude-capacity-fixture'
    const caller = new AbortController()
    let onDiscovery!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>(resolve => { onDiscovery = resolve })
    const fetch = transport.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(new URL(wire.url).pathname).toBe(`/v1/models/${model}`)
      onDiscovery(wire.signal)
      return new Promise<Response>((_, reject) => {
        wire.signal.addEventListener('abort', () => reject(wire.signal.reason), { once: true })
      })
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'fixture', model })
    const sample = collectModelEvents(provider.harnessModel.stream(modelRequest({ modelId: model, signal: caller.signal })))
    try {
      const discovery = await started
      if (action === 'stop') provider.stop('session-a')
      else provider.destroy()
      expect(discovery.aborted).toBe(true)
      expect(caller.signal.aborted).toBe(false)
      await expect(sample).rejects.toMatchObject({ name: 'HarnessAbortError' })
      expect(fetch).toHaveBeenCalledOnce()
    } finally {
      caller.abort()
      await sample.catch(() => undefined)
      provider.destroy()
    }
  })

  it('pins the raw model lease without entering Provider chat dispatch', async () => {
    const provider = new AnthropicMessagesProvider(createTestProviderConfig({
      provider: 'anthropic',
      apiKey: 'test-key',
    }))
    const mockTransport = completedTransport()
    installTransport(provider, mockTransport)
    expect(provider.harnessModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    expect(provider).not.toHaveProperty('sendMessage')
    const params = directParams()
    const admission = admitHarnessCoreModelDispatch({
      params,
      providers: new Map([['session-a', provider]]),
      executionRoutes: new Map([['session-a', params.hostExecutionRoute]]),
    })
    expect(admission.ok).toBe(true)
    const lease = createHarnessCoreModelDispatchLease({
      admission,
      retainProvider: vi.fn(),
      releaseProvider: vi.fn(),
    })

    await expect(collectModelEvents(lease.model!.stream(modelRequest()))).resolves.toEqual([
      {
        type: 'usage',
        final: true,
        usage: {
          inputTokens: 4,
          outputTokens: 2,
          cachedInputTokens: 1,
          cacheWriteInputTokens: 0,
          totalTokens: 6,
        },
      },
      { type: 'text_delta', delta: 'raw answer' },
      expect.objectContaining({ type: 'provider_continuation' }),
      {
        type: 'metadata',
        metadata: {
          provider: 'anthropic',
          protocol: 'anthropic-messages',
          providerRequestId: 'msg-test',
          model: 'claude-sonnet-4-6',
          stopReason: 'end_turn',
          providerWebCitations: { schemaVersion: 1, contentLength: 10, contentFingerprint: webCitationContentFingerprint('raw answer'), citations: [] },
        },
      },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(mockTransport.stream).toHaveBeenCalledOnce()
    expect(mockTransport.stream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-sonnet-4-6' }),
      expect.objectContaining({ maxRetries: 0 }),
    )
    lease.release()
  })

  it('keeps one stable raw model while updateConfig supplies the new client and config', async () => {
    const provider = new AnthropicMessagesProvider(createTestProviderConfig({
      provider: 'anthropic',
      apiKey: 'old-key',
    }))
    const rawModel = provider.harnessModel
    expect(rawModel.capabilities).toMatchObject({ finalOutputJsonSchema: true })
    const nextTransport = completedTransport(finalMessage({
      id: 'msg-new',
      model: 'claude-custom-next',
      text: 'new client answer',
    }))
    const internals = provider as unknown as MutableProviderInternals
    const createClient = vi.fn(() => ({ messages: nextTransport }))
    internals.createClient = createClient

    provider.updateConfig({
      apiKey: 'new-key',
      model: 'claude-custom-next',
      maxTokens: 4_096,
    })

    expect(provider.harnessModel).toBe(rawModel)
    expect(rawModel.capabilities).toEqual({ toolCalls: true, reasoning: true, finalOutputJsonSchema: true })
    expect(createClient).toHaveBeenCalledOnce()
    await expect(collectModelEvents(rawModel.stream(modelRequest({ modelId: undefined })))).resolves.toEqual(
      expect.arrayContaining([
        { type: 'text_delta', delta: 'new client answer' },
        { type: 'done', finishReason: 'stop' },
      ]),
    )
    expect(nextTransport.stream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-custom-next' }),
      expect.objectContaining({ maxRetries: 0 }),
    )
  })

  it('routes Provider stop through the shared session abort registry', async () => {
    const provider = new AnthropicMessagesProvider(createTestProviderConfig({
      provider: 'anthropic',
      apiKey: 'test-key',
    }))
    let activeSignal: AbortSignal | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const mockTransport: AnthropicHarnessModelTransport = {
      stream: vi.fn((_request, options): AnthropicHarnessMessageStream => {
        activeSignal = options.signal
        markStarted?.()
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<never>((_resolve, reject) => {
              const abort = () => {
                const error = new Error('aborted')
                error.name = 'AbortError'
                reject(error)
              }
              options.signal.addEventListener('abort', abort, { once: true })
              if (options.signal.aborted) abort()
            })
          },
          finalMessage: async () => finalMessage(),
        }
      }),
    }
    const internals = installTransport(provider, mockTransport)
    const sampling = collectModelEvents(provider.harnessModel.stream(modelRequest()))
    await started

    provider.stop('another-session')
    expect(activeSignal?.aborted).toBe(false)
    provider.stop('session-a')
    expect(activeSignal?.aborted).toBe(true)
    await expect(sampling).rejects.toMatchObject({ name: 'HarnessAbortError' })
    expect(internals.abortControllersBySession.size).toBe(0)
  })

  it('fails closed when streamed text disagrees with the final message', async () => {
    const provider = new AnthropicMessagesProvider(createTestProviderConfig({
      provider: 'anthropic',
      apiKey: 'test-key',
    }))
    installTransport(provider, completedTransport(finalMessage({ text: 'different' }), [{
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'streamed' },
    }]))

    await expect(collectModelEvents(provider.harnessModel.stream(modelRequest()))).resolves.toEqual([
      { type: 'text_delta', delta: 'streamed' },
      { type: 'usage', final: true, usage: { inputTokens: 4, outputTokens: 2, cachedInputTokens: 1, cacheWriteInputTokens: 0, totalTokens: 6 } },
      {
        type: 'error',
        code: 'anthropic_harness_stream_reconciliation_failed',
        message: 'Anthropic streamed content did not match its final message.',
        retryable: false,
      },
    ])
  })
})
