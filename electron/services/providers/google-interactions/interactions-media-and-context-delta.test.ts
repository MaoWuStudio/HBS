import { describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelMessage } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { GoogleGenerateContentProvider } from '../google-generate-content/provider'
import { clearGeminiUploadedFilesCacheForTesting } from '../google-generate-content/wire-client'
import { installNativeRuntimeObserver } from '../diagnostics/native-runtime-observer'
import { createProviderImagePreparation } from '../../ai/provider-manager-image-preparation'
import { paddedPng } from '../assets/test-support/padded-png'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { type CapturedBody, collect, completed, config, created, delta, generate, history, request, sse, start, stop, textOutput, user } from './test-support/interactions-fixture'

describe('AI Studio Interactions media and context delta', () => {
  it.each(['interactions', 'generate', 'sse', 'created-error', 'terminal', 'after-text'])('keeps earlier usage once on %s continuation failure', async mode => {
    let hops = 0
    const error = { code: 429, message: 'Resource exhausted' }
    const provider = new GoogleGenerateContentProvider({ ...config, store: mode !== 'generate' }, async () => {
      if (++hops === 1) return mode === 'generate'
        ? sse([{ candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'cursor', content: { parts: [{ text: 'first' }] } }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80 } }])
        : sse([created('a'), completed('a', 'requires_continuation', {
          continuation_token: 'cursor', usage: { total_input_tokens: 100, total_cached_tokens: 80 },
        })])
      if (mode === 'terminal') return sse([created('b'), completed('b', 'failed', { error })])
      if (mode === 'after-text') return sse([created('b'), ...textOutput('partial'), completed('b', 'failed', { error })])
      if (mode === 'sse') return sse([{ event_type: 'error', error }])
      if (mode === 'created-error') return sse([created('b'), { event_type: 'error', error }])
      return Response.json({ error }, { status: 429, headers: { 'Retry-After': '12' } })
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      expect(hops).toBe(2)
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
      const receipts = events.filter(e => e.type === 'usage')
      expect(receipts.filter(e => e.final)).toHaveLength(mode === 'after-text' ? 0 : 1)
      expect(receipts.at(-1)).toMatchObject({ final: mode !== 'after-text', usage: {
        inputTokens: 100, cachedInputTokens: 80, cacheMeasuredInputTokens: 100,
      } })
    } finally { provider.destroy() }
  })

  const firstBill = { total_input_tokens: 100, total_output_tokens: 20, total_tokens: 120, total_cached_tokens: 70 }
  const secondBill = { total_input_tokens: 120, total_output_tokens: 30, total_tokens: 150, total_cached_tokens: 90 }
  it.each([
    { label: 'first missing', first: undefined, last: secondBill, input: 120, output: 30 },
    { label: 'last missing', first: firstBill, last: undefined, input: 100, output: 20 },
    { label: 'partial', first: firstBill, last: { total_output_tokens: 30 }, input: 100, output: 50 },
    { label: 'empty', first: firstBill, last: {}, interim: secondBill, input: 220, output: 50 },
    { label: 'cache-only', first: firstBill, last: { total_cached_tokens: 90 }, interim: secondBill, input: 220, output: 50 },
    { label: 'mixed', first: { total_tokens: 120 }, last: { total_input_tokens: 120, total_output_tokens: 30 }, input: 120, output: 30 },
    { label: 'invalid', first: firstBill, last: { total_input_tokens: -1, total_tool_use_tokens: 1, total_output_tokens: 30 }, input: 101, output: 50 },
    { label: 'complete', first: firstBill, last: secondBill, input: 220, output: 50, final: true },
  ])('marks only fully metered Interactions continuations final ($label)', async ({ first, last, interim, input, output, final }) => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider(config, async () => ++hop === 1
      ? sse([created('a'), completed('a', 'requires_continuation', { continuation_token: 'cursor', usage: first })])
      : sse([created('b'), start(0, { type: 'model_output' }),
        { ...delta(0, { type: 'text', text: 'ok' }), metadata: { total_usage: interim } },
        stop(0), completed('b', 'completed', { usage: last })]))
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      expect(events.filter(e => e.type === 'usage')).toMatchObject([
        { final: final ?? false, usage: { inputTokens: input, outputTokens: output } },
      ])
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
      expect(hop).toBe(2)
    } finally { provider.destroy() }
  })

  it.each([58, 60])('reports changed GenerateContent usage once on continuation failure (latest %i)', async latest => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider({ ...config, store: false }, async () => ++hop === 1
      ? sse([{ candidates: [{ finishReason: 'CONTINUATION', continuationToken: 'cursor', content: { parts: [{ text: 'first' }] } }],
        usageMetadata: { totalTokenCount: 102 } }])
      : sse([{ candidates: [{ content: { parts: [{ text: 'partial' }] } }], usageMetadata: { totalTokenCount: 58 } },
        { usageMetadata: { totalTokenCount: latest } },
        { error: { code: 429, message: 'Busy' } }]))
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      const receipts = events.filter(e => e.type === 'usage')
      expect(receipts.map(e => e.usage.totalTokens)).toEqual(latest === 58 ? [102, 160] : [102, 160, 162])
      expect(receipts.every(e => e.final === false)).toBe(true)
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    } finally { provider.destroy() }
  })

  it.each(['first', 'last', 'complete'])('checks GenerateContent hop receipts independently of model completion (%s)', async mode => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider({ ...config, store: false }, async () => {
      const first = ++hop === 1
      return sse([{ candidates: [{ finishReason: first ? 'CONTINUATION' : 'STOP',
        ...(first && { continuationToken: 'cursor' }), content: { parts: [{ text: 'ok' }] } }],
      ...(mode !== (first ? 'first' : 'last') && { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2, totalTokenCount: 102 } }),
      }])
    })
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      expect(events.filter(e => e.type === 'usage').at(-1)).toMatchObject({
        final: mode === 'complete', usage: { inputTokens: mode === 'complete' ? 200 : 100 },
      })
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    } finally { provider.destroy() }
  })

  it.each([true, false])('marks missing continuation usage as partial, including early EOF (%s)', async eof => {
    let hop = 0
    const provider = new GoogleGenerateContentProvider(config, async () => ++hop === 1
      ? sse([created('a'), completed('a', 'requires_continuation', {
        continuation_token: 'cursor', usage: { total_input_tokens: 100, total_cached_tokens: 80 },
      })])
      : sse([created('b'), ...textOutput('ok'), ...(eof ? [] : [completed('b', 'completed')])]))
    try {
      const events = await collect(provider.harnessModel.stream(request()))
      expect(events.find(e => e.type === 'usage')).toMatchObject({ usage: {
        inputTokens: 100, cachedInputTokens: 80, cacheMeasuredInputTokens: 100,
      } })
    } finally { provider.destroy() }
  })

  it('maps thoughts, search activity and byte-offset citations, and follows a continuation token', async () => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
      bodies.push(await new Response(init?.body).json())
      if (bodies.length === 1) return sse([created('i'), start(0, { type: 'thought', summary: [{ type: 'text', text: 'seed-' }] }),
        delta(0, { type: 'thought_summary', content: { type: 'text', text: 'plan' } }),
        delta(0, { type: 'thought_signature', signature: 'sig' }),
        completed('i', 'requires_continuation', { continuation_token: 'cursor', usage: { total_input_tokens: 100, total_cached_tokens: 80, total_tokens: 103 } })])
      return sse([created('i2'), start(0, { type: 'google_search_call', id: 'g' }),
        delta(0, { type: 'google_search_call', arguments: { queries: ['test'] } }), stop(0),
        start(1, { type: 'model_output', content: [{ type: 'text', text: '中' }] }), delta(1, { type: 'text', text: '文' }), delta(1, {
          type: 'text_annotation_delta', annotations: [{ type: 'url_citation', url: 'https://example.org/', start_index: 0, end_index: 6 }],
        }), stop(1), completed('i2', 'completed', { usage: { total_input_tokens: 50, total_tokens: 56 } })])
    })
    const events = await collect(provider.harnessModel.stream(request({ hostedTools: [{ capability: 'web.search', profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }] })))
    expect(bodies[0]!.tools).toContainEqual({ type: 'google_search' })
    expect(bodies[1]).toMatchObject({ previous_interaction_id: 'i', continuation_token: 'cursor' })
    expect(bodies[1]).not.toHaveProperty('input')
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta).join('')).toBe('seed-plan')
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('中文')
    expect(events.find(e => e.type === 'usage')).toMatchObject({ usage: { inputTokens: 150, cachedInputTokens: 80, cacheMeasuredInputTokens: 100, totalTokens: 159, inputTokensScope: 'billing' } })
    expect(events.find(e => e.type === 'metadata')?.metadata).toMatchObject({
      providerHostedActivityCounts: { completed: 1, failed: 0, observed: 1, unfinished: 0 },
      providerWebCitations: { citations: [{ offset: 2 }] },
    })
    const continuation = events.find(e => e.type === 'provider_continuation')
    expect(continuation?.continuation.data.steps).toMatchObject([
      { type: 'thought', summary: [{ type: 'text', text: 'seed-' }, { type: 'text', text: 'plan' }], signature: 'sig' },
      { type: 'google_search_call', id: 'g', arguments: { queries: ['test'] } },
      { type: 'model_output', content: [{ type: 'text', text: '中文' }] },
    ])
    expect(events.filter(e => e.type === 'provider_activity').at(-1)?.activity).toMatchObject({
      status: 'completed',
      query: 'test',
      sources: [{ url: 'https://example.org/' }],
    })
    expect(events.at(-1)?.type).toBe('done')
    provider.destroy()
  })

  it('handles processing_call and processing_result steps for agentic video and canonicalizes official /v1 baseUrl to /v1beta', async () => {
    const urls: string[] = []
    const provider = new GoogleGenerateContentProvider({
      ...config,
      baseUrl: 'https://generativelanguage.googleapis.com/v1',
    }, async url => {
      urls.push(String(url))
      return sse([
        created('vid-agentic'),
        start(0, { type: 'thought', summary: [{ type: 'text', text: 'scanning video' }] }),
        stop(0),
        start(1, { type: 'processing_call', id: 'proc-1' }),
        delta(1, { type: 'processing_call', signature: 'proc-sig-1' }),
        stop(1),
        start(2, { type: 'processing_result', call_id: 'proc-1' }),
        delta(2, { type: 'processing_result', signature: 'proc-sig-2' }),
        stop(2),
        start(3, { type: 'model_output' }),
        delta(3, { type: 'text', text: 'timestamp 00:12' }),
        stop(3),
        completed('vid-agentic', 'completed'),
      ])
    })
    const events = await collect(provider.harnessModel.stream(request({
      messages: [{
        role: 'user',
        content: [{
          type: 'file',
          name: 'demo.mp4',
          detail: 'original',
          source: { type: 'url', mediaType: 'video/mp4', url: 'https://generativelanguage.googleapis.com/v1beta/files/demo' },
          slice: { video: { processing: 'agentic' } },
        }],
      }],
    })))
    expect(urls).toEqual(['https://generativelanguage.googleapis.com/v1beta/interactions'])
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['timestamp 00:12'])
    const continuation = events.find(e => e.type === 'provider_continuation')
    expect(continuation?.continuation.data.steps).toMatchObject([
      { type: 'thought' },
      { type: 'processing_call', id: 'proc-1', signature: 'proc-sig-1' },
      { type: 'processing_result', call_id: 'proc-1', signature: 'proc-sig-2' },
      { type: 'model_output', content: [{ type: 'text', text: 'timestamp 00:12' }] },
    ])
    provider.destroy()
  })

  it('keeps named PDF/CSV/DOCX attachments and native slicing on Interactions API', async () => {
    clearGeminiUploadedFilesCacheForTesting()
    const bodies: CapturedBody[] = []
    const routes: string[] = []
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      const path = new URL(String(url)).pathname
      routes.push(path)
      if (path === '/upload/v1beta/files') {
        return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finish-video' } })
      }
      if (path === '/finish-video') {
        return Response.json({ file: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/clip', state: 'ACTIVE' } })
      }
      bodies.push(await new Response(init?.body).json())
      return sse([created('doc-int'), ...textOutput('parsed'), completed('doc-int', 'completed')])
    })
    const events = await collect(provider.harnessModel.stream(request({
      messages: [{
        role: 'user',
        content: [
          {
            type: 'file',
            name: 'report.pdf',
            source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' },
            slice: { pages: { startPage: 2, endPage: 4 } },
          },
          {
            type: 'file',
            name: 'metrics.csv',
            source: { type: 'base64', mediaType: 'text/csv', data: 'YSxiCjEsMg==' },
          },
          {
            type: 'file',
            name: 'clip.mp4',
            source: { type: 'base64', mediaType: 'video/mp4', data: 'AAAAIGZ0eXA=' },
            slice: { video: { startOffsetSeconds: 1, endOffsetSeconds: 5, fps: 2 } },
          },
        ],
      }],
    })))
    expect(routes).toEqual(['/upload/v1beta/files', '/finish-video', '/v1beta/interactions'])
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['parsed'])
    expect(bodies[0]!.input[0]!.content).toEqual([
      {
        type: 'document',
        mime_type: 'application/pdf',
        data: 'JVBERi0xLjQK',
        processing: { type: 'static', page_options: { start_page: 2, end_page: 4 } },
      },
      {
        type: 'document',
        mime_type: 'text/csv',
        data: 'YSxiCjEsMg==',
      },
      {
        type: 'video',
        name: 'clip.mp4',
        mime_type: 'video/mp4',
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/clip',
        processing: { type: 'static', start_offset: '1s', end_offset: '5s', fps: 2 },
      },
    ])
    provider.destroy()
  })

  it('defaults whole videos on gemini-helium Interactions to processing="auto", honors static slices, and chains Vertex v1beta1 previous_interaction_id', async () => {
    const bodies: CapturedBody[] = []
    const urls: string[] = []
    const vertexHelium = new GoogleGenerateContentProvider({
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v', 'us'),
      model: 'google/gemini-helium',
    }, async (url, init) => {
      urls.push(String(url))
      bodies.push(await new Response(init?.body).json())
      if (bodies.length === 1) {
        return sse([
          created('helium-int-1'),
          start(0, { type: 'processing_call', id: 'proc-h1' }),
          delta(0, { type: 'processing_call', signature: 'sig-p1' }),
          stop(0),
          start(1, { type: 'processing_result', call_id: 'proc-h1' }),
          delta(1, { type: 'processing_result', signature: 'sig-p2' }),
          stop(1),
          start(2, { type: 'model_output' }),
          delta(2, { type: 'text', text: 'rough-cut-ready' }),
          stop(2),
          completed('helium-int-1', 'completed'),
        ])
      }
      if (bodies.length === 2) {
        return sse([created('helium-int-2'), ...textOutput('followup-ok'), completed('helium-int-2', 'completed')])
      }
      return sse([
        created('helium-int-3'),
        ...textOutput('partial-out'),
        completed('helium-int-3', 'incomplete', {
          continuation_token: 'cont-helium',
          usage: { total_input_tokens: 40, total_output_tokens: 128, total_tokens: 168 },
        }),
      ])
    })

    try {
      const turn1 = request({
        turnId: 'ht1',
        modelId: 'google/gemini-helium',
        reasoning: { enabled: true, effort: 'xhigh' },
        messages: [{
          role: 'user',
          content: [
            {
              type: 'file',
              name: 'whole.mp4',
              source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/whole.mp4' },
            },
            {
              type: 'file',
              name: 'segment.mp4',
              source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/segment.mp4' },
              slice: { video: { startOffsetSeconds: 2, endOffsetSeconds: 8, fps: 1 } },
            },
            {
              type: 'file',
              name: 'explicit-static.mp4',
              source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/explicit-static.mp4' },
              slice: { video: { processing: 'static' } },
            },
          ],
        }],
      })
      const ev1 = await collect(vertexHelium.harnessModel.stream(turn1))
      vertexHelium.harnessModel.releaseTurn?.('s', 'ht1')
      expect(urls[0]).toBe('https://aiplatform.us.rep.googleapis.com/v1beta1/projects/v/locations/us/interactions')
      expect(bodies[0]).toMatchObject({
        model: 'gemini-helium',
        store: true,
        generation_config: { thinking_level: 'xhigh', thinking_summaries: 'auto' },
        input: [{
          type: 'user_input',
          content: [
            { type: 'video', mime_type: 'video/mp4', uri: 'gs://hbs-bucket/whole.mp4', processing: 'auto' },
            {
              type: 'video',
              mime_type: 'video/mp4',
              uri: 'gs://hbs-bucket/segment.mp4',
              processing: { type: 'static', start_offset: '2s', end_offset: '8s', fps: 1 },
            },
            { type: 'video', mime_type: 'video/mp4', uri: 'gs://hbs-bucket/explicit-static.mp4', processing: 'static' },
          ],
        }],
      })

      const a1: HarnessModelMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: 'rough-cut-ready' }],
        providerContinuation: ev1.find(e => e.type === 'provider_continuation')?.continuation,
      }
      const turn2 = request({
        turnId: 'ht2',
        modelId: 'google/gemini-helium',
        reasoning: { enabled: true, effort: 'xhigh' },
        messages: [...turn1.messages, a1, user('trim the intro')],
      })
      await collect(vertexHelium.harnessModel.stream(turn2))
      expect(bodies[1]).toMatchObject({
        model: 'gemini-helium',
        store: true,
        previous_interaction_id: 'helium-int-1',
        input: [{ type: 'user_input', content: [{ type: 'text', text: 'trim the intro' }] }],
      })

      const ev3 = await collect(vertexHelium.harnessModel.stream(request({
        sessionId: 'helium-budget',
        turnId: 'ht3',
        modelId: 'google/gemini-helium',
        maxOutputTokens: 128,
      })))
      expect(ev3.at(-1)).toMatchObject({
        type: 'done',
        finishReason: 'length',
        nextAction: 'incomplete',
        outcome: { status: 'incomplete', reason: 'max_tokens' },
      })
    } finally {
      vertexHelium.destroy()
    }
  })

  it('bypasses Interactions and falls back to GenerateContent when static video slicing targets gemini-4-argon', async () => {
    const routes: string[] = []
    const vertexArgonProvider = new GoogleGenerateContentProvider({
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v', 'global'),
      model: 'google/gemini-4-argon',
    }, async (url) => {
      routes.push(new URL(String(url)).pathname)
      return sse([generate])
    })
    try {
      const events = await collect(vertexArgonProvider.harnessModel.stream(request({
        messages: [{
          role: 'user',
          content: [{
            type: 'file',
            name: 'clip.mp4',
            source: { type: 'base64', mediaType: 'video/mp4', data: 'AAAAIGZ0eXA=' },
            slice: { video: { startOffsetSeconds: 1, endOffsetSeconds: 5, fps: 2, contentLayers: ['frames', 'audio'] } },
          }],
        }],
      })))
      expect(routes).toEqual(['/v1beta1/projects/v/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent'])
      expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['fallback'])
    } finally {
      vertexArgonProvider.destroy()
    }
  })

  it.each([true, false])('distinguishes omitted cache counters from reported zero in native observations (store=%s)', async store => {
    const reported: unknown[] = []
    const detach = installNativeRuntimeObserver('s', {
      record: event => { if (event.kind === 'raw_usage') reported.push([event.cacheCounterReported, event.cacheCounterStatus]) }, failed: vi.fn(),
    })
    let count = 0
    const provider = new GoogleGenerateContentProvider({ ...config, store }, async () => {
      const n = ++count
      return store ? sse([created('i' + n), ...textOutput('ok'), completed('i' + n, 'completed', {
        usage: { total_input_tokens: 10000, ...(n > 1 && { total_cached_tokens: n === 2 ? 0 : -1 }) },
      })]) : sse([{ ...generate, usageMetadata: { promptTokenCount: 10000, ...(n > 1 && { cachedContentTokenCount: n === 2 ? 0 : -1 }) } }])
    })
    try {
      for (const turnId of ['first', 'second', 'invalid']) {
        const events = await collect(provider.harnessModel.stream(request({ turnId })))
        const event = events.find(event => event.type === 'usage' && event.final)
        expect(event).toMatchObject({ usage: { inputTokens: 10000 } })
        if (turnId === 'second') expect(event).toHaveProperty('usage.cachedInputTokens', 0)
        else expect(event).not.toHaveProperty('usage.cachedInputTokens')
      }
      expect(reported).toEqual([[false, 'missing'], [true, 'reported'], [false, 'invalid']])
    } finally { detach(); provider.destroy() }
  })

  it.each(['google', 'google-vertex'])('keeps unchanged %s turn context anchored only while the full prefix matches', async providerName => {
    const bodies: CapturedBody[] = []
    const reasons: unknown[] = []
    const detach = installNativeRuntimeObserver('s', {
      record: event => { if (event.kind === 'google_continuation') reasons.push(event.reason) }, failed: vi.fn(),
    })
    const provider = new GoogleGenerateContentProvider({ ...config, provider: providerName,
      ...(providerName === 'google-vertex' && { baseUrl: googleVertexBaseUrl('ctx') }) }, async (_, init) => {
      bodies.push(await new Response(init?.body).json())
      const id = 'context-' + bodies.length
      return sse([created(id), ...textOutput(id), completed(id, 'completed')])
    })
    let messages: HarnessModelMessage[] = []
    const send = async (content?: string, policy = 'first') => {
      const turnId = 't' + bodies.length
      messages.push(user(turnId))
      const results = await collect(provider.harnessModel.stream(request({
        turnId, messages, turnStartMessageIndex: messages.length,
        systemPrompt: policy ? 'stable\n\n' + policy : 'stable', systemPromptCachePrefixLength: 6,
        context: content ? [{ id: 'context', content: [{ type: 'text', text: content }] }] : [],
      })))
      provider.harnessModel.releaseTurn?.('s', turnId)
      messages = history(messages, results)
      expect(results.at(-1)?.type).toBe('done')
    }
    try {
      await send('original')
      await send('original')
      await send('original')
      await send('changed')
      await send('changed')
      await send(undefined)
      await send(undefined, 'new policy')
      await send(undefined, '')
      await send(undefined, 'restored')
      expect(bodies.map(b => b.previous_interaction_id)).toEqual([
        undefined, 'context-1', 'context-2', undefined, 'context-4', undefined, undefined, undefined, undefined,
      ])
      expect(JSON.stringify(bodies[1])).not.toContain('original')
      expect(JSON.stringify(bodies[3])).not.toContain('original')
      expect(JSON.stringify(bodies[3])).toContain('changed')
      expect(JSON.stringify(bodies[5])).not.toContain('changed')
      expect(bodies[6]).toMatchObject({ system_instruction: 'stable\n\nnew policy' })
      expect(reasons).toContain('reused')
      expect(reasons.slice(-3)).toEqual(Array(3).fill('system_suffix_changed'))
    } finally { provider.destroy(); detach() }
  })

  it.each(['google', 'google-vertex'])('keeps mixed %s plugin context on the current turn', async providerName => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, provider: providerName,
      ...(providerName === 'google-vertex' && { baseUrl: googleVertexBaseUrl('mixed') }) }, async (_, init) => {
      bodies.push(await new Response(init?.body).json())
      const id = 'mixed-' + bodies.length
      return sse([created(id), ...textOutput(id), completed(id, 'completed')])
    })
    let messages: HarnessModelMessage[] = []
    try {
      for (const turnId of ['first', 'second']) {
        messages.push(user(turnId))
        const events = await collect(provider.harnessModel.stream(request({
          turnId, messages, turnStartMessageIndex: messages.length,
          context: [
            { id: 'plain', content: user('shared').content },
            { id: 'plugin', metadata: { pluginContext: { id: 'p1' }, placement: 'user-turn-tail' },
              content: user('plugin for the current turn').content },
          ],
        })))
        messages = history(messages, events)
        provider.harnessModel.releaseTurn?.('s', turnId)
      }
      expect(bodies[1]?.previous_interaction_id).toBeUndefined()
      expect(JSON.stringify(bodies[1]?.input.at(-1))).toContain('plugin for the current turn')
      expect(JSON.stringify(bodies[1]?.input[0])).not.toContain('plugin for the current turn')
    } finally { provider.destroy() }
  })

  const image = (n: number) => ({ type: 'image' as const, source: {
    type: 'base64' as const, mediaType: 'image/png' as const, data: paddedPng(n).toString('base64'),
  } })
  function imageChat(providerName: string, hardLimit = false, fallback = false) {
    const bodies: CapturedBody[] = []
    const cfg = { ...config, provider: providerName, imageRequestMaxBytes: 14_000,
      ...(hardLimit && { modelCapabilityOverrides: { imageRequestMaxBytes: 14_000 } }),
      ...(providerName === 'google-vertex' && { baseUrl: googleVertexBaseUrl('images') }) }
    const provider = new GoogleGenerateContentProvider(cfg, async (url, init) => {
      bodies.push(await new Response(init?.body).json())
      if (!String(url).endsWith('/interactions')) return sse([generate])
      if (fallback && bodies.length === 2) {
        return Response.json({ error: { message: 'Storage disabled by constraints/vertexai.disableAPIStorage' } }, { status: 403 })
      }
      const id = 'img-' + bodies.length
      return sse([created(id), ...textOutput(id), completed(id, 'completed')])
    })
    const core = createHarnessCore({ model: {
      ...provider.harnessModel,
      async *stream(input) {
        const preparation = createProviderImagePreparation()
        const lease = preparation.wrap({ model: { ...provider.harnessModel }, release() {} }, cfg,
          { sessionId: 's', modelIdentity: cfg.model }, provider.harnessModel)
        try { yield* lease.model!.stream(input) } finally { lease.release(); preparation.dispose() }
      },
    }, compactor: null })
    const send = async (message: HarnessModelMessage['content']) =>
      (await collect(core.runTurn({ sessionId: 's', modelId: cfg.model, message }))).at(-1)
    return { provider, bodies, cfg, send }
  }

  it.each(['original', 'floor', 'hard'] as const)('never resizes omitted Google history to satisfy a delta budget (%s)', async mode => {
    const { provider, bodies, send } = imageChat('google-vertex', mode === 'hard')
    const first = image(8000)
    try {
      expect((await send([first]))?.type).toBe('turn_completed')
      const next = mode === 'floor' ? image(5000) : { ...first, detail: 'original' as const }
      const last = await send([next, ...user('z'.repeat(mode === 'floor' ? 13480 : 5000)).content])
      if (mode === 'hard') {
        expect(last).toMatchObject({ type: 'turn_failed', message: 'provider_image_request_limit_exceeded' })
        expect(bodies).toHaveLength(1)
      } else {
        expect(last?.type).toBe('turn_completed')
        expect(bodies[1]?.previous_interaction_id).toBe('img-1')
        expect(JSON.stringify(bodies[1])).toContain(next.source.data)
        expect((await send(user('next').content))?.type).toBe('turn_completed')
        expect(bodies[2]?.previous_interaction_id).toBe('img-2')
      }
    } finally { provider.destroy() }
  })

  it.each([false, true])('budgets GenerateContent from its original images after a resized delta is rejected (hard=%s)', async hard => {
    const { provider, bodies, send, cfg } = imageChat('google-vertex', hard, true)
    try {
      expect((await send([image(8000)]))?.type).toBe('turn_completed')
      const last = await send([image(16000), ...user('z'.repeat(3500)).content])
      expect(last?.type).toBe('turn_completed')
      expect(bodies).toHaveLength(3)
      expect(bodies[1]?.previous_interaction_id).toBe('img-1')
      expect(bodies[2]).toHaveProperty('contents')
      for (const body of bodies) expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(cfg.imageRequestMaxBytes)
    } finally { provider.destroy() }
  })

  it.each(['google', 'google-vertex'])('measures the outgoing %s delta before resizing retained images', async providerName => {
    const { provider, bodies, cfg, send } = imageChat(providerName)
    try {
      const next = image(8100)
      for (const message of [[image(8000)], [next], user('z'.repeat(6100)).content, [image(20_000)], user('again').content]) {
        expect((await send(message))?.type).toBe('turn_completed')
      }
      expect(bodies.map(body => body.previous_interaction_id)).toEqual([undefined, 'img-1', 'img-2', 'img-3', 'img-4'])
      expect(JSON.stringify(bodies[1])).toContain(next.source.data)
      expect(bodies.every(body => Buffer.byteLength(JSON.stringify(body)) <= cfg.imageRequestMaxBytes)).toBe(true)
    } finally { provider.destroy() }
  })

  it.each(['stale file', 'argument flag'])('reprojects resized media on a same-protocol retry (%s)', async variant => {
    const studio = variant === 'stale file'
    clearGeminiUploadedFilesCacheForTesting()
    const cfg = { ...config, modelCapabilityOverrides: { imageRequestMaxBytes: 14_000 },
      ...(!studio && { provider: 'google-vertex', store: false, baseUrl: googleVertexBaseUrl('retry') }) }
    const bodies: string[] = []
    let uploads = 0
    const provider = new GoogleGenerateContentProvider(cfg, async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/upload/v1beta/files') return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/finish' } })
      if (path === '/finish') return Response.json({ file: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/' + (++uploads) } })
      bodies.push(await new Response(init?.body).text())
      if (studio && bodies.length === 2) return new Response('You do not have permission to access the File.', { status: 403 })
      if (!studio && bodies.length === 1) return new Response('Unknown field streamFunctionCallArguments', { status: 400 })
      return studio ? sse([created('ok'), ...textOutput('ok'), completed('ok', 'completed')]) : sse([generate])
    })
    const preparation = createProviderImagePreparation()
    const lease = preparation.wrap({ model: provider.harnessModel, release() {} }, cfg, { sessionId: 's' })
    try {
      const content = studio ? [image(16000), image(270000)] : [image(16000)]
      const send = () => collect(lease.model!.stream(request({ messages: [{ role: 'user', content }] })))
      if (studio) await send()
      expect((await send()).at(-1)?.type).toBe('done')
      expect(bodies).toHaveLength(studio ? 3 : 2)
      for (const body of bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(14_000)
      if (studio) {
        expect(bodies[1]).toContain('/files/1')
        expect(bodies[2]).toContain('/files/2')
      } else {
        expect(bodies[0]).toContain('streamFunctionCallArguments')
        expect(bodies[1]).not.toContain('streamFunctionCallArguments')
      }
    } finally {
      lease.release()
      preparation.dispose()
      provider.destroy()
      clearGeminiUploadedFilesCacheForTesting()
    }
  })

  it('retains settled session cursors across releaseTurn and user turns, falling back on historical edits', async () => {
    const bodies: CapturedBody[] = []
    const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
      bodies.push(await new Response(init?.body).json())
      const id = 'turn-int-' + bodies.length
      return sse([created(id), ...textOutput('reply-' + bodies.length), completed(id, 'completed')])
    })
    const turn1 = request({ turnId: 't1', messages: [user('first question')] })
    const events1 = await collect(provider.harnessModel.stream(turn1))
    provider.harnessModel.releaseTurn?.('s', 't1')
    const assistant1: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'reply-1' }],
      providerContinuation: events1.find(e => e.type === 'provider_continuation')?.continuation,
    }
    const turn2 = request({ turnId: 't2', messages: [user('first question'), assistant1, user('follow-up question')] })
    const events2 = await collect(provider.harnessModel.stream(turn2))
    provider.harnessModel.releaseTurn?.('s', 't2')
    expect(bodies[1]).toMatchObject({
      previous_interaction_id: 'turn-int-1',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'follow-up question' }] }],
    })
    const assistant2: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'reply-2' }],
      providerContinuation: events2.find(e => e.type === 'provider_continuation')?.continuation,
    }
    const editedTurn3 = request({
      turnId: 't3',
      messages: [user('edited first question'), assistant1, user('follow-up question'), assistant2, user('third question')],
    })
    await collect(provider.harnessModel.stream(editedTurn3))
    expect(bodies[2]).not.toHaveProperty('previous_interaction_id')
    expect(bodies[2]!.input).toHaveLength(5)
    provider.destroy()
  })
})
