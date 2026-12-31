// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

import { GoogleFunctionCallStream } from '@hongbaoshu/ai'
import { recordGeminiCacheReceipt } from './cache-receipt'
import * as journal from '../../harness/runtime-events/diagnostic-journal'
import {
  createHarnessCore,
  decodeHarnessSessionSnapshot,
  type HarnessModelEvent,
} from '@hongbaoshu/harness-core'
import {
  GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID,
  GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID,
} from '@shared/providers/providerHostedTools'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'

import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { collectModelEvents, createSseResponse, defineHarnessModelContractTests } from '../test-support'
import {
  collectCoreEvents,
  geminiPrompt,
  generateContentFixture,
  googleConfig,
  readRequestJson,
  sseTextCandidate,
  vertexConfig,
} from './test-support/generate-content-fixture'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

defineHarnessModelContractTests({
  name: 'GoogleGenerateContentProvider',
  createRequest: geminiPrompt,
  createTextModel: (text) => generateContentFixture(googleConfig(), async () => sseTextCandidate(text)).harnessModel,
  createAbortedModel() {
    const fetchMock = vi.fn<typeof fetch>()
    const provider = generateContentFixture(googleConfig(), fetchMock)
    return {
      model: provider.harnessModel,
      assertNotDispatched: () => expect(fetchMock).not.toHaveBeenCalled(),
    }
  },
  createStructuredOutputModel(jsonText) {
    const bodies: Array<Record<string, unknown>> = []
    const provider = generateContentFixture(googleConfig(), async (input, init) => {
      bodies.push(await readRequestJson(input, init))
      return sseTextCandidate(jsonText)
    })
    return {
      model: provider.harnessModel,
      assertSuccessEvents(events) {
        expect(events.map((event) => event.type)).toEqual([
          'text_delta',
          'final_output',
          'provider_continuation',
          'metadata',
          'done',
        ])
        expect(bodies[0]).toMatchObject({
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema: expect.objectContaining({
              type: 'object',
              required: ['direction'],
            }),
          },
        })
      },
    }
  },
  createContextOverflowModel() {
    return {
      model: generateContentFixture(googleConfig(), async () => Response.json({
        error: {
          code: 400,
          message: 'The input token count (2000000) exceeds the maximum number of tokens allowed (1048575).',
          status: 'INVALID_ARGUMENT',
        },
      }, { status: 400 })).harnessModel,
      assertError(errorEvent) {
        expect(errorEvent).toMatchObject({
          type: 'error',
          code: 'google_context_window_exceeded',
          message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
          retryable: false,
          failure: { kind: 'context_window_exceeded' },
        })
      },
    }
  },
  createRateLimitModel(secret) {
    return {
      model: generateContentFixture(googleConfig({ apiKey: secret }), async () => Response.json({
        error: { code: 429, message: `Quota exceeded for key ${secret}`, status: 'RESOURCE_EXHAUSTED' },
      }, { status: 429 })).harnessModel,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'google_http_429',
          message: 'Quota exceeded for key [REDACTED]',
          retryable: true,
        }])
      },
    }
  },
  createIdleStreamModel() {
    const timeoutMs = 1_000
    let fetchSignal: AbortSignal | undefined
    const provider = generateContentFixture(googleConfig({ streamIdleTimeoutMs: timeoutMs }), async (_url, init) => {
      fetchSignal = init?.signal ?? undefined
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            try { controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' })) } catch { /* noop */ }
          }, { once: true })
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    })
    return {
      model: provider.harnessModel,
      timeoutMs,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'google_stream_idle_timeout',
          message: 'Google Gemini stream exceeded its idle timeout.',
          retryable: true,
        }])
      },
      assertAborted: () => expect(fetchSignal?.aborted).toBe(true),
    }
  },
  createToolLoopModel() {
    const wireBodies: Array<Record<string, unknown>> = []
    const provider = generateContentFixture(googleConfig(), async (input, init) => {
      wireBodies.push(await readRequestJson(input, init))
      if (wireBodies.length === 1) {
        return createSseResponse([{
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ functionCall: { id: 'fc-contract-1', name: 'read', args: { path: 'notes.txt' } }, thoughtSignature: 'sig-contract-1' }],
            },
          }],
        }])
      }
      return sseTextCandidate('Done after reading file')
    })
    return {
      model: provider.harnessModel,
      expectedToolCallIds: ['fc-contract-1'],
      assertRequests() {
        expect(wireBodies).toHaveLength(2)
        const secondContents = wireBodies[1]!.contents as readonly Record<string, unknown>[]
        expect(JSON.stringify(secondContents)).toContain('sig-contract-1')
        expect(JSON.stringify(secondContents)).toContain('contract-file-contents')
        expect(secondContents.some((content) => (
          Array.isArray(content.parts)
          && content.parts.some((part) => (
            typeof part === 'object' && part !== null && 'functionResponse' in part
          ))
        ))).toBe(true)
      },
    }
  },
})

describe('Google GenerateContent streaming, usage, and progress', () => {
  it('retains the partial cache read once when a consumer interrupts generation', async () => {
    const report = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const provider = generateContentFixture(googleConfig({ model: 'gemini-4-carbon' }), async () => createSseResponse([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }],
          usageMetadata: { promptTokenCount: 101, cachedContentTokenCount: 90 } },
        { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 202 } },
      ]))
      for await (const event of provider.harnessModel.stream(geminiPrompt())) {
        if (event.type === 'text_delta') break
      }
      expect(report.mock.calls.filter(([v]) => v.kind === 'response_receipt')).toEqual([[expect.objectContaining({
        responseStatus: 'incomplete', cacheRead: 90, cacheInput: 101, cacheWriteEvidence: 'missing',
      })]])
    } finally { report.mockRestore() }
  })
  it('uses the published Gemini 4 schedule, keeping raw writes and reads separate from unknown input', () => {
    const record = vi.fn()
    const send = (startedAt: number, writesDisabled: boolean, cacheWriteInputTokens?: number) =>
      recordGeminiCacheReceipt(geminiPrompt(), googleConfig(), 'gemini-4-carbon', {
        startedAt, writesDisabled, protocol: 'google-generate-content', mode: 'full', final: true,
        usage: { inputTokens: 120, cachedInputTokens: 100, cacheWriteInputTokens },
      }, record)
    const change = Date.UTC(2027, 0, 12)
    send(change - 1, false)
    expect(record.mock.lastCall?.[0]).toMatchObject({ geminiWriteRate: 'base', cacheRead: 100, cacheWriteEvidence: 'missing' })
    send(change, false)
    expect(record.mock.lastCall?.[0]).toMatchObject({ geminiWriteRate: '1.25x', cacheWrite: undefined })
    send(change, true)
    expect(record.mock.lastCall?.[0]).toMatchObject({ geminiWriteRate: 'disabled', cacheRead: 100, cacheWrite: undefined })
    for (const n of [0, 7]) {
      send(change, false, n)
      expect(record.mock.lastCall?.[0]).toMatchObject({ cacheWriteEvidence: 'reported', cacheWrite: n })
    }
    send(change, false, 21)
    expect(record.mock.lastCall?.[0]).toMatchObject({ cacheWriteEvidence: 'invalid', cacheWrite: undefined })
    for (const [config, model] of [[vertexConfig(), 'gemini-4-carbon'], [googleConfig(), 'gemini-3.5-flash'],
      [googleConfig({ baseUrl: 'https://gateway.example' }), 'gemini-4-carbon']] as const) {
      recordGeminiCacheReceipt(geminiPrompt(), config, model, {
        startedAt: change, writesDisabled: false, protocol: 'google-generate-content', mode: 'full', final: true, usage: {},
      }, record)
    }
    expect(record).toHaveBeenCalledTimes(6)
  })

  it('records one cache receipt for a streamed response with repeated usage, without changing the ledger', async () => {
    const report = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const usageMetadata = { promptTokenCount: 100, cachedContentTokenCount: 90, candidatesTokenCount: 3 }
      const provider = generateContentFixture(googleConfig({ model: 'gemini-4-carbon', geminiCacheWritesEnabled: false }),
        async () => createSseResponse([
          { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }], usageMetadata },
          { candidates: [{ finishReason: 'STOP' }], usageMetadata },
        ]))
      const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
      expect(events.filter(e => e.type === 'usage' && e.final)).toHaveLength(1)
      expect(report.mock.calls.filter(([v]) => v.kind === 'response_receipt')).toEqual([[expect.objectContaining({
        protocol: 'google-generate-content', geminiWriteMode: 'off', cacheRead: 90, cacheInput: 100, cacheWriteEvidence: 'missing',
      })]])
    } finally { report.mockRestore() }
  })
  it.each([undefined, 0, 7])('retains Vertex streaming cache evidence without inferring missing counters (%s)', async (cached) => {
    const provider = generateContentFixture(vertexConfig('fixture', { apiKey: 'fixture-cloud-key' }), async () => createSseResponse([
      {
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
        usageMetadata: { promptTokenCount: 10, ...(cached === undefined ? {} : { cachedContentTokenCount: cached }) },
      },
      { candidates: [{ finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } },
    ]))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    expect(events.find((event) => event.type === 'usage' && event.final)).toEqual({
      type: 'usage',
      final: true,
      usage: { inputTokens: 10, ...(cached === undefined ? {} : { cachedInputTokens: cached }), outputTokens: 2, totalTokens: 12 },
    })
  })

  it.each(['streaming', 'non_streaming'] as const)('reports %s inference before Gemini output', async (requestMode) => {
    const request = geminiPrompt()
    const content = { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] }
    const provider = generateContentFixture(
      googleConfig({ model: 'gemini-4-carbon', requestMode }),
      async () => (requestMode === 'streaming' ? createSseResponse([content]) : Response.json(content)),
    )
    const steps: string[] = []
    const stop = observeProviderRequestManifests(request.cacheHint, () => {}, (phase) => steps.push(phase))
    try {
      for await (const event of provider.harnessModel.stream(request)) {
        if (event.type === 'text_delta' || event.type === 'error' || event.type === 'done') steps.push(event.type)
      }
      expect(steps).toEqual(['sent', 'connected', 'text_delta', 'done'])
    } finally {
      stop()
    }
  })

  it('streams SSE thoughts, text, thoughtSignature continuation, and normalized usage on AI Studio', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
    const provider = generateContentFixture(
      googleConfig({
        apiKey: 'AIza-fixture-key',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        model: 'gemini-4-hydrogen',
        temperature: 0.2,
      }),
      async (input, init) => {
        const req = new Request(input, init)
        requests.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as Record<string, unknown> })
        return createSseResponse([
          {
            responseId: 'resp-1',
            modelVersion: 'gemini-4-hydrogen',
            candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'Plan carefully.' }] } }],
            usageMetadata: { promptTokenCount: 20 },
          },
          {
            candidates: [{
              finishReason: 'STOP',
              content: { role: 'model', parts: [{ text: 'Final answer.' }, { text: '', thoughtSignature: 'sig-empty-part' }] },
            }],
            usageMetadata: { promptTokenCount: 20, cachedContentTokenCount: 5, candidatesTokenCount: 4, thoughtsTokenCount: 12, totalTokenCount: 36 },
          },
        ])
      },
    )
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ reasoning: { enabled: true, effort: 'high' } })))
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse')
    expect(requests[0]!.headers.get('x-goog-api-key')).toBe('AIza-fixture-key')
    expect(requests[0]!.body.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } })
    expect(events.filter((e) => e.type === 'reasoning_delta').map((e) => e.delta)).toEqual(['Plan carefully.'])
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta)).toEqual(['Final answer.'])
    expect(events.find((e) => e.type === 'usage' && e.final)).toMatchObject({
      usage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 16, reasoningOutputTokens: 12, totalTokens: 36 },
    })
    const continuation = events.find((e) => e.type === 'provider_continuation')
    expect(continuation?.type).toBe('provider_continuation')
    if (continuation?.type === 'provider_continuation') {
      expect(continuation.continuation.data.parts).toEqual([
        { thought: true, text: 'Plan carefully.' },
        { text: 'Final answer.' },
        { text: '', thoughtSignature: 'sig-empty-part' },
      ])
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
  })

  it('retains non-streaming toolUsePromptTokenCount and upstream thought deltas on Gemma 4 and disabled Gemini 4 thinking', async () => {
    const nonStreamReply = async () => Response.json({
      responseId: 'nonstream-1',
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [
            { thought: true, text: 'Internal thought.' },
            { functionCall: { name: 'read_file', args: { path: 'a.ts' } }, thoughtSignature: 'sig-tool-1' },
          ],
        },
      }],
      usageMetadata: { promptTokenCount: 15, toolUsePromptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 30 },
    })
    for (const model of ['gemini-2.5-flash', 'gemma-4-31b-it', 'gemini-4-hydrogen'] as const) {
      const provider = generateContentFixture(googleConfig({ model, requestMode: 'non_streaming' }), nonStreamReply)
      const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ reasoning: { enabled: false, effort: 'none' } })))
      expect(events.find((e) => e.type === 'usage' && e.final)).toMatchObject({ usage: { inputTokens: 25, outputTokens: 5, totalTokens: 30 } })
      expect(events.filter((e) => e.type === 'reasoning_delta')).toEqual([{ type: 'reasoning_delta', delta: 'Internal thought.' }])
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' })
    }
  })

  it('throttles mid-stream non-final usage snapshots across per-token SSE usageMetadata chunks while preserving final usage', async () => {
    const provider = generateContentFixture(googleConfig({ model: 'gemini-3.8-flash' }), async () => createSseResponse([
      { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: '先思考。' }] } }], usageMetadata: { promptTokenCount: 50, thoughtsTokenCount: 4, totalTokenCount: 54 } },
      { candidates: [{ content: { role: 'model', parts: [{ text: '第一段正文，' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, thoughtsTokenCount: 4, totalTokenCount: 59 } },
      { candidates: [{ content: { role: 'model', parts: [{ text: '第二段正文，' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 4, totalTokenCount: 64 } },
      { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: '第三段收尾。' }] } }], usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 20, candidatesTokenCount: 15, thoughtsTokenCount: 4, totalTokenCount: 69 } },
    ]))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ reasoning: { enabled: true, effort: 'medium' } })))
    expect(events.filter((event) => event.type === 'usage' && !event.final)).toHaveLength(1)
    const finalUsageEvents = events.filter((event) => event.type === 'usage' && event.final)
    expect(finalUsageEvents).toHaveLength(1)
    expect(finalUsageEvents[0]).toMatchObject({
      type: 'usage',
      final: true,
      usage: { inputTokens: 50, cachedInputTokens: 20, outputTokens: 19, reasoningOutputTokens: 4, totalTokens: 69 },
    })
  })
})

describe('Vertex GenerateContent support identifiers', () => {
  function observeIds() {
    const report = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    return () => report.mock.calls.flatMap(([event]) => event.kind === 'vertex_request_id' ? [event] : [])
  }
  const answer = { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }] }

  it('preserves opaque header and body IDs per unary request, without falling back to unrelated headers', async () => {
    const ids = observeIds()
    const headers = { 'X-Goog-Request-ID': 'opaque/+/==:a', 'x-request-id': 'other' }
    const replies = [
      Response.json(answer, { headers }),
      Response.json({ ...answer, responseId: '  id:🌏  ' }),
      Response.json(answer, { headers: { 'x-request-id': 'another' } }),
    ]
    const provider = generateContentFixture(vertexConfig('ids', { requestMode: 'non_streaming' }), async () => replies.shift()!)
    for (const id of ['opaque/+/==:a', '  id:🌏  ', undefined]) {
      const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
      expect(events.at(-1)?.type).toBe('done')
      expect(events.find(event => event.type === 'metadata')?.metadata.providerRequestId).toBe(id)
    }
    expect(ids()).toMatchObject([
      { vertexIdSource: 'x-goog-request-id', vertexSupportId: 'opaque/+/==:a', wire: 1 },
      { vertexIdSource: 'responseId', vertexSupportId: '  id:🌏  ', wire: 1 },
    ])
    const studio = generateContentFixture(googleConfig({ requestMode: 'non_streaming' }),
      async () => Response.json({ ...answer, responseId: 'studio' }, { headers }))
    await collectModelEvents(studio.harnessModel.stream(geminiPrompt()))
    expect(ids()).toHaveLength(2)
  })

  it.each(['streaming', 'non_streaming'] as const)('records a %s backend rejection before reading the body', async requestMode => {
    const ids = observeIds()
    const provider = generateContentFixture(vertexConfig('ids', { requestMode }), async () => Response.json(
      { error: { code: 503, message: 'Unavailable' } }, { status: 503, headers: { 'x-goog-request-id': 'failed-id' } },
    ))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'google_http_503' })
    expect(ids()).toMatchObject([{ httpStatus: 503, vertexIdSource: 'x-goog-request-id', vertexSupportId: 'failed-id' }])
  })

  it('records the first streamed ID once, even when the next frame fails', async () => {
    const ids = observeIds()
    const provider = generateContentFixture(vertexConfig('ids'), async () => createSseResponse([
      { responseId: 'stream-id', candidates: [{ content: { role: 'model', parts: [{ text: 'started' }] } }] },
      { responseId: 'stream-id' },
      { error: { code: 503, message: 'Unavailable' } },
    ]))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    expect(events.at(-1)?.type).toBe('error')
    expect(ids()).toMatchObject([{ vertexIdSource: 'responseId', vertexSupportId: 'stream-id' }])
  })

  it('separates a recovered HTTP 400, streaming success and an ID-less continuation', async () => {
    const ids = observeIds()
    const replies = [
      new Response('unknown field stream_function_call_arguments', { status: 400, headers: { 'x-goog-request-id': 'invalid' } }),
      createSseResponse([{ responseId: 'first', candidates: [{ ...answer.candidates[0], finishReason: 'CONTINUATION', continuationToken: 'more' }] }]),
      createSseResponse([answer]),
    ]
    const provider = generateContentFixture(vertexConfig('ids', { model: 'gemini-4-argon' }), async () => replies.shift()!)
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      tools: [{ name: 'tool', inputSchema: { type: 'object', properties: {} } }],
    })))
    expect(events.at(-1)?.type).toBe('done')
    expect(events.find(event => event.type === 'metadata')?.metadata).not.toHaveProperty('providerRequestId')
    expect(replies).toHaveLength(0)
    expect(ids()).toMatchObject([
      { wire: 1, vertexIdSource: 'x-goog-request-id', vertexSupportId: 'invalid' },
      { wire: 2, vertexIdSource: 'responseId', vertexSupportId: 'first' },
    ])
  })
})

describe('Vertex streamed function-call arguments and fallback', () => {
  it.each(['STOP', 'MAX_TOKENS'])('withholds unfinished Vertex strings and sibling calls on %s', async (finishReason) => {
    const req = geminiPrompt({ tools: [{ name: 'edit', inputSchema: { type: 'object', properties: {} } }] })
    const provider = generateContentFixture(vertexConfig('stream'), async () => createSseResponse([
      {
        candidates: [{
          content: {
            parts: [
              { functionCall: { name: 'edit', id: 'one', args: { value: 'ready' } } },
              { functionCall: { name: 'edit', id: 'two', willContinue: false, partialArgs: [{ jsonPath: '$.value', stringValue: 'draft', willContinue: true }] } },
            ],
          },
        }],
      },
      { candidates: [{ finishReason }] },
    ]))
    const events = await collectModelEvents(provider.harnessModel.stream(req))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    for (const event of events) {
      if (event.type !== 'provider_continuation') continue
      const parts = event.continuation.data.parts
      expect(Array.isArray(parts) && parts.some((part) => part && typeof part === 'object' && 'functionCall' in part)).toBe(false)
    }
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      nextAction: 'incomplete',
      finishReason: finishReason === 'STOP' ? 'malformed_function_call' : 'length',
    })
  })

  it('activates Vertex calls immediately, accepts value-less PartialArg closures, and settles only canonical complete arguments for replay', async () => {
    const fcStream = new GoogleFunctionCallStream(() => 'call-1')
    const streamed = [...fcStream.consume([
      { functionCall: { name: 'write_file', willContinue: true, partialArgs: [{ jsonPath: '$.body', stringValue: 'hello', willContinue: true }] } },
      { functionCall: { willContinue: true, partialArgs: [{ jsonPath: '$.body', willContinue: false }] } },
      { functionCall: { willContinue: false } },
    ])]
    const settled = streamed.find((item) => 'part' in item)
    expect(settled && 'part' in settled ? settled.part.functionCall?.args : undefined).toEqual({ body: 'hello' })

    const req = geminiPrompt({ tools: [{ name: 'edit', inputSchema: { type: 'object', properties: {} } }] })
    const frames = [
      { functionCall: { name: 'edit', id: 'a', willContinue: true, partialArgs: [{ jsonPath: '$.edits[0].text', stringValue: 'A', willContinue: true }] }, thoughtSignature: 'sig' },
      { functionCall: { name: 'edit', willContinue: true, partialArgs: [{ jsonPath: '$.edits[0].text', stringValue: '', willContinue: true }] } },
      { functionCall: { partialArgs: [{ jsonPath: '$.edits[0].text', stringValue: 'B' }, { jsonPath: '$.flag', boolValue: false }, { jsonPath: '$.count', numberValue: 0 }, { jsonPath: '$.other', nullValue: null }] } },
      { functionCall: { name: 'edit', id: 'b', willContinue: true, partialArgs: [{ jsonPath: '$.draft', stringValue: 'wrong' }] } },
      { functionCall: { willContinue: true, partialArgs: [{ jsonPath: '$.draft', stringValue: 'revised' }] } },
      { functionCall: { args: { final: true }, willContinue: false } },
    ]
    const provider = generateContentFixture(vertexConfig('stream'), async (_url, init) => {
      expect(JSON.parse(String(init!.body)).toolConfig.functionCallingConfig.streamFunctionCallArguments).toBe(true)
      return createSseResponse([...frames.map((part) => ({ candidates: [{ content: { parts: [part] } }] })), { candidates: [{ finishReason: 'STOP' }] }])
    })
    const events = await collectModelEvents(provider.harnessModel.stream(req))
    expect(events[0]).toEqual({ type: 'tool_call_delta', callId: 'a', name: 'edit', argumentsDelta: '' })
    const calls = events.filter((event) => event.type === 'tool_call')
    expect(calls.map((e) => e.call.arguments)).toEqual([{ edits: [{ text: 'AB' }], flag: false, count: 0, other: null }, { final: true }])
    const draft = (id: string) => events
      .filter((e) => e.type === 'tool_call_delta')
      .filter((e) => e.callId === id)
      .map((e) => e.argumentsDelta)
      .join('')
    expect(draft('a')).toBe(calls[0]!.call.argumentsJson)
    expect(draft('b')).toBe('{"draft":"wrong"')
    expect(calls[1]!.call.argumentsJson).toBe('{"final":true}')
    const continuation = events.find((e) => e.type === 'provider_continuation')!.continuation
    expect(continuation.data.parts).toEqual(calls.map(({ call }, i) => ({
      functionCall: { id: call.id, name: call.name, args: call.arguments },
      ...(i === 0 ? { thoughtSignature: 'sig' } : {}),
    })))
  })

  it('keeps an open Vertex streamed function call pending across a CONTINUATION hop until it finishes', async () => {
    const req = geminiPrompt({ tools: [{ name: 'write', inputSchema: { type: 'object', properties: {} } }] })
    let hop = 0
    const provider = generateContentFixture(vertexConfig('stream-cont'), async (_url, init) => {
      hop += 1
      const body = JSON.parse(String(init!.body)) as { continuationToken?: string }
      if (hop === 1) {
        expect(body.continuationToken).toBeUndefined()
        return createSseResponse([{
          candidates: [{
            content: {
              parts: [{
                functionCall: { name: 'write', id: 'call-cont', willContinue: true, partialArgs: [{ jsonPath: '$.content', stringValue: 'hello ', willContinue: true }] },
                thoughtSignature: 'sig-cont',
              }],
            },
            finishReason: 'CONTINUATION',
            continuationToken: 'tok-stream-1',
          }],
        }])
      }
      expect(body.continuationToken).toBe('tok-stream-1')
      return createSseResponse([{
        candidates: [{
          content: { parts: [{ functionCall: { partialArgs: [{ jsonPath: '$.content', stringValue: 'world' }] } }] },
          finishReason: 'STOP',
        }],
      }])
    })
    const events = await collectModelEvents(provider.harnessModel.stream(req))
    expect(hop).toBe(2)
    const calls = events.filter((event) => event.type === 'tool_call')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.call).toMatchObject({ id: 'call-cont', name: 'write', arguments: { content: 'hello world' } })
  })

  it('exposes the file path before the next Vertex frame and appends only the remaining argument suffix', async () => {
    let wire!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { wire = controller } })
    const send = (candidate: unknown) => wire.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [candidate] })}\r\n\r\n`))
    const provider = generateContentFixture(vertexConfig('stream'), async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    const req = geminiPrompt({ tools: [{ name: 'write', inputSchema: { type: 'object', properties: {} } }] })
    const events = provider.harnessModel.stream(req)[Symbol.asyncIterator]()
    try {
      send({ content: { parts: [{ functionCall: { id: 'write-1', name: 'write', willContinue: true, partialArgs: [{ jsonPath: '$.path', stringValue: 'src/App.tsx' }] } }] } })
      const nextDelta = async () => {
        const { value } = await events.next()
        expect(value).toMatchObject({ type: 'tool_call_delta', callId: 'write-1', name: 'write' })
        return (value as Extract<HarnessModelEvent, { type: 'tool_call_delta' }>).argumentsDelta
      }
      expect(await nextDelta()).toBe('')
      let draft = await nextDelta()
      expect(draft).toBe('{"path":"src/App.tsx"')
      const partialContent = async (value: string) => {
        send({ content: { parts: [{ functionCall: { willContinue: true, partialArgs: [{ jsonPath: '$.content', stringValue: value, willContinue: true }] } }] } })
        return nextDelta()
      }
      draft += await partialContent('line ')
      const escaped = await partialContent('a\n')
      expect(escaped).toBe('a\\n')
      draft += escaped + await partialContent('"\uD83C')
      expect(draft).toBe('{"path":"src/App.tsx","content":"line a\\n\\"')
      send({ finishReason: 'STOP', content: { parts: [{ functionCall: { partialArgs: [{ jsonPath: '$.content', stringValue: '\uDF53' }] } }] } })
      wire.close()
      draft += await nextDelta()
      const args = { path: 'src/App.tsx', content: 'line a\n"🍓' }
      expect(draft).toBe(JSON.stringify(args))
      const remaining: HarnessModelEvent[] = []
      for (let event = await events.next(); !event.done; event = await events.next()) remaining.push(event.value)
      expect(remaining.some((e) => e.type === 'tool_call_delta')).toBe(false)
      expect(remaining.find((e) => e.type === 'tool_call')).toMatchObject({ call: { id: 'write-1', arguments: args, argumentsJson: draft } })
    } finally {
      await events.return?.()
    }
  })

  it.each([
    { message: 'Invalid function name when streamFunctionCallArguments is enabled', retry: false },
    { message: 'Unknown name "streamFunctionCallArguments" at tool_config.function_calling_config', retry: true },
  ])('does not learn a Vertex downgrade from an unsuccessful request ($message)', async ({ message, retry }) => {
    const flags: boolean[] = []
    const provider = generateContentFixture(vertexConfig('check'), async (_url, init) => {
      const enabled = Boolean(JSON.parse(String(init!.body)).toolConfig.functionCallingConfig.streamFunctionCallArguments)
      flags.push(enabled)
      if (flags.length === 1) return Response.json({ error: { message } }, { status: 400 })
      if (!enabled) return Response.json({ error: { message: 'Invalid tool definition' } }, { status: 400 })
      return sseTextCandidate()
    })
    const send = () => collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      modelId: 'gemini-3-a',
      tools: [{ name: 'tool', inputSchema: { type: 'object', properties: {} } }],
    })))
    const first = await send()
    const second = await send()
    expect(flags).toEqual(retry ? [true, false, true] : [true, true])
    expect(first.at(-1)).toMatchObject({ type: 'error', code: 'google_http_400', message: retry ? 'Invalid tool definition' : message })
    expect(second.at(-1)?.type).toBe('done')
  })

  it('remembers a pre-output Vertex 400 for the endpoint and model only and skips built-in tool conflicts', async () => {
    const flags: boolean[] = []
    const provider = generateContentFixture(vertexConfig('old'), async (_url, init) => {
      const body = JSON.parse(String(init!.body))
      flags.push(Boolean(body.toolConfig.functionCallingConfig.streamFunctionCallArguments))
      if (flags.length === 1) return new Response('unknown field stream_function_call_arguments', { status: 400 })
      if (body.generationConfig?.responseMimeType === 'application/json' && body.toolConfig.functionCallingConfig.streamFunctionCallArguments) {
        return Response.json({
          error: { code: 400, message: 'Streaming function call arguments is not supported with controlled generation.', status: 'INVALID_ARGUMENT' },
        }, { status: 400 })
      }
      return sseTextCandidate(body.generationConfig?.responseMimeType === 'application/json' ? '{"ok":true}' : 'ok')
    })
    const clientTools = [{ name: 'tool', inputSchema: { type: 'object' as const, properties: {} } }]
    for (const modelId of ['gemini-3-a', 'gemini-3-a', 'gemini-3-b']) {
      expect((await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ modelId, tools: clientTools })))).at(-1)?.type).toBe('done')
    }
    expect((await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      modelId: 'gemini-4-carbon',
      tools: clientTools,
      hostedTools: [{ capability: 'web.search', profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID }],
    })))).at(-1)?.type).toBe('done')
    expect((await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      modelId: 'gemini-4-carbon',
      tools: clientTools,
      finalOutput: { name: 'res', toolMode: 'available', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
    })))).at(-1)?.type).toBe('done')
    expect((await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ modelId: 'gemini-4-carbon', tools: clientTools })))).at(-1)?.type).toBe('done')
    expect(flags).toEqual([true, false, false, true, false, true, false, true])
  })
})

describe('Google GenerateContent CONTINUATION hops and rebasing', () => {
  it('automatically follows streaming and non-streaming CONTINUATION hops, merges usage without double-counting prompt tokens, and guards stalled tokens', async () => {
    const streamingBodies: Array<Record<string, unknown>> = []
    const streamingProvider = generateContentFixture(
      vertexConfig('demo', { model: 'google/gemini-4-argon' }),
      async (input, init) => {
        streamingBodies.push(await readRequestJson(input, init))
        if (streamingBodies.length === 1) {
          return createSseResponse([
            {
              candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'Plan hop 1. ' }, { text: 'Part A — ' }] } }],
              usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 10000, thoughtsTokenCount: 500, totalTokenCount: 11500 },
            },
            {
              candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'tok-hop-1', content: { role: 'model', parts: [{ text: 'Part B — ' }] } }],
              usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 32000, thoughtsTokenCount: 768, totalTokenCount: 33768 },
            },
          ])
        }
        return createSseResponse([{
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [
                { thought: true, text: 'Finish hop 2.' },
                { text: 'Part C.' },
                { functionCall: { name: 'save_doc', args: { path: 'codex.md' } }, thoughtSignature: 'sig-hop-2' },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 33768, cachedContentTokenCount: 32000, initialPromptTokenCount: 1000, candidatesTokenCount: 4000, thoughtsTokenCount: 232, totalTokenCount: 38000 },
        }])
      },
    )
    const events = await collectModelEvents(streamingProvider.harnessModel.stream(geminiPrompt({
      modelId: 'google/gemini-4-argon',
      tools: [{ name: 'save_doc', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
    })))
    expect(streamingBodies).toHaveLength(2)
    expect(streamingBodies[0]).not.toHaveProperty('continuationToken')
    expect(streamingBodies[1]).toMatchObject({ contents: streamingBodies[0]!.contents, continuationToken: 'tok-hop-1' })
    expect(events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')).toBe('Part A — Part B — Part C.')
    expect(events.filter((e) => e.type === 'reasoning_delta').map((e) => e.delta).join('')).toBe('Plan hop 1. Finish hop 2.')
    expect(events).toContainEqual({
      type: 'tool_call',
      call: { id: 'google_call_0', name: 'save_doc', arguments: { path: 'codex.md' }, argumentsJson: '{"path":"codex.md"}' },
    })
    expect(events.find((e) => e.type === 'usage' && e.final === true)).toEqual({
      type: 'usage',
      final: true,
      usage: {
        inputTokensScope: 'billing',
        requestInputTokens: 1000,
        inputTokens: 34768,
        cachedInputTokens: 32600,
        outputTokens: 37000,
        reasoningOutputTokens: 1000,
        totalTokens: 71768,
      },
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })

    const unaryTokens: Array<string | undefined> = []
    const unaryProvider = generateContentFixture(
      vertexConfig('demo', { model: 'google/gemini-4-argon', requestMode: 'non_streaming' }),
      async (input, init) => {
        const body = await readRequestJson(input, init) as { continuationToken?: string }
        unaryTokens.push(body.continuationToken)
        return Response.json(unaryTokens.length === 1
          ? { candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'dup-token', content: { role: 'model', parts: [{ text: 'Hop1 ' }] } }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 32768, totalTokenCount: 33268 } }
          : { candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'dup-token', content: { role: 'model', parts: [{ text: 'Hop2' }] } }], usageMetadata: { promptTokenCount: 33268, initialPromptTokenCount: 500, candidatesTokenCount: 100, totalTokenCount: 33368 } })
      },
    )
    const unaryEvents = await collectModelEvents(unaryProvider.harnessModel.stream(geminiPrompt({ modelId: 'google/gemini-4-argon' })))
    expect(unaryTokens).toEqual([undefined, 'dup-token'])
    expect(unaryEvents.find((event) => event.type === 'usage' && event.final)).toMatchObject({
      usage: { inputTokens: 33768, outputTokens: 32868, totalTokens: 66636, inputTokensScope: 'billing', requestInputTokens: 500 },
    })
    expect(unaryEvents.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('')).toBe('Hop1 Hop2')
    expect(unaryEvents.at(-1)).toMatchObject({
      type: 'done',
      finishReason: 'length',
      nextAction: 'incomplete',
      outcome: { status: 'incomplete', reason: 'max_tokens', retryable: true },
    })
  })

  it('preserves priorUsage and rebases grounding metadata across CONTINUATION hops', async () => {
    let callIndex = 0
    const provider = generateContentFixture(googleConfig(), async () => {
      callIndex += 1
      if (callIndex === 1) {
        return createSseResponse([{
          candidates: [{
            finishReason: 'CONTINUATION',
            continuationToken: 'tok-hop-2',
            content: { role: 'model', parts: [{ text: '你好' }] },
            groundingMetadata: {
              webSearchQueries: ['q1'],
              groundingChunks: [{ web: { uri: 'https://hop1.example/a', title: 'Hop1' } }],
              groundingSupports: [{ segment: { partIndex: 0, startIndex: 0, endIndex: Buffer.byteLength('你好', 'utf8') }, groundingChunkIndices: [0] }],
            },
          }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
        }])
      }
      return createSseResponse([{
        candidates: [{
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: '世界' }] },
          groundingMetadata: {
            groundingChunks: [{ web: { uri: 'https://hop2.example/b', title: 'Hop2' } }],
            groundingSupports: [{ segment: { partIndex: 0, startIndex: 0, endIndex: Buffer.byteLength('世界', 'utf8') }, groundingChunkIndices: [0] }],
          },
        }],
      }])
    })
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      hostedTools: [{ capability: 'web.search', profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }],
    })))
    expect(events.filter((e) => e.type === 'usage').at(-1)).toMatchObject({
      type: 'usage',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    })
    const metaEvent = events.find((e) => e.type === 'metadata')
    expect(metaEvent?.type).toBe('metadata')
    if (metaEvent?.type === 'metadata') {
      expect(metaEvent.metadata.providerWebCitations).toMatchObject({
        contentLength: 4,
        citations: [
          { offset: 2, source: { url: 'https://hop1.example/a' } },
          { offset: 4, source: { url: 'https://hop2.example/b' } },
        ],
      })
    }
  })
})

describe('Google GenerateContent errors, retryability, and checkpoint recovery', () => {
  it.each(['toolCall', 'toolResponse'])('preserves 429 and prevents replay after a MEDIA_PROCESSING %s', async (field) => {
    const provider = generateContentFixture(googleConfig({ model: 'gemini-4-carbon' }), async () => createSseResponse([
      { candidates: [{ content: { parts: [{ [field]: { toolType: 'MEDIA_PROCESSING', id: 'm1' } }] } }] },
      { error: { code: 429, message: 'Rate limit', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] } },
    ]))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    const error = events.at(-1)!
    expect(error).toMatchObject({ type: 'error', code: 'google_http_429', retryable: false, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(error)).toMatchObject({ status: 429, kind: 'rate_limit', activityObserved: true })
    expect(events.some((event) => event.type === 'provider_activity')).toBe(false)
  })

  it('keeps millisecond retry advice on a Google HTTP 429', async () => {
    const provider = generateContentFixture(
      googleConfig({ model: 'gemini-4-carbon' }),
      async () => Response.json({ error: { message: 'wait' } }, { status: 429, headers: { 'retry-after-ms': '1250' } }),
    )
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'google_http_429', retryable: true, retryAfterMs: 1250 })
  })

  it('redacts configured apiKey from HTTP 400 errors and keeps permanent 400 errors mentioning timeout/fetch non-retryable', async () => {
    const secretProvider = generateContentFixture(
      googleConfig({ apiKey: 'AIza-secret-token-999' }),
      async () => Response.json({
        error: { code: 400, message: 'Invalid argument with key AIza-secret-token-999: unknown parameter.', status: 'INVALID_ARGUMENT' },
      }, { status: 400 }),
    )
    const timeoutTextProvider = generateContentFixture(
      googleConfig(),
      async () => Response.json({
        error: { code: 400, message: 'Invalid timeout parameter while trying to fetch schema', status: 'INVALID_ARGUMENT' },
      }, { status: 400 }),
    )
    expect(await collectModelEvents(secretProvider.harnessModel.stream(geminiPrompt()))).toEqual([
      expect.objectContaining({
        type: 'error',
        code: 'google_http_400',
        message: 'Invalid argument with key [REDACTED]: unknown parameter.',
        retryable: false,
      }),
    ])
    expect((await collectModelEvents(timeoutTextProvider.harnessModel.stream(geminiPrompt()))).find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      code: 'google_http_400',
      retryable: false,
    })
  })

  it.each([
    [undefined, true],
    ['MALFORMED_RESPONSE', true],
    ['UNEXPECTED_TOOL_CALL', true],
    ['OTHER', true],
    ['TOO_MANY_TOOL_CALLS', false],
  ] as const)('retains partial text, finishMessage, and retryability without committing a tool call on %s', async (finishReason, expectedRetryable) => {
    const provider = generateContentFixture(
      googleConfig({ apiKey: 'secret-fixture-key', model: 'gemini-4-carbon' }),
      async () => createSseResponse([{
        candidates: [{
          finishReason,
          ...(finishReason === 'MALFORMED_RESPONSE' ? { finishMessage: 'Invalid trailing response envelope (key=secret-fixture-key)' } : {}),
          content: { role: 'model', parts: [{ text: 'Partial' }, { functionCall: { name: 'read', args: {} } }] },
        }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
      }]),
    )
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt()))
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Partial' })
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', final: true }))
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'provider_continuation')).toBe(false)
    if (!finishReason) {
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'google_stream_early_eof', retryable: true })
      return
    }
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      nextAction: 'incomplete',
      outcome: {
        status: 'incomplete',
        reason: finishReason,
        retryable: expectedRetryable,
        ...(finishReason === 'MALFORMED_RESPONSE'
          ? { message: 'Google Gemini stopped generation (MALFORMED_RESPONSE): Invalid trailing response envelope (key=[REDACTED])' }
          : {}),
      },
    })
  })

  it.each(['SAFETY', 'IMAGE_SAFETY', 'RECITATION', 'IMAGE_RECITATION', 'MALFORMED_FUNCTION_CALL'])('retains the output interruption %s with tools available', async (reason) => {
    const provider = generateContentFixture(googleConfig({ model: 'gemini-4-carbon' }), async () => createSseResponse([{
      candidates: [{ finishReason: reason, ...(reason === 'MALFORMED_FUNCTION_CALL' ? {} : { content: { parts: [{ text: 'prefix' }] } }) }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 },
    }]))
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    })))
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      nextAction: 'incomplete',
      outcome: {
        reason: reason.includes('SAFETY') ? 'content_filter' : reason.includes('RECITATION') ? 'recitation' : 'malformed_function_call',
        retryable: true,
      },
    })
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
  })

  it('marks MAX_TOKENS truncation as manual-checkpoint retryable without executing truncated functionCalls', async () => {
    let calls = 0
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1
      if (calls === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'MAX_TOKENS',
            content: {
              role: 'model',
              parts: [
                { text: 'Partial draft before 32K non-streaming cutoff.' },
                { functionCall: { name: 'edit', args: { file_path: 'doc-1.md', old_string: 'a', new_string: 'b' } } },
                { functionCall: { name: 'edit', args: { file_path: 'doc-2.md' } } },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 417556, candidatesTokenCount: 12000, thoughtsTokenCount: 20768, totalTokenCount: 450324 },
        })
      }
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Completed cleanly on retry.' }] } }],
        usageMetadata: { promptTokenCount: 417556, candidatesTokenCount: 20, totalTokenCount: 417576 },
      })
    })
    const provider = generateContentFixture(vertexConfig('demo', { model: 'google/gemini-4-argon', requestMode: 'non_streaming' }), fetchMock)
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'edited' }] }))
    const core = createHarnessCore({
      model: provider.harnessModel,
      compactor: null,
      tools: [{ name: 'edit', inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } }, execute }],
    })
    const firstEvents = await collectCoreEvents(core.runTurn({ sessionId: 'vertex-max-tokens-retry', message: [{ type: 'text', text: 'Update files.' }], modelId: 'google/gemini-4-argon' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(firstEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'length', outcome: { status: 'incomplete', reason: 'max_tokens', retryable: true } })

    const retryCheckpointId = decodeHarnessSessionSnapshot(await core.getSession('vertex-max-tokens-retry')).turns[0]?.samplingCheckpoint?.requestId
    expect(retryCheckpointId).toBeTruthy()
    const retryEvents = await collectCoreEvents(core.runTurn({ sessionId: 'vertex-max-tokens-retry', retryOf: retryCheckpointId, message: [{ type: 'text', text: 'Update files.' }], modelId: 'google/gemini-4-argon' }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(decodeHarnessSessionSnapshot(await core.getSession('vertex-max-tokens-retry')).messages.at(-1)?.content).toEqual([{ type: 'text', text: 'Completed cleanly on retry.' }])
  })

  it('ends an interrupted tool stream in Core without executing the tool', async () => {
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [] }))
    const provider = generateContentFixture(
      googleConfig({ model: 'gemini-3.8-flash' }),
      async () => createSseResponse([{ candidates: [{ content: { role: 'model', parts: [{ text: 'Partial text.' }, { functionCall: { name: 'read', args: {} } }] } }] }]),
    )
    const core = createHarnessCore({
      model: provider.harnessModel,
      compactor: null,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    const events = await collectCoreEvents(core.runTurn({ sessionId: 'gemini-eof', message: [{ type: 'text', text: 'Read.' }] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'google_stream_early_eof' })
    expect(events.filter((event) => event.type === 'attempt_reset')).toHaveLength(2)
    expect(execute).not.toHaveBeenCalled()
    expect((await core.getSession('gemini-eof'))?.messages.at(-1)?.content).toContainEqual({ type: 'text', text: 'Partial text.' })
  })

  it('auto-retries pre-output MALFORMED_RESPONSE and UNEXPECTED_TOOL_CALL and exposes retryable checkpoint on mid-stream MALFORMED_RESPONSE', async () => {
    const directProvider = generateContentFixture(
      googleConfig({ apiKey: 'secret-key-abc', model: 'gemini-4-carbon' }),
      async () => createSseResponse([{
        candidates: [{ finishReason: 'MALFORMED_RESPONSE', finishMessage: 'Corrupted envelope (key=secret-key-abc)' }],
        usageMetadata: { promptTokenCount: 50, totalTokenCount: 50 },
      }]),
    )
    expect(await collectModelEvents(directProvider.harnessModel.stream(geminiPrompt()))).toEqual([{
      type: 'error',
      code: 'google_malformed_response',
      message: 'Google Gemini returned a malformed response: Corrupted envelope (key=[REDACTED])',
      retryable: true,
    }])

    let preAttempt = 0
    const preProvider = generateContentFixture(vertexConfig('hbs-test', { apiKey: 'AQ.secret-vertex-token', model: 'gemini-4-carbon' }), async () => {
      preAttempt += 1
      if (preAttempt === 1) return createSseResponse([{ candidates: [{ finishReason: 'MALFORMED_RESPONSE', finishMessage: 'Malformed part (token=AQ.secret-vertex-token)' }], usageMetadata: { promptTokenCount: 90, totalTokenCount: 90 } }])
      if (preAttempt === 2) return createSseResponse([{ candidates: [{ finishReason: 'UNEXPECTED_TOOL_CALL', finishMessage: 'Undeclared server tool invocation' }], usageMetadata: { promptTokenCount: 90, totalTokenCount: 90 } }])
      return sseTextCandidate('预输出格式异常已自动重试恢复。', { promptTokenCount: 90, candidatesTokenCount: 8, totalTokenCount: 98 })
    })
    const preCore = createHarnessCore({
      model: preProvider.harnessModel,
      compactor: null,
      config: { retry: { maxAttempts: 3, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
    })
    const preTurnEvents = await collectCoreEvents(preCore.runTurn({ sessionId: 'gemini-pre-output-malformed-response-retry', message: [{ type: 'text', text: '验收 v6 底盘数据' }] }))
    expect(preTurnEvents.some((event) => event.type === 'retry_scheduled' && event.code === 'google_malformed_response')).toBe(true)
    expect(preTurnEvents.some((event) => event.type === 'retry_scheduled' && event.code === 'google_unexpected_tool_call')).toBe(true)
    expect(preTurnEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })

    let midCall = 0
    const executedCommands: string[] = []
    const midProvider = generateContentFixture(vertexConfig('hbs-test', { model: 'gemini-4-carbon' }), async () => {
      midCall += 1
      if (midCall === 1) {
        return createSseResponse([{
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'call_measure_v6', name: 'exec_command', args: { cmd: 'python measure_v6.py' } }, thoughtSignature: 'sig_measure_v6' }] } }],
        }])
      }
      if (midCall === 2) {
        return createSseResponse([
          { candidates: [{ content: { role: 'model', parts: [{ text: 'v6 实测成绩单已生成，等待验收。' }] } }] },
          { candidates: [{ finishReason: 'MALFORMED_RESPONSE' }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15, totalTokenCount: 215 } },
        ])
      }
      return sseTextCandidate('v6 实测成绩单完整收尾成功。', { promptTokenCount: 200, candidatesTokenCount: 16, totalTokenCount: 216 })
    })
    const midCore = createHarnessCore({
      model: midProvider.harnessModel,
      compactor: null,
      tools: [{
        name: 'exec_command',
        inputSchema: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
        execute: async (ctx) => {
          executedCommands.push(String(ctx.arguments.cmd))
          return { status: 'completed', content: [{ type: 'text', text: 'waist=87.0cm' }] }
        },
      }],
    })
    const firstTurnEvents = await collectCoreEvents(midCore.runTurn({ sessionId: 'gemini-midstream-malformed-response-checkpoint', message: [{ type: 'text', text: '测量并输出报告' }] }))
    expect(executedCommands).toEqual(['python measure_v6.py'])
    expect(firstTurnEvents.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { status: 'incomplete', reason: 'MALFORMED_RESPONSE', retryable: true } })
    const retryRequestId = (await midCore.getSession('gemini-midstream-malformed-response-checkpoint'))?.turns.at(-1)?.samplingCheckpoint?.requestId
    expect(retryRequestId).toBeTruthy()
    const retryEvents = await collectCoreEvents(midCore.runTurn({ sessionId: 'gemini-midstream-malformed-response-checkpoint', retryOf: retryRequestId!, message: [{ type: 'text', text: '测量并输出报告' }] }))
    expect(executedCommands).toEqual(['python measure_v6.py'])
    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect((await midCore.getSession('gemini-midstream-malformed-response-checkpoint'))?.messages.at(-1)?.content).toEqual([{ type: 'text', text: 'v6 实测成绩单完整收尾成功。' }])
  })

  it('preserves finishMessage on pre-output MALFORMED_FUNCTION_CALL (without usage blocking Core auto-retry) and recovers mid-stream MALFORMED_FUNCTION_CALL in Core even with hosted search enabled', async () => {
    let preOutputAttempt = 0
    const preOutputProvider = generateContentFixture(googleConfig({ apiKey: 'secret-key-9999', model: 'gemini-4-carbon' }), async () => {
      preOutputAttempt += 1
      if (preOutputAttempt <= 2) {
        return createSseResponse([{
          candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'Invalid JSON escape in generate_image args (key=secret-key-9999)' }],
          usageMetadata: { promptTokenCount: 120, totalTokenCount: 120 },
        }])
      }
      return sseTextCandidate('自动重试恢复成功。', { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 129 })
    })
    expect(await collectModelEvents(preOutputProvider.harnessModel.stream(geminiPrompt()))).toEqual([{
      type: 'error',
      code: 'google_malformed_function_call',
      message: 'Google Gemini returned a malformed function call: Invalid JSON escape in generate_image args (key=[REDACTED])',
      retryable: true,
    }])

    const preRetryCore = createHarnessCore({
      model: preOutputProvider.harnessModel,
      compactor: null,
      config: { retry: { maxAttempts: 3, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
    })
    const preRetryEvents = await collectCoreEvents(preRetryCore.runTurn({ sessionId: 'gemini-pre-output-malformed-retry', message: [{ type: 'text', text: '生成角色设定图' }] }))
    expect(preRetryEvents.some((event) => event.type === 'retry_scheduled' && event.code === 'google_malformed_function_call')).toBe(true)
    expect(preRetryEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })

    let streamCallCount = 0
    const executedPrompts: string[] = []
    const midStreamProvider = generateContentFixture(vertexConfig('hbs-test', { model: 'gemini-4-carbon' }), async () => {
      streamCallCount += 1
      if (streamCallCount === 1) {
        return createSseResponse([
          { candidates: [{ content: { role: 'model', parts: [{ text: '已对比三张 v2 立绘，下面直接生成第三轮。' }] } }] },
          { candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'Unterminated string in functionCall' }] },
        ])
      }
      if (streamCallCount === 2) {
        return createSseResponse([{
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'call_gen_v3', name: 'generate_image', args: { prompt: 'Su Wanning v3 portrait' } }, thoughtSignature: 'sig_v3' }] } }],
        }])
      }
      return sseTextCandidate('第三轮校准立绘已全部生成。')
    })
    const core = createHarnessCore({
      model: midStreamProvider.harnessModel,
      compactor: null,
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 2 } },
      tools: [{
        name: 'generate_image',
        inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] },
        execute: async (ctx) => {
          executedPrompts.push(String(ctx.arguments.prompt))
          return { status: 'completed', content: [{ type: 'text', text: '{"ok":true}' }] }
        },
      }],
    })
    const turnEvents = await collectCoreEvents(core.runTurn({
      sessionId: 'gemini-malformed-midstream',
      message: [{ type: 'text', text: '校准三张角色立绘' }],
      hostedTools: [{ capability: 'web.search', profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID }],
    }))
    expect(streamCallCount).toBe(3)
    expect(executedPrompts).toEqual(['Su Wanning v3 portrait'])
    expect(turnEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(turnEvents.at(-1)).not.toHaveProperty('outcome')
    const recoveredSession = await core.getSession('gemini-malformed-midstream')
    expect(recoveredSession?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'tool', 'assistant'])
    expect(recoveredSession?.messages[1]?.content).toEqual([{ type: 'text', text: '已对比三张 v2 立绘，下面直接生成第三轮。' }])
    expect(recoveredSession?.messages.at(-1)?.content).toEqual([{ type: 'text', text: '第三轮校准立绘已全部生成。' }])
  })
})
