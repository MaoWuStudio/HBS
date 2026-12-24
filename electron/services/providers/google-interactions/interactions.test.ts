// SPDX-License-Identifier: MPL-2.0
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import * as journal from '../../harness/runtime-events/diagnostic-journal'
import { describe, expect, it, vi } from 'vitest'
import { createHarnessCore, HarnessAbortError, type HarnessModelMessage } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { GoogleGenerateContentProvider } from '../google-generate-content/provider'
import { clearGeminiUploadedFilesCacheForTesting } from '../google-generate-content/wire-client'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import type { ProviderRequestManifest } from '../protocol/provider-request-manifest'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { type CapturedBody, args, collect, completed, config, created, delta, generate, history, request, sse, start, stop, textOutput, user } from './test-support/interactions-fixture'

describe('Gemini 4 cache writes', () => {
  it('does not count a previous checkpoint twice if an Interactions stream ends without a terminal event', async () => {
    const report = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    let hop = 0
    const provider = new GoogleGenerateContentProvider(config, async () => ++hop === 1
      ? sse([created('first'), ...textOutput('hello'), completed('first', 'requires_continuation', {
          continuation_token: 'cursor', usage: { total_input_tokens: 100, total_cached_tokens: 76, total_output_tokens: 2 },
        })])
      : sse([created('second')]))
    try {
      await collect(provider.harnessModel.stream(request()))
      expect(report.mock.calls.filter(([v]) => v.kind === 'response_receipt')).toEqual([[expect.objectContaining({
        responseStatus: 'incomplete', cacheRead: 76, cacheInput: 100, cacheWriteEvidence: 'missing',
      })]])
    } finally { provider.destroy(); report.mockRestore() }
  })
  it('distinguishes full input and server-anchored deltas on cache receipts without logging their contents', async () => {
    const report = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      let count = 0
      const provider = new GoogleGenerateContentProvider({ ...config, geminiCacheWritesEnabled: false }, async () => {
        const id = 'private-id-' + ++count
        return sse([created(id), ...textOutput(id), completed(id, 'completed', {
          usage: { total_input_tokens: 5000, total_cached_tokens: count === 1 ? 0 : 4500, total_output_tokens: 1 },
        })])
      })
      const first = request()
      const events = await collect(provider.harnessModel.stream(first))
      await collect(provider.harnessModel.stream(request({ turnId: 'next', messages: [...history(first.messages, events), user('private-text')] })))
      const receipts = report.mock.calls.map(([r]) => r).filter(r => r.kind === 'response_receipt')
      expect(receipts).toMatchObject([
        { responseMode: 'full', cacheRead: 0, geminiWriteMode: 'off', cacheWriteEvidence: 'missing' },
        { responseMode: 'delta', cacheRead: 4500, cacheInput: 5000, geminiWriteMode: 'off', cacheWriteEvidence: 'missing' },
      ])
      expect(JSON.stringify(receipts)).not.toContain('private-')
    } finally { report.mockRestore() }
  })

  it.each([undefined, true, false])('preserves the %s preference across checkpoints and follow-ups', async enabled => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, geminiCacheWritesEnabled: enabled }, async (_url, init) => {
      bodies.push(await new Response(init?.body).json())
      const id = 'i' + bodies.length
      return sse([created(id), ...textOutput(id), bodies.length === 1
        ? completed(id, 'requires_continuation', { continuation_token: 'cursor' })
        : completed(id, 'completed')])
    })
    const first = request()
    const events = await collect(provider.harnessModel.stream(first))
    provider.harnessModel.releaseTurn?.('s', 't')
    await collect(provider.harnessModel.stream(request({ turnId: 'next', messages: [...history(first.messages, events), user('again')] })))
    expect(bodies).toHaveLength(3)
    expect(bodies[1]).toMatchObject({ previous_interaction_id: 'i1', continuation_token: 'cursor' })
    expect(bodies[2]).toMatchObject({ previous_interaction_id: 'i2' })
    for (const body of bodies) {
      expect(body).not.toHaveProperty('generation_config.max_output_tokens')
      if (enabled === false) expect(body).toMatchObject({ cache_control: { mode: 'off' } })
      else expect(body).not.toHaveProperty('cache_control')
      expect(body).not.toHaveProperty('cacheControl')
    }
  })

  it.each([
    [{ store: false }, true],
    [{ requestMode: 'non_streaming' as const }, true],
    [{ store: false, geminiCacheWritesEnabled: true }, false],
    [{ model: 'gemini-3.1-pro-preview' }, false],
    [{ provider: 'google-vertex', model: 'gemini-4-hydrogen', baseUrl: googleVertexBaseUrl('example') }, false],
    [{ provider: 'custom', baseUrl: 'https://example.org/v1beta' }, false],
    [{ baseUrl: 'https://example.org/v1beta' }, false],
  ] as const)('uses the REST spelling only for supported GenerateContent requests %j', async (override, off) => {
    const bodies: unknown[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, geminiCacheWritesEnabled: false, ...override }, async (url, init) => {
      bodies.push(await new Response(init?.body).json())
      if (String(url).endsWith('/interactions')) return sse([created('i'), ...textOutput('ok'), completed('i', 'completed')])
      return String(url).endsWith(':generateContent') ? Response.json(generate) : sse([generate])
    })
    await collect(provider.harnessModel.stream(request()))
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).not.toHaveProperty('cache_control')
    if (off) expect(bodies[0]).toMatchObject({ cacheControl: { mode: 'OFF' } })
    else expect(bodies[0]).not.toHaveProperty('cacheControl')
  })
})

describe('Google GenerateContent tool identity', () => {
  it.each(['google', 'google-vertex'])('withholds a %s batch when a completed native ID repeats', async providerName => {
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'ok' }] }))
    const part = (q: string) => ({ functionCall: { id: 'duplicate', name: 'lookup', args: { q } } })
    const transport = vi.fn(async () => transport.mock.calls.length === 1 ? sse([
      { candidates: [{ content: { parts: [part('first')] } }] },
      { candidates: [{ finishReason: 'STOP', content: { parts: [part('second')] } }] },
    ]) : sse([generate]))
    const provider = new GoogleGenerateContentProvider({ ...config, provider: providerName, store: false,
      ...(providerName === 'google-vertex' && { baseUrl: googleVertexBaseUrl('test') }) }, transport)
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null,
      tools: [{ ...request().tools[0]!, execute }] })
    try {
      const events = await collect(core.runTurn({ sessionId: 's', message: user('go').content }))
      expect(execute).not.toHaveBeenCalled()
      expect(events.some(event => event.type === 'tool_call')).toBe(false)
      expect(transport).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })
})

describe('AI Studio Interactions', () => {
  it.each(['empty', 'google_search_call', 'processing_call', 'continuation', 'generate-continuation', 'cancel'])(
    'distinguishes idle timeouts from cancellation after %s', async scenario => {
      vi.useFakeTimers()
      const cancel = new AbortController()
      const vertex = scenario === 'processing_call' || scenario === 'continuation'
      const generateContent = scenario === 'generate-continuation'
      const continuation = scenario === 'continuation' || generateContent
      let calls = 0
      let signal: AbortSignal | undefined
      const provider = new GoogleGenerateContentProvider({ ...config, streamIdleTimeoutMs: 1000, store: !generateContent,
        ...(vertex && { provider: 'google-vertex', baseUrl: googleVertexBaseUrl('test') }) }, async (url, init) => {
        expect(String(url)).toMatch(generateContent ? /:streamGenerateContent/u : /\/interactions$/u)
        signal = init?.signal ?? undefined
        if (++calls === 1 && continuation) {
          if (generateContent) return sse([{
            candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'cursor', content: { parts: [{ text: 'first' }] } }],
            usageMetadata: { promptTokenCount: 20, cachedContentTokenCount: 15 },
          }])
          return sse([created('a'), completed('a', 'requires_continuation', {
            continuation_token: 'cursor', usage: { total_input_tokens: 20, total_cached_tokens: 15 },
          })])
        }
        const frames = scenario === 'empty' || continuation ? [] : [
          created('b'), start(0, scenario === 'processing_call' ? { type: scenario, id: 'proc' }
            : { type: 'google_search_call', arguments: { queries: ['test'] } }),
        ]
        return new Response(new ReadableStream({
          start(controller) {
            for (const frame of frames) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
            signal?.addEventListener('abort', () => controller.close(), { once: true })
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      })
      try {
        const pending = collect(provider.harnessModel.stream(request({ signal: cancel.signal,
          ...(scenario === 'google_search_call' || scenario === 'cancel'
            ? { hostedTools: [{ profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID, capability: 'web.search' as const }] } : {}),
        })))
        const result = pending.catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(0)
        if (scenario === 'cancel') cancel.abort()
        await vi.advanceTimersByTimeAsync(1000)
        expect(signal?.aborted).toBe(true)
        expect(calls).toBe(continuation ? 2 : 1)
        if (scenario === 'cancel') {
          expect(await result).toBeInstanceOf(HarnessAbortError)
          return
        }
        const events = await pending
        expect(events.at(-1)).toMatchObject({ type: 'error', code: 'google_stream_idle_timeout', retryable: scenario === 'empty' })
        if (scenario === 'google_search_call') expect(events.filter(e => e.type === 'provider_activity').at(-1)?.activity.status).toBe('incomplete')
        if (continuation) expect(events.filter(e => e.type === 'usage').at(-1)).toMatchObject({
          final: false, usage: { inputTokens: 20, cachedInputTokens: 15 },
        })
      } finally {
        provider.destroy()
        vi.useRealTimers()
      }
    },
  )

  it.each(['google', 'google-vertex'])('recovers a confirmed output limit once through Core on %s', async providerName => {
    const bodies: Record<string, unknown>[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, provider: providerName, maxTokens: 5,
      ...(providerName === 'google-vertex' && { baseUrl: googleVertexBaseUrl('test') }) }, async (url, init) => {
      expect(String(url)).toMatch(/\/interactions$/u)
      bodies.push(await new Response(init?.body).json())
      return bodies.length === 1
        ? sse([created('i'), ...textOutput('first'), completed('i', 'incomplete', {
          continuation_token: 'budget', usage: { total_output_tokens: 5 },
        })])
        : sse([created('next'), ...textOutput('last'), completed('next', 'completed')])
    })
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null, config: { toolLoop: { maxTruncatedToolCallRecoveries: 1 } } })
    try {
      const events = await collect(core.runTurn({ sessionId: 's', message: user('go').content }))
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(bodies).toHaveLength(2)
      for (const body of bodies) expect(body).toMatchObject({ generation_config: { max_output_tokens: 5 } })
      expect(bodies[1]).not.toHaveProperty('continuation_token')
    } finally { provider.destroy() }
  })

  it.each(['unknown', 'remote', 'tool', 'legacy', 'missing_checkpoint'])('guards incomplete generation recovery for %s', async mode => {
    const provider = new GoogleGenerateContentProvider({ ...config, model: mode === 'legacy' ? 'gemini-3.5-flash' : config.model },
      async () => sse([created('i'), ...(mode === 'remote' ? [start(0, { type: 'processing_call', id: 'proc' })]
        : mode === 'tool' ? args('a').slice(0, 2) : textOutput('first')),
      completed('i', mode === 'missing_checkpoint' ? 'requires_continuation' : 'incomplete',
        mode === 'unknown' ? {} : { usage: { total_output_tokens: 5 } })]))
    try {
      const events = await collect(provider.harnessModel.stream(request({ maxOutputTokens: 5 })))
      expect(events.some(e => e.type === 'tool_call')).toBe(false)
      expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete', outcome: {
        reason: mode === 'missing_checkpoint' ? 'requires_continuation' : mode === 'unknown' || mode === 'legacy' ? 'incomplete' : 'max_tokens',
        ...(mode === 'remote' ? { retryable: false } : {}),
      } })
    } finally { provider.destroy() }
  })

  it.each(['eof', 'error', 'complete', 'checkpoint'])('keeps exactly one cumulative usage snapshot on %s', async mode => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider(config, async () => {
      if (mode === 'checkpoint' && ++hop === 1) return sse([created('p'), completed('p', 'requires_continuation', {
        continuation_token: 'p', usage: { total_input_tokens: 100, total_cached_tokens: 80, total_output_tokens: 2, total_tokens: 102 },
      })])
      const chunk = (n: number) => ({ ...delta(0, { type: 'text', text: 'ok' }), metadata: {
        total_usage: { total_input_tokens: 1000, total_cached_tokens: 900, total_output_tokens: n,
          ...(mode === 'complete' ? { total_tokens: 1000 + n } : {}) },
      } })
      return sse([created('i'), start(0, { type: 'model_output' }), chunk(1), chunk(2),
        ...(mode === 'complete' ? [stop(0), completed('i', 'completed', { usage: { total_output_tokens: 3, total_cached_tokens: 950 } })]
          : mode === 'error' ? [{ event_type: 'error', error: { code: 429, message: 'Busy' } }] : [])])
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      const snapshots = events.filter(e => e.type === 'usage')
      expect(snapshots).toMatchObject([{ final: mode === 'complete', usage: {
        inputTokens: mode === 'checkpoint' ? 1100 : 1000,
        outputTokens: mode === 'checkpoint' ? 4 : mode === 'complete' ? 3 : 2,
        cachedInputTokens: mode === 'checkpoint' ? 980 : mode === 'complete' ? 950 : 900,
      } }])
      expect(snapshots[0]!.usage).not.toHaveProperty('totalTokens')
      expect(events.at(-1)).toMatchObject(mode === 'error' ? { type: 'error' }
        : { type: 'done', finishReason: mode === 'complete' ? 'stop' : 'early_eof' })
    } finally { provider.destroy() }
  })

  it.each([
    ['missing step.stop', [created('i'), ...args('a').slice(0, -1), completed('i', 'requires_action')]],
    ['wrong status', [created('i'), ...args('a'), completed('i', 'completed')]],
    ['missing creation', [...args('a'), completed('i', 'requires_action')]],
    ['null arguments', [created('i'), start(0, { type: 'function_call', id: 'a', name: 'lookup', arguments: null }), stop(0), completed('i', 'requires_action')]],
    ['absent arguments', [created('i'), start(0, { type: 'function_call', id: 'a', name: 'lookup' }), stop(0), completed('i', 'requires_action')]],
    ['conflicting arguments', [created('i'), start(0, { type: 'function_call', id: 'a', name: 'lookup', arguments: { q: 'first' } }),
      delta(0, { type: 'arguments_delta', arguments: '{"q":"other"}' }), stop(0), completed('i', 'requires_action')]],
    ['mismatched delta', [created('i'), ...args('a').slice(0, -1), delta(0, { type: 'thought_summary', content: { type: 'text', text: 'plan' } }),
      stop(0), completed('i', 'requires_action')]],
    ['unfinished adjacent step', [created('i'), ...args('a'), start(1, { type: 'thought' }), completed('i', 'requires_action')]],
    ['late creation', [...args('a'), created('i'), completed('i', 'requires_action')]],
    ['invalid peer arguments', [created('i'), ...args('a'), start(1, { type: 'function_call', id: 'b', name: 'lookup' }),
      delta(1, { type: 'arguments_delta', arguments: '{"q":' }), stop(1), completed('i', 'requires_action')]],
    ['mismatched terminal', [created('i'), ...args('a'), completed('other', 'requires_action')]],
    ['mismatched status', [created('i'), ...args('a'), { event_type: 'interaction.status_update', interaction_id: 'other' }, completed('i', 'requires_action')]],
    ['another creation', [created('i'), ...args('a'), created('j'), completed('j', 'requires_action')]],
    ['unclosed peer', [created('i'), ...args('a'), start(1, { type: 'function_call', id: 'b', name: 'lookup' }), completed('i', 'requires_action')]],
  ] as const)('never runs a host tool with %s', async (_, frames) => {
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'result' }] }))
    const fetch = vi.fn(async () => fetch.mock.calls.length === 1
      ? sse([...frames]) : sse([created('next'), ...textOutput('ok'), completed('next', 'completed')]))
    const provider = new GoogleGenerateContentProvider(config, fetch)
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, execute }] })
    try {
      const events = await collect(core.runTurn({ sessionId: 's', message: [{ type: 'text', text: 'test' }] }))
      expect(execute).not.toHaveBeenCalled()
      expect(events.some(event => event.type === 'tool_call')).toBe(false)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally { provider.destroy() }
  })

  it.each([
    [400, 'Invalid value for max_output_tokens'],
    [400, 'Invalid argument: tool schema contains an unsupported keyword'],
    [400, 'Invalid value for generation_config.thinking_level in Interactions'],
    [404, 'Model gemini-custom not found'],
    [400, 'Unsupported Interactions parameter: thinking_level'],
    [501, 'Feature not implemented for this model'],
  ] as const)('preserves HTTP %i %s without switching protocols or poisoning later requests', async (status, message) => {
    const paths: string[] = []
    const provider = new GoogleGenerateContentProvider(config, async url => {
      paths.push(new URL(String(url)).pathname)
      return paths.length === 1 ? Response.json({ error: { message } }, { status })
        : sse([created('next'), ...textOutput('ok'), completed('next', 'completed')])
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'google_http_' + status, message })
      await collect(provider.harnessModel.stream(request()))
      expect(paths).toEqual(['/v1beta/interactions', '/v1beta/interactions'])
    } finally { provider.destroy() }
  })

  it.each(['processing_call', 'processing_result', 'google_search_result'] as const)(
    'blocks fallback and preserves rate-limit evidence after %s even without visible text', async type => {
      for (const code of [400, 429]) {
        const fetch = vi.fn(async () => sse([created('i'), start(0, { type, id: 'p', call_id: 'c' }), stop(0),
          { event_type: 'error', error: { code, message: code === 400 ? 'Interactions API is not supported' : 'Resource exhausted',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] } }]))
        const provider = new GoogleGenerateContentProvider(config, fetch)
        try {
          const events = await collect(provider.harnessModel.stream(request()))
          expect(fetch).toHaveBeenCalledTimes(1)
          const error = events.at(-1)!
          expect(error).toMatchObject({ type: 'error', code: 'google_http_' + code, retryable: false })
          expect(readProviderRequestFailure(error)).toMatchObject({ status: code, activityObserved: true,
            ...(code === 429 ? { retryAfterMs: 12_000, kind: 'rate_limit' } : {}) })
        } finally { provider.destroy() }
      }
    })

  it('associates thought signatures only with the first parallel call on GenerateContent fallback', async () => {
    const bodies: Array<{ contents?: Array<{ role: string; parts: unknown[] }> }> = []
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      bodies.push(await new Response(init?.body).json())
      if (bodies.length === 1) return sse([created('i'), start(0, { type: 'thought', signature: 'real',
        summary: [{ type: 'text', text: 'plan' }] }), stop(0),
      start(1, { type: 'function_call', id: 'a', name: 'lookup', arguments: { q: 'a' } }), stop(1),
      start(2, { type: 'function_call', id: 'b', name: 'lookup', arguments: { q: 'b' } }), stop(2), completed('i', 'requires_action')])
      if (String(url).endsWith('/interactions')) return new Response('unknown previous_interaction_id', { status: 404 })
      return sse([generate])
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      await collect(provider.harnessModel.stream(request({ messages: history(request().messages, events) })))
      expect(bodies.at(-1)?.contents?.find(entry => entry.role === 'model')?.parts).toEqual([
        { thought: true, text: 'plan' },
        { thoughtSignature: 'real', functionCall: { id: 'a', name: 'lookup', args: { q: 'a' } } },
        { functionCall: { id: 'b', name: 'lookup', args: { q: 'b' } } },
      ])
    } finally { provider.destroy() }
  })

  it.each([true, false])('reports search is_error=%s separately from answer completion and passes through suggestions', async failed => {
    const html = '<div>Google Search</div>'
    const provider = new GoogleGenerateContentProvider(config, async () => sse([
      created('i'), start(0, { type: 'google_search_call', id: 'g' }), stop(0),
      start(1, { type: 'google_search_result', call_id: 'g' }),
      delta(1, { type: 'google_search_result', result: [{ search_suggestions: html }], is_error: failed }), stop(1),
      start(2, { type: 'model_output', content: [{ type: 'text', text: 'answer' }] }), stop(2), completed('i', 'completed'),
    ]))
    try {
      const events = await collect(provider.harnessModel.stream(request({ hostedTools: [{ capability: 'web.search', profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }] })))
      expect(events.filter(e => e.type === 'provider_activity').at(-1)?.activity.status).toBe(failed ? 'failed' : 'completed')
      const metadata = events.find(e => e.type === 'metadata')?.metadata
      expect(metadata?.providerHostedActivityCounts).toMatchObject({ failed: +failed, completed: +!failed })
      expect(metadata?.providerWebCitations).toEqual(expect.objectContaining({ citations: [] }))
      if (failed) expect(metadata?.providerWebCitations).not.toHaveProperty('googleSearchSuggestions')
      else expect(metadata?.providerWebCitations).toHaveProperty('googleSearchSuggestions', [html])
      expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'complete' })
    } finally { provider.destroy() }
  })

  it('preserves source offsets and audio-only video analysis in a native media_read tool result', async () => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
      bodies.push(await new Response(init!.body).json())
      return bodies.length === 1
        ? sse([created('one'), start(0, { type: 'function_call', name: 'media_read', id: 'r1', arguments: { path: 'sample.mp4' } }), stop(0), completed('one', 'requires_action')])
        : sse([created('two'), ...textOutput('ok'), completed('two', 'completed')])
    })
    try {
      const first = request({ tools: [{ name: 'media_read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }] })
      const events = await collect(provider.harnessModel.stream(first))
      const messages = history(first.messages, events)
      const tool = messages.pop()!
      const uri = 'https://generativelanguage.googleapis.com/v1beta/files/sample'
      const next = await collect(provider.harnessModel.stream({ ...first, messages: [...messages, {
        ...tool, content: [...tool.content, {
          type: 'file', name: 'sample.mp4', source: { type: 'url', mediaType: 'video/mp4', url: uri },
          slice: { video: { startOffsetSeconds: 12.1250625, endOffsetSeconds: 18, contentLayers: ['audio'] } },
        }],
      }] }))
      expect([...events, ...next].filter(event => event.type === 'error')).toEqual([])
      expect(bodies[1]?.input.at(-1)).toMatchObject({
        type: 'function_result', call_id: 'r1', name: 'media_read',
        result: [{ type: 'text', text: 'done' }, { type: 'video', uri, processing: {
          type: 'static', start_offset: '12.1250625s', end_offset: '18s', content_layers: ['audio'],
        } }],
      })
    } finally { provider.destroy() }
  })

  it('streams exact argument fragments, sends only adjacent results and steering, and releases the cursor', async () => {
    const bodies: CapturedBody[] = []
    const manifests: ProviderRequestManifest[] = []
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
      const headers = new Headers(init?.headers)
      expect(headers.get('x-goog-api-key')).toBe('test-key')
      expect(headers.get('api-revision')).toBe('2026-05-20')
      expect(headers.get('accept')).toBe('text/event-stream')
      bodies.push(await new Response(init?.body).json())
      const n = bodies.length
      return sse([created('interaction-' + n), ...args('call-' + n), completed('interaction-' + n, 'requires_action', {
        usage: { total_input_tokens: 210, total_cached_tokens: 190, total_output_tokens: 8, total_thought_tokens: 2, total_tokens: 220 },
      })])
    })
    const provider = new GoogleGenerateContentProvider(config, fetch)
    const first = request({ reasoning: { enabled: true, effort: 'high', summary: 'auto' }, maxOutputTokens: 400,
      messages: [user('long history '.repeat(3000))] })
    const unobserve = observeProviderRequestManifests(first.cacheHint, m => manifests.push(m))
    try {
      const events = await collect(provider.harnessModel.stream(first))
      expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta)).toEqual(['', '{"q":', ' "北京"}'])
      expect(events.find(e => e.type === 'tool_call')?.call).toMatchObject({ argumentsJson: '{"q": "北京"}', arguments: { q: '北京' } })
      expect(events.find(e => e.type === 'usage')).toMatchObject({ final: true, usage: { inputTokens: 210, cachedInputTokens: 190, outputTokens: 10, reasoningOutputTokens: 2 } })
      expect(bodies[0]).toMatchObject({ model: config.model, stream: true, store: true, system_instruction: 'Use tools.',
        generation_config: { thinking_level: 'high', thinking_summaries: 'auto', max_output_tokens: 400 },
        tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }], input: [{ type: 'user_input' }] })
      const second = { ...first, messages: [...history(first.messages, events), user('steer')] }
      const next = await collect(provider.harnessModel.stream(second))
      expect(bodies[1]).toMatchObject({ previous_interaction_id: 'interaction-1' })
      expect(bodies[1]!.input).toEqual([{ type: 'function_result', call_id: 'call-1', name: 'lookup', result: [{ type: 'text', text: 'done' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'steer' }] }])
      expect(Buffer.byteLength(JSON.stringify(bodies[1]))).toBeLessThan(2048)
      expect(manifests[1]).toMatchObject({ protocol: 'google-interactions', messageCount: 2 })
      expect(manifests[1]!.continuationHistory?.messageSignatures.slice(0, 1)).toEqual(manifests[0]!.messageSignatures)
      expect(manifests[1]!.continuationHistory?.messageSignatures.map(s => s.role)).toEqual(
        ['user_input', 'function_call', 'function_result', 'user_input'],
      )
      expect(manifests[1]!.promptTokenEstimate.promptTokens).toBeGreaterThan(8_000)
      const third = { ...first, messages: history(second.messages, next) }
      const more = await collect(provider.harnessModel.stream(third))
      expect(bodies[2]!.previous_interaction_id).toBe('interaction-2')
      provider.harnessModel.releaseTurn?.('s', 't')
      await collect(provider.harnessModel.stream({ ...first, messages: history(third.messages, more) }))
      expect(bodies[3]!.previous_interaction_id).toBeUndefined()
      expect(bodies[3]!.input.filter((s: {type: string}) => s.type === 'function_call')).toHaveLength(3)
    } finally { unobserve(); provider.destroy() }
  })

  it('delivers parallel tool progress while the next upstream frame is still unavailable', async () => {
    let feed!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new ReadableStream<Uint8Array>({ start(controller) { feed = controller } })
    const push = (frame: object) => feed.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
    const provider = new GoogleGenerateContentProvider(config, async () => new Response(upstream))
    const iterator = provider.harnessModel.stream(request())[Symbol.asyncIterator]()
    try {
      push(created('live'))
      for (const [index, id] of ['a', 'b'].entries()) {
        push(start(index, { type: 'function_call', name: 'lookup', id }))
        expect((await iterator.next()).value).toMatchObject({ type: 'tool_call_delta', callId: id, argumentsDelta: '' })
      }
      for (const [index, id] of [[1, 'b'], [0, 'a']] as const) {
        push(delta(index, { type: 'arguments_delta', arguments: '{"q":"' + id + '"}' }))
        expect((await iterator.next()).value).toMatchObject({ type: 'tool_call_delta', callId: id, argumentsDelta: '{"q":"' + id + '"}' })
        push(stop(index))
      }
      push(completed('live', 'requires_action'))
      feed.close()
      const tail = await collect({ [Symbol.asyncIterator]: () => iterator })
      expect(tail.filter(e => e.type === 'tool_call').map(e => e.call.arguments)).toEqual([{ q: 'a' }, { q: 'b' }])
    } finally { await iterator.return?.(); provider.destroy() }
  })

  it('keeps an open argument step across an upstream decoding checkpoint', async () => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider(config, async () => ++hop === 1
      ? sse([created('first'), start(0, { type: 'function_call', name: 'lookup', id: 'a' }),
        delta(0, { type: 'arguments_delta', arguments: '{"q":' }), completed('first', 'requires_continuation', { continuation_token: 'checkpoint' })])
      : sse([created('second'), delta(0, { type: 'arguments_delta', arguments: '"next"}' }), stop(0), completed('second', 'requires_action')]))
    const events = await collect(provider.harnessModel.stream(request()))
    expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta).join('')).toBe('{"q":"next"}')
    expect(events.filter(e => e.type === 'tool_call').map(e => e.call.arguments)).toEqual([{ q: 'next' }])
    provider.destroy()
  })

  it.each(['failed', 'incomplete', 'early_eof', 'requires_continuation'])('withholds tool execution on %s', async status => {
    const provider = new GoogleGenerateContentProvider(config, async () => sse([
      created('i'), ...args('a'), ...(status === 'early_eof' ? [] : [completed('i', status)]),
    ]))
    const events = await collect(provider.harnessModel.stream(request()))
    expect(events.some(e => e.type === 'tool_call' || e.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject(status !== 'failed'
      ? { type: 'done', nextAction: 'incomplete' } : { type: 'error' })
    provider.destroy()
  })

  it.each(['edit', 'system', 'model', 'turn', 'session', 'credential', 'assistant', 'context'])('replays full history after a %s change', async change => {
    const bodies: Array<Partial<CapturedBody> & { contents?: unknown[] }> = []
    const routes: string[] = []
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      const path = new URL(String(url)).pathname
      routes.push(path)
      bodies.push(await new Response(init?.body).json())
      if (!path.endsWith('/interactions')) return sse([generate])
      return sse([created('i'), ...args('a' + bodies.length), completed('i', 'requires_action')])
    })
    const first = request()
    const messages = history(first.messages, await collect(provider.harnessModel.stream(first)))
    const second = { ...first, messages }
    if (change === 'edit') messages[0] = user('edited')
    if (change === 'assistant') messages[1] = { ...messages[1]!, content: [{ type: 'text', text: 'modified' }] }
    if (change === 'system') second.systemPrompt = 'different'
    if (change === 'context') second.context = [{ content: [{ type: 'text', text: 'different' }] }]
    if (change === 'model') second.modelId = 'gemini-4-hydrogen'
    if (change === 'turn') second.turnId = 'new'
    if (change === 'session') second.sessionId = 'other'
    if (change === 'credential') provider.updateConfig({ apiKey: 'other' })
    await collect(provider.harnessModel.stream(second))
    expect(bodies[1]).not.toHaveProperty('previous_interaction_id')
    if (change === 'model' || change === 'credential' || change === 'assistant') {
      // Invalidating the scoped Interactions continuation leaves an unsigned historical
      // function_call, which must replay via GenerateContent with skip_thought_signature_validator.
      expect(routes[1]).toContain(':streamGenerateContent')
      expect(bodies[1]!.contents!.length).toBeGreaterThan(2)
    } else {
      expect(routes[1]).toBe('/v1beta/interactions')
      expect(bodies[1]!.input!.length).toBeGreaterThan(2)
    }
    provider.destroy()
  })

  it.each([
    'Invalid max_output_tokens when previous_interaction_id is set',
    'The previous_interaction_id request contains an unknown field',
  ])('keeps a parameter error that mentions a valid cursor: %s', async message => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider(config, async (_, init) => {
      bodies.push(await new Response(init?.body).json())
      return bodies.length === 1 ? sse([created('i'), ...args('a'), completed('i', 'requires_action')])
        : Response.json({ error: { message } }, { status: 400 })
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      const result = await collect(provider.harnessModel.stream(request({ messages: history(request().messages, events) })))
      expect(bodies[1]?.previous_interaction_id).toBe('i')
      expect(bodies).toHaveLength(2)
      expect(result.at(-1)).toMatchObject({ type: 'error', code: 'google_http_400', message })
    } finally { provider.destroy() }
  })

  it.each([400, 404, 'not_found'] as const)('falls back before output on %s without duplicating a host tool', async status => {
    const routes: string[] = []
    const bodies: unknown[] = []
    let calls = 0
    const provider = new GoogleGenerateContentProvider({ ...config, geminiCacheWritesEnabled: false }, async (url, init) => {
      bodies.push(await new Response(init?.body).json())
      routes.push(new URL(String(url)).pathname)
      if (routes.length === 1) return sse([created('i'), ...args('a'), completed('i', 'requires_action')])
      if (routes.at(-1)?.endsWith('/interactions')) return typeof status === 'string'
        ? sse([{ event_type: 'error', error: { code: status, message: 'unknown previous_interaction_id' } }])
        : new Response('unknown previous_interaction_id', { status })
      return sse([generate])
    })
    const core = createHarnessCore({ model: provider.harnessModel, compactor: null, tools: [{ name: 'lookup', inputSchema: {
      type: 'object', properties: { q: { type: 'string' } } }, execute: async () => {
        calls++
        return { status: 'completed', content: [{ type: 'text', text: 'result' }] }
      } }] })
    const events = await collect(core.runTurn({ sessionId: 's', message: [{ type: 'text', text: 'hello' }] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(calls).toBe(1)
    expect(routes).toEqual(['/v1beta/interactions', '/v1beta/interactions', '/v1beta/models/gemini-4-carbon:streamGenerateContent'])
    expect(bodies).toMatchObject([
      { cache_control: { mode: 'off' } }, { cache_control: { mode: 'off' } }, { cacheControl: { mode: 'OFF' } },
    ])
    provider.destroy()
  })

  it('keeps public call IDs distinct when the server reuses a wire ID across interactions', async () => {
    let attempt = 0
    const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
      const body = await new Response(init?.body).json()
      if (attempt++) {
        expect(body.previous_interaction_id).toBe('id-' + (attempt - 1))
        expect(body.input[0].call_id).toBe('reused')
      }
      return sse([created('id-' + attempt), ...args('reused'), completed('id-' + attempt, 'requires_action')])
    })
    const first = request()
    let messages = [...first.messages]
    const ids = new Set<string>()
    for (let i = 0; i < 3; i++) {
      const events = await collect(provider.harnessModel.stream({ ...first, messages }))
      ids.add(events.find(e => e.type === 'tool_call')!.call.id)
      messages = history(messages, events)
    }
    expect(ids.size).toBe(3)
    provider.destroy()
  })

  it.each(['text', 'arguments'])('does not replay after the first %s output', async mode => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => sse([
      created('i'), ...(mode === 'text' ? textOutput('partial') : args('a')),
      { event_type: 'error', error: { code: 400, message: 'schema rejected test-key' } },
    ]))
    const provider = new GoogleGenerateContentProvider(config, fetch)
    const events = await collect(provider.harnessModel.stream(request()))
    expect(fetch).toHaveBeenCalledOnce()
    expect(events.at(-1)).toMatchObject({ type: 'error', message: 'schema rejected [REDACTED]' })
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    provider.destroy()
  })

  it('inlines a fresh 300 KB tool image on a delta without changing its resolution or the next cursor', async () => {
    clearGeminiUploadedFilesCacheForTesting()
    const data = Buffer.alloc(300_000, 17).toString('base64')
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      expect(String(url)).not.toContain('/upload/')
      bodies.push(await new Response(init?.body).json())
      const id = String(bodies.length)
      return sse([created(id), ...args('call-' + id), completed(id, 'requires_action')])
    })
    try {
      const first = request()
      const messages = history(first.messages, await collect(provider.harnessModel.stream(first)))
      messages[2] = { ...messages[2]!, content: [{ type: 'image', detail: 'original', source: { type: 'base64', mediaType: 'image/jpeg', data } }] }
      const next = history(messages, await collect(provider.harnessModel.stream({ ...first, messages })))
      await collect(provider.harnessModel.stream({ ...first, messages: next }))
      expect(bodies[1]).toMatchObject({ previous_interaction_id: '1',
        input: [{ type: 'function_result', result: [{ data, mime_type: 'image/jpeg', resolution: 'ultra_high' }] }] })
      expect(bodies[2]).toMatchObject({ previous_interaction_id: '2' })
    } finally { provider.destroy() }
  })

  it('uses original Files API bytes and preserves image resolution in first-hop and tool-result steps', async () => {
    clearGeminiUploadedFilesCacheForTesting()
    const bytes = Buffer.alloc(300_000, 11)
    const image = { type: 'image' as const, source: { type: 'base64' as const, data: bytes.toString('base64'), mediaType: 'image/png' }, detail: 'original' as const }
    const uri = 'https://generativelanguage.googleapis.com/v1beta/files/image'
    const bodies: CapturedBody[] = []
    let uploads = 0
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      if (String(url).includes('/upload/')) return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finalize' } })
      if (String(url).endsWith('/finalize')) {
        expect(Buffer.from(init!.body as Uint8Array).equals(bytes)).toBe(true)
        uploads++
        return Response.json({ file: { uri } })
      }
      bodies.push(await new Response(init?.body).json())
      return sse([created('i'), ...args('a' + bodies.length), completed('i', 'requires_action')])
    })
    const first = request({ messages: [{ role: 'user', content: [image] }] })
    const messages = history(first.messages, await collect(provider.harnessModel.stream(first)))
    messages[2] = { ...messages[2]!, content: [image] }
    await collect(provider.harnessModel.stream({ ...first, messages }))
    const projected = { type: 'image', uri, mime_type: 'image/png', resolution: 'ultra_high' }
    expect(bodies[0]!.input[0]!.content).toEqual([projected])
    expect(bodies[1]!.input).toEqual([{ type: 'function_result', call_id: 'a1', name: 'lookup', result: [projected] }])
    expect(uploads).toBe(1)
    provider.destroy()
  })

  it.each(['interactions', 'generateContent'])('uploads only the newest small images that exceed the %s full payload budget', async protocol => {
    clearGeminiUploadedFilesCacheForTesting()
    let startUploads!: () => void
    const gate = new Promise<void>(resolve => { startUploads = resolve })
    const parts = Array.from({ length: 205 }, (_, i) => ({ type: 'image' as const,
      source: { type: 'base64' as const, data: Buffer.alloc(24 * 1024, i).toString('base64'), mediaType: 'image/png' } }))
    let active = 0, peak = 0, uploads = 0
    const sent: Array<Array<{ uri?: string; fileData?: { fileUri: string } }>> = []
    const provider = new GoogleGenerateContentProvider({ ...config, store: protocol === 'interactions' }, async (url, init) => {
      if (String(url).includes('/upload/')) return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finish' } })
      if (String(url).endsWith('/finish')) {
        active++
        peak = Math.max(peak, active)
        if (active === 4) startUploads()
        await gate
        uploads++
        active--
        return Response.json({ file: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/' + (init!.body as Uint8Array)[0] } })
      }
      const body = await new Response(init?.body).json()
      sent.push(protocol === 'interactions' ? body.input[0].content : body.contents[0].parts)
      return protocol === 'interactions' ? sse([created('i'), ...textOutput('ok'), completed('i', 'completed')]) : sse([generate])
    })
    for (const turnId of ['one', 'two']) {
      const events = await collect(provider.harnessModel.stream(request({ turnId, messages: [{ role: 'user', content: parts }] })))
      expect(events.at(-1)?.type).toBe('done')
    }
    expect(peak).toBe(4)
    const inlineCount = Math.floor(4 * 1024 / 24)
    expect(uploads).toBe(parts.length - inlineCount)
    expect(sent[0]?.map(part => !!(part.uri ?? part.fileData?.fileUri))).toEqual(parts.map((_, i) => i >= inlineCount))
    expect(sent[0]).toEqual(sent[1])
    provider.destroy()
  })

  it('budgets only the sent delta and keeps older inline occurrences after a duplicate is uploaded', async () => {
    clearGeminiUploadedFilesCacheForTesting()
    const image = (byte: number) => ({ type: 'image' as const, source: {
      type: 'base64' as const, data: Buffer.alloc(256 * 1024, byte).toString('base64'), mediaType: 'image/png',
    } })
    const bodies: Array<{ previous_interaction_id?: string; input: Array<{ result?: Array<{ uri?: string }> }> }> = []
    let uploads = 0
    const uri = 'https://generativelanguage.googleapis.com/v1beta/files/same-image'
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      if (String(url).includes('/upload/')) return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finish' } })
      if (String(url).endsWith('/finish')) {
        uploads++
        return Response.json({ file: { uri } })
      }
      bodies.push(await new Response(init?.body).json())
      const id = String(bodies.length)
      return sse([created(id), ...args('call-' + id), completed(id, 'requires_action')])
    })
    const firstImage = image(1)
    const initial = [firstImage, ...Array.from({ length: 8 }, (_, i) => image(i + 2))]
    let messages: HarnessModelMessage[] = [{ role: 'user', content: initial }]
    try {
      let events = await collect(provider.harnessModel.stream(request({ messages })))
      for (const [i, batch] of [
        Array.from({ length: 8 }, (_, n) => image(10 + n)),
        [...Array.from({ length: 16 }, (_, n) => image(18 + n)), firstImage],
        [firstImage],
      ].entries()) {
        messages = history(messages, events)
        messages[messages.length - 1] = { ...messages.at(-1)!, content: batch }
        events = await collect(provider.harnessModel.stream(request({ messages })))
        expect(bodies[i + 1]?.previous_interaction_id).toBe(String(i + 1))
        expect(bodies[i + 1]?.input).toHaveLength(1)
        expect(bodies[i + 1]?.input[0]?.result?.filter(item => item.uri).map(item => item.uri)).toEqual(i ? [uri] : [])
        expect(uploads).toBe(i ? 1 : 0)
      }
    } finally { provider.destroy() }
  })

  it('cancels in-flight uploads and leaves queued images unstarted', async () => {
    clearGeminiUploadedFilesCacheForTesting()
    const cancel = new AbortController()
    let starts = 0
    const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
      starts++
      const signal = init!.signal!
      const wait = new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      if (starts === 4) cancel.abort()
      return wait
    })
    const images = Array.from({ length: 8 }, (_, i) => ({ type: 'image' as const,
      source: { type: 'base64' as const, data: Buffer.alloc(270_000, i).toString('base64'), mediaType: 'image/png' } }))
    await expect(collect(provider.harnessModel.stream(request({ signal: cancel.signal, messages: [{ role: 'user', content: images }] }))))
      .rejects.toThrow(/cancelled/iu)
    expect(starts).toBe(4)
    provider.destroy()
  })

  it.each(['http', 'stream'])('repairs a cached file rejected before Interactions output (%s)', async mode => {
    clearGeminiUploadedFilesCacheForTesting()
    const data = Buffer.alloc(270_000, 9).toString('base64')
    const req = request({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }] }] })
    const routes: string[] = []
    const uris: string[] = []
    let uploaded = 0
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      const path = new URL(String(url)).pathname
      routes.push(path)
      if (path === '/upload/v1beta/files') return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finish' } })
      if (path === '/finish') return Response.json({ file: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/' + (++uploaded) } })
      const body = await new Response(init?.body).json()
      if (path.endsWith('/interactions')) {
        const uri = body.input[0].content[0].uri as string
        uris.push(uri)
        return uri.endsWith('/2') || uris.length === 1
          ? sse([created('i'), ...textOutput('ok'), completed('i', 'completed')])
          : mode === 'stream' ? sse([{ event_type: 'error', error: { code: 'permission_denied', message: 'File access denied.' } }])
          : new Response('You do not have permission to access the File.', { status: 403 })
      }
      uris.push(body.contents[0].parts[0].fileData.fileUri)
      return sse([generate])
    })
    await collect(provider.harnessModel.stream(req))
    expect((await collect(provider.harnessModel.stream(req))).at(-1)?.type).toBe('done')
    expect(uris.map(u => u.split('/').at(-1))).toEqual(['1', '1', '2'])
    expect(routes.at(-1)).toBe('/v1beta/interactions')
    expect(uploaded).toBe(2)
    provider.destroy()
  })
})
