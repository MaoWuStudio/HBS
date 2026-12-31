// SPDX-License-Identifier: MPL-2.0
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelEvent, type HarnessModelMessage } from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import {
  GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID,
  GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID,
} from '@shared/providers/providerHostedTools'
import { GoogleGenerateContentProvider } from '../google-generate-content/provider'
import { googleContinuationScope } from '../google-generate-content/continuation'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

import { type CapturedBody, args, collect, completed, config, created, delta, generate, request, sse, start, stop, textOutput, user } from './test-support/interactions-fixture'

describe('AI Studio Interactions Vertex and fallback', () => {
  it.each([
    { message: 'Organization policy constraints/vertexai.disableAPIStorage is active.' },
    { message: 'Store disallowed by vertexai.disableAPIStorage.' },
    { message: 'vertexai.disableAPIStorage: set "store" to false.' },
    { message: 'Request rejected', details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', metadata: { constraint: 'constraints/vertexai.disableAPIStorage' } },
    ] },
  ])('expires Vertex storage policy evidence and isolates explicit storage ($message)', async error => {
    const paths: string[] = []
    const transport: typeof fetch = async url => {
      paths.push(String(url))
      if (!String(url).endsWith('/interactions')) return sse([generate])
      return Response.json({ error }, { status: 400 })
    }
    const vertex = { ...config, provider: 'google-vertex', baseUrl: googleVertexBaseUrl('policy') }
    const first = new GoogleGenerateContentProvider(vertex, transport)
    const next = new GoogleGenerateContentProvider(vertex, transport)
    const explicit = new GoogleGenerateContentProvider({ ...vertex, store: true }, transport)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const send = async (provider: GoogleGenerateContentProvider) =>
        (await collect(provider.harnessModel.stream(request()))).at(-1)?.type
      expect(await send(first)).toBe('done')
      expect(await send(next)).toBe('done')
      expect(await send(explicit)).toBe('error')
      clock.mockReturnValue(now + 31 * 60_000)
      expect(await send(first)).toBe('done')
      expect(paths.map(path => path.endsWith('/interactions'))).toEqual([true, false, false, true, true, false])
    } finally { first.destroy(); next.destroy(); explicit.destroy(); clock.mockRestore() }
  })

  it.each(['default', 'explicit', 'other', 'after_step', 'structured'] as const)(
    'falls back in place only on a definite Vertex storage policy rejection (%s)', async mode => {
      const paths: string[] = []
      const denied = mode === 'other' ? 'Permission denied for this project' : 'Storage disabled by constraints/vertexai.disableAPIStorage'
      const provider = new GoogleGenerateContentProvider({
        ...config, provider: 'google-vertex', baseUrl: googleVertexBaseUrl('test', 'eu'), ...(mode === 'explicit' && { store: true }),
      }, async url => {
        paths.push(String(url))
        if (!String(url).endsWith('/interactions')) return sse([generate])
        if (mode === 'after_step') return sse([created('i'), ...textOutput('partial'), { event_type: 'error', error: { code: 403, message: denied } }])
        if (mode === 'structured') return Response.json({ error: { message: 'Request rejected', details: [
          { violations: [{ type: 'constraints/vertexai.disableAPIStorage' }] },
        ] } }, { status: 412 })
        return Response.json({ error: { message: denied } }, { status: 403 })
      })
      try {
        const events = await collect(provider.harnessModel.stream(request()))
        if (mode === 'default' || mode === 'structured') {
          expect(events.at(-1)).toMatchObject({ type: 'done' })
          await collect(provider.harnessModel.stream(request({ turnId: 'next' })))
          expect(paths.map(url => url.endsWith('/interactions'))).toEqual([true, false, false])
        } else {
          expect(events.at(-1)?.type).toBe('error')
          expect(paths).toHaveLength(1)
        }
        expect(paths.every(path => path.startsWith('https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/test/locations/eu/'))).toBe(true)
      } finally { provider.destroy() }
    },
  )

  it.each(['us', 'eu'])('keeps Vertex %s requests on the official multi-region endpoint', async location => {
    const baseUrl = googleVertexBaseUrl('test', location)
    const root = `https://aiplatform.${location}.rep.googleapis.com`
    expect(baseUrl).toBe(`${root}/v1/projects/test/locations/${location}/endpoints/openapi`)
    const paths: string[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, provider: 'google-vertex', baseUrl }, async (url, init) => {
      paths.push(String(url))
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(config.apiKey)
      return sse([created('region'), ...textOutput('ok'), completed('region', 'completed')])
    })
    try {
      expect((await collect(provider.harnessModel.stream(request()))).at(-1)).toMatchObject({ type: 'done' })
      expect(paths).toEqual([`${root}/v1beta1/projects/test/locations/${location}/interactions`])
    } finally { provider.destroy() }
  })

  it('uses Vertex global Interactions without Files uploads and skips Interactions in single regions', async () => {
    const bodies: CapturedBody[] = []
    const urls: string[] = []
    const inlineImage = {
      type: 'image' as const,
      source: { type: 'base64' as const, data: Buffer.alloc(300_000, 5).toString('base64'), mediaType: 'image/png' },
    }
    const vertexGlobal = new GoogleGenerateContentProvider({
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v'),
      model: 'google/gemini-4-carbon',
    }, async (url, init) => {
      urls.push(String(url))
      const headers = new Headers(init?.headers)
      expect(headers.get('x-goog-api-key')).toBe('vertex-cloud-key')
      expect(headers.get('api-revision')).toBe('2026-05-20')
      bodies.push(await new Response(init?.body).json())
      const id = 'vertex-int-' + bodies.length
      return sse([created(id), ...textOutput('vertex-ok-' + bodies.length), completed(id, 'completed')])
    })
    const t1 = request({ turnId: 'vt1', messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect' }, inlineImage] }] })
    const ev1 = await collect(vertexGlobal.harnessModel.stream(t1))
    vertexGlobal.harnessModel.releaseTurn?.('s', 'vt1')
    expect(ev1.find(e => e.type === 'metadata')?.metadata).toMatchObject({ provider: 'google-vertex', protocol: 'google-interactions' })
    const a1: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'vertex-ok-1' }],
      providerContinuation: ev1.find(e => e.type === 'provider_continuation')?.continuation,
    }
    const t2 = request({ turnId: 'vt2', messages: [...t1.messages, a1, user('next step')] })
    await collect(vertexGlobal.harnessModel.stream(t2))
    expect(urls).toEqual([
      'https://aiplatform.googleapis.com/v1beta1/projects/v/locations/global/interactions',
      'https://aiplatform.googleapis.com/v1beta1/projects/v/locations/global/interactions',
    ])
    expect(bodies[0]!.input[0]!.content).toMatchObject([
      { type: 'text', text: 'inspect' },
      { type: 'image', mime_type: 'image/png', data: expect.any(String) },
    ])
    expect(bodies[1]).toMatchObject({
      previous_interaction_id: 'vertex-int-1',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'next step' }] }],
    })
    vertexGlobal.destroy()

    const regionalPaths: string[] = []
    const sharedRegionalFetch: typeof globalThis.fetch = async url => {
      const path = new URL(String(url)).pathname
      regionalPaths.push(path)
      if (path.endsWith('/interactions')) return new Response('Not Found', { status: 404 })
      return sse([generate])
    }
    const vertexRegional = new GoogleGenerateContentProvider({
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v', 'europe-west4'),
      model: 'google/gemini-4-argon',
    }, sharedRegionalFetch)
    await collect(vertexRegional.harnessModel.stream(request({ turnId: 'r1' })))
    await collect(vertexRegional.harnessModel.stream(request({ turnId: 'r2' })))
    const vertexRegionalNextSession = new GoogleGenerateContentProvider({
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v', 'europe-west4'),
      model: 'google/gemini-4-argon',
    }, sharedRegionalFetch)
    vertexRegional.destroy()
    await collect(vertexRegionalNextSession.harnessModel.stream(request({ sessionId: 's-next', turnId: 'r3' })))
    expect(regionalPaths).toEqual([
      '/v1beta1/projects/v/locations/europe-west4/publishers/google/models/gemini-4-argon:streamGenerateContent',
      '/v1beta1/projects/v/locations/europe-west4/publishers/google/models/gemini-4-argon:streamGenerateContent',
      '/v1beta1/projects/v/locations/europe-west4/publishers/google/models/gemini-4-argon:streamGenerateContent',
    ])
    vertexRegionalNextSession.destroy()
  })

  it('encodes regular Interactions requests as plain strings and switches to chunked Blobs only above 4 MiB inline media', async () => {
    const rawBodies: Array<BodyInit | null | undefined> = []
    const vertexCfg = {
      provider: 'google-vertex',
      apiKey: 'vertex-cloud-key',
      baseUrl: googleVertexBaseUrl('v', 'global'),
      model: 'google/gemini-4-hydrogen',
    }
    const provider = new GoogleGenerateContentProvider(vertexCfg, async (_url, init) => {
      rawBodies.push(init?.body)
      return sse([created('int-' + rawBodies.length), ...textOutput('ok'), completed('int-' + rawBodies.length, 'completed')])
    })
    try {
      await collect(provider.harnessModel.stream(request({ sessionId: 'small-body', turnId: 't-small' })))
      expect(typeof rawBodies[0]).toBe('string')

      const largePngBase64 = Buffer.alloc(3_200_000, 7).toString('base64')
      await collect(provider.harnessModel.stream(request({
        sessionId: 'large-body',
        turnId: 't-large',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'inspect large inline payload' },
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: largePngBase64 } },
          ],
        }],
      })))
      expect(rawBodies[1]).toBeInstanceOf(Blob)
      expect(JSON.parse(await (rawBodies[1] as Blob).text())).toMatchObject({
        model: 'gemini-4-hydrogen',
        input: [{
          type: 'user_input',
          content: [
            { type: 'text', text: 'inspect large inline payload' },
            { type: 'image', mime_type: 'image/png', data: largePngBase64 },
          ],
        }],
      })
    } finally {
      provider.destroy()
    }
  })

  it('switches native protocols independently of storage and keeps an explicit Interactions rejection visible', async () => {
    const paths: string[] = []
    const provider = new GoogleGenerateContentProvider({ ...config, openaiProtocol: 'google_generate_content' }, async url => {
      const path = new URL(String(url)).pathname
      paths.push(path)
      return path.endsWith('/interactions') ? new Response('Not Found', { status: 404 }) : sse([generate])
    })
    try {
      await collect(provider.harnessModel.stream(request()))
      expect(paths.splice(0)).toEqual(['/v1beta/models/gemini-4-carbon:streamGenerateContent'])
      provider.updateConfig({ openaiProtocol: 'auto' })
      await collect(provider.harnessModel.stream(request()))
      expect(paths.splice(0)).toEqual(['/v1beta/interactions', '/v1beta/models/gemini-4-carbon:streamGenerateContent'])
      provider.updateConfig({ openaiProtocol: 'google_interactions' })
      const rejected = await collect(provider.harnessModel.stream(request()))
      expect(rejected.at(-1)).toMatchObject({ type: 'error', code: 'google_http_404' })
      expect(paths).toEqual(['/v1beta/interactions'])
    } finally { provider.destroy() }
  })

  it.each(['store', 'unary', 'relay', 'legacy', 'schema'])('keeps %s on GenerateContent', async mode => {
    const provider = new GoogleGenerateContentProvider({ ...config,
      openaiProtocol: 'google_interactions',
      ...(mode === 'store' ? { store: false } : {}), ...(mode === 'unary' ? { requestMode: 'non_streaming' as const } : {}),
      ...(mode === 'relay' ? { baseUrl: 'https://relay.example/v1beta' } : {}),
      ...(mode === 'legacy' ? { model: 'gemini-2.5-pro' } : {}),
    }, async url => {
      expect(String(url)).toMatch(/:(?:streamGenerateContent|generateContent)/)
      return mode === 'unary' ? Response.json(generate) : sse([generate])
    })
    const events = await collect(provider.harnessModel.stream(request({
      ...(mode === 'schema' ? { finalOutput: { name: 'object', jsonSchema: { type: 'object', properties: {} } } as const } : {}),
    })))
    expect(events.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)
    provider.destroy()
  })

  it('falls back to GenerateContent when historical tool calls rely on skip_thought_signature_validator', async () => {
    const routes: string[] = []
    const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
      const path = new URL(String(url)).pathname
      routes.push(path)
      const body = await new Response(init?.body).json()
      expect(body.contents[1].parts[0]).toMatchObject({
        functionCall: { name: 'lookup', args: { q: 'vertex' } },
        thoughtSignature: 'skip_thought_signature_validator',
      })
      return sse([generate])
    })
    const vertexCall = { id: 'call_vertex_1', name: 'lookup', arguments: { q: 'vertex' }, argumentsJson: '{"q":"vertex"}' }
    const messages: HarnessModelMessage[] = [
      user('hello'),
      { role: 'assistant', content: [], toolCalls: [vertexCall], providerContinuation: {
        schemaVersion: 1, provider: 'google-vertex', protocol: 'google-generate-content', modelId: 'gemini-4-carbon',
        data: { parts: [{ functionCall: { id: 'call_vertex_1', name: 'lookup', args: { q: 'vertex' } }, thoughtSignature: 'vertex-sig' }], toolCallIds: ['call_vertex_1'] },
      } },
      { role: 'tool', toolResult: { callId: 'call_vertex_1', toolName: 'lookup', status: 'completed', isError: false }, content: [{ type: 'text', text: 'ok' }] },
    ]
    const events = await collect(provider.harnessModel.stream(request({ messages })))
    expect(routes).toEqual(['/v1beta/models/gemini-4-carbon:streamGenerateContent'])
    expect(events.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)
    provider.destroy()
  })

  it('parses SSE HTTP 400 errors and falls back before output on thought_signature rejections', async () => {
    const routes: string[] = []
    const sse400 = (message: string, code = 'invalid_request') => new Response(
      `event: error\ndata: ${JSON.stringify({ error: { message, code }, event_type: 'error' })}\n\n`,
      { status: 400, headers: { 'content-type': 'text/event-stream' } },
    )
    const provider = new GoogleGenerateContentProvider(config, async (url) => {
      const path = new URL(String(url)).pathname
      routes.push(path)
      if (path.endsWith('/interactions')) {
        return sse400('Function call is missing a thought_signature in functionCall parts.')
      }
      return sse([generate])
    })
    const events = await collect(provider.harnessModel.stream(request()))
    expect(routes).toEqual(['/v1beta/interactions', '/v1beta/models/gemini-4-carbon:streamGenerateContent'])
    expect(events.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)

    const nonFallback = new GoogleGenerateContentProvider(config, async () => sse400('API key invalid for billing project.'))
    const blockedEvents = await collect(nonFallback.harnessModel.stream(request()))
    expect(blockedEvents.at(-1)).toMatchObject({ type: 'error', code: 'google_http_400', message: 'API key invalid for billing project.' })
    provider.destroy()
    nonFallback.destroy()
  })
})

it.each([
  [true, { event_type: 'error', error: { code: 'gateway_timeout', message: 'Deadline expired.' } }, 504],
  [true, { event_type: 'error', error: { code: 'too_many_requests', message: 'Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.' } }, 429],
  [true, { event_type: 'error', error: { code: 'quota_exceeded', message: 'Quota exceeded.' } }, 429],
  [true, { event_type: 'error', error: { code: 8, message: 'Resource exhausted.', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3.5s' }] } }, 429],
  [true, { event_type: 'error', error: { message: 'Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.' } }, 429],
  [true, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Try later.' } }, 429],
  [true, { event_type: 'error', error: { code: 'api_error', message: 'Internal server failure.' } }, 500],
  [true, completed('failed', 'failed', { error: { code: 'resource_exhausted', message: 'Try later.' } }), 429],
  [true, completed('failed-plural', 'failed', { errors: [{ code: 'https://ai.google.dev/errors/resource_exhausted', message: 'Quota hit.' }] }), 429],
  [false, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Try later.' } }, 429],
] as const)('preserves Google protocol failures after HTTP acceptance (Interactions %s)', async (store, frame, status) => {
  const provider = new GoogleGenerateContentProvider({ ...config, store }, async () => sse([frame]))
  try {
    const error = (await collect(provider.harnessModel.stream(request()))).at(-1)!
    expect(error).toMatchObject({ type: 'error', code: `google_http_${status}`, retryable: true })
    expect(readProviderRequestFailure(error)?.status).toBe(status)
    if ('error' in frame && 'details' in frame.error) {
      expect(error).toMatchObject({ retryAfterMs: 3_500 })
      expect(readProviderRequestFailure(error)?.retryAfterMs).toBe(3_500)
    }
  } finally { provider.destroy() }
})

it('auto-retries mid-turn Interactions 429 errors in HarnessCore while retaining previous_interaction_id delta', async () => {
  const bodies: CapturedBody[] = []
  let hop2Attempts = 0
  const provider = new GoogleGenerateContentProvider({
    provider: 'google-vertex',
    apiKey: 'vertex-cloud-key',
    baseUrl: googleVertexBaseUrl('test-project', 'global'),
    model: 'google/gemini-4-hydrogen',
    providerFetch: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as CapturedBody
      bodies.push(parsed)
      if (!parsed.previous_interaction_id) {
        return sse([
          created('int_hop_1'),
          ...args('call_read_1'),
          completed('int_hop_1', 'requires_action'),
        ])
      }
      hop2Attempts += 1
      if (hop2Attempts === 1) {
        return sse([
          created('int_hop_2_failed'),
          start(0, { type: 'thought' }),
          delta(0, { type: 'thought_summary', content: { type: 'text', text: 'Checking second file...' } }),
          {
            event_type: 'error',
            error: {
              code: 'too_many_requests',
              message: 'Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.',
            },
          },
        ])
      }
      return sse([
        created('int_hop_2'),
        ...textOutput('两个文件已完成概括。'),
        completed('int_hop_2', 'completed'),
      ])
    },
  })

  try {
    const core = createHarnessCore({
      model: provider.harnessModel,
      compactor: null,
      config: { retry: { maxAttempts: 3, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 } },
      tools: [{
        name: 'lookup',
        description: 'Look up',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        execute: async () => ({ status: 'completed', isError: false, content: [{ type: 'text', text: 'package.json content' }] }),
      }],
    })
    const events = await collect(core.runTurn({
      sessionId: 'vertex-429-recovery',
      message: [{ type: 'text', text: '按顺序读取并概括' }],
      hostedTools: [{ profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID, capability: 'web.search' }],
    }))
    expect(events.some(e => e.type === 'retry_scheduled' && e.code === 'google_http_429')).toBe(true)
    expect(events.some(e => e.type === 'attempt_reset' && e.reason === 'transient_retry')).toBe(true)
    const terminal = events.at(-1)
    expect(terminal).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(terminal && 'outcome' in terminal ? terminal.outcome : undefined).toBeUndefined()
    expect(bodies).toHaveLength(3)
    expect(bodies[1]?.previous_interaction_id).toBe('int_hop_1')
    expect(bodies[2]?.previous_interaction_id).toBe('int_hop_1')
    expect(bodies[2]?.input).toHaveLength(1)
  } finally {
    provider.destroy()
  }
})

it('marks mid-stream Interactions failures non-retryable once hosted google_search activity has started', async () => {
  const provider = new GoogleGenerateContentProvider(config, async () => sse([
    created('int_search'),
    start(0, { type: 'google_search_call', arguments: { queries: ['vertex 429'] } }),
    { event_type: 'error', error: { code: 'too_many_requests', message: 'Resource exhausted.' } },
  ]))
  try {
    const events = await collect(provider.harnessModel.stream(request({
      hostedTools: [{ profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID, capability: 'web.search' }],
    })))
    const error = events.at(-1)!
    expect(error).toMatchObject({ type: 'error', code: 'google_http_429', retryable: false })
    expect(readProviderRequestFailure(error)).toMatchObject({ status: 429, activityObserved: true })
  } finally {
    provider.destroy()
  }
})

it('strips bare empty text parts from Vertex GenerateContent history, empty tool results, and empty stream steps', async () => {
  const bodies: CapturedBody[] = []
  const vertexBaseUrl = googleVertexBaseUrl('primeval-project', 'global')
  const { fingerprintProviderContinuationEndpoint } = await import('../protocol/provider-continuation')
  const endpointScope = fingerprintProviderContinuationEndpoint(new URL(vertexBaseUrl).href)
  const vertexProvider = new GoogleGenerateContentProvider({
    provider: 'google-vertex',
    apiKey: 'vertex-cloud-key',
    baseUrl: vertexBaseUrl,
    model: 'google/gemini-4-carbon',
  }, async (_url, init) => {
    bodies.push(await new Response(init?.body).json())
    return sse([
      created('vertex-clean-1'),
      start(0, { type: 'thought', summary: [{ type: 'text', text: '' }] }),
      delta(0, { type: 'thought_summary', content: { type: 'text', text: '' } }),
      delta(0, { type: 'thought_signature', signature: 'sig-empty-thought' }),
      stop(0),
      start(1, { type: 'model_output', content: [{ type: 'text', text: '' }] }),
      stop(1),
      start(2, { type: 'model_output' }),
      delta(2, { type: 'text', text: '技能文档已整理完毕。' }),
      stop(2),
      completed('vertex-clean-1', 'completed'),
    ])
  })

  try {
    const historicalCall = {
      id: 'call_script_1',
      name: 'lookup',
      arguments: { q: 'skills' },
      argumentsJson: '{"q":"skills"}',
    }
    const emptyOutputCall = {
      id: 'call_script_2',
      name: 'lookup',
      arguments: { q: 'empty' },
      argumentsJson: '{"q":"empty"}',
    }
    const jsonWithEmptyArrays = '{"value":{"existing":{"data":{"incompleteSources":[]}}},"logs":[]}'
    const messages: HarnessModelMessage[] = [
      user('梳理经验并写成技能文档'),
      {
        role: 'assistant',
        content: [],
        toolCalls: [historicalCall, emptyOutputCall],
        providerContinuation: {
          schemaVersion: 1,
          provider: 'google-vertex',
          protocol: 'google-generate-content',
          modelId: 'gemini-4-carbon',
          data: {
            parts: [
              {
                functionCall: { id: 'call_script_1', name: 'lookup', args: { q: 'skills' } },
                thoughtSignature: 'vertex-thought-sig-1',
              },
              {
                functionCall: { id: 'call_script_2', name: 'lookup', args: { q: 'empty' } },
              },
              { text: '' },
            ],
            toolCallIds: ['call_script_1', 'call_script_2'],
            finishReason: 'STOP',
            endpointScope,
          },
        },
      },
      {
        role: 'tool',
        toolResult: { callId: 'call_script_1', toolName: 'lookup', status: 'completed', isError: false },
        content: [{ type: 'text', text: jsonWithEmptyArrays }],
      },
      {
        role: 'tool',
        toolResult: { callId: 'call_script_2', toolName: 'lookup', status: 'completed', isError: false },
        content: [{ type: 'text', text: '' }],
      },
    ]

    const events = await collect(vertexProvider.harnessModel.stream(request({ turnId: 'vt-legacy', messages })))
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['技能文档已整理完毕。'])
    expect(bodies[0]!.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: '梳理经验并写成技能文档' }] },
      { type: 'thought', signature: 'vertex-thought-sig-1' },
      { type: 'function_call', id: 'call_script_1', name: 'lookup', arguments: { q: 'skills' } },
      { type: 'function_call', id: 'call_script_2', name: 'lookup', arguments: { q: 'empty' } },
      { type: 'function_result', call_id: 'call_script_1', name: 'lookup', result: { result: jsonWithEmptyArrays } },
      { type: 'function_result', call_id: 'call_script_2', name: 'lookup', result: {} },
    ])
    expect(JSON.stringify(bodies[0])).not.toContain('"text":""')

    const settledContinuation = events.find(e => e.type === 'provider_continuation')?.continuation
    expect(settledContinuation?.data.steps).toEqual([
      { type: 'thought', signature: 'sig-empty-thought' },
      { type: 'model_output', content: [{ type: 'text', text: '技能文档已整理完毕。' }] },
    ])

    // Also sanitize already-persisted Interactions steps containing empty text blocks on full replay.
    const persistedLegacyAssistant: HarnessModelMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: '技能文档已整理完毕。' }],
      providerContinuation: settledContinuation && {
        ...settledContinuation,
        data: {
          ...settledContinuation.data,
          steps: [
            { type: 'thought', signature: 'sig-empty-thought', summary: [{ type: 'text', text: '' }] },
            { type: 'model_output', content: [{ type: 'text', text: '' }] },
            { type: 'model_output', content: [{ type: 'text', text: '技能文档已整理完毕。' }] },
          ],
        },
      },
    }
    await collect(vertexProvider.harnessModel.stream(request({
      sessionId: 'replayed-session',
      turnId: 'vt-replay',
      messages: [...messages, persistedLegacyAssistant, user('继续')],
    })))
    expect(JSON.stringify(bodies[1])).not.toContain('"text":""')
    expect(bodies[1]!.input.slice(-3)).toEqual([
      { type: 'thought', signature: 'sig-empty-thought' },
      { type: 'model_output', content: [{ type: 'text', text: '技能文档已整理完毕。' }] },
      { type: 'user_input', content: [{ type: 'text', text: '继续' }] },
    ])
  } finally {
    vertexProvider.destroy()
  }
})

it.each([
  'Missing text in content of type text.',
  "Invalid function_response.response: field `value.existing.data.incompleteSources` has an empty value. All values must have a type (null, bool, number, string, list, or object).",
])('falls back to GenerateContent before output on HTTP 400 (%s)', async errorMessage => {
  const routes: string[] = []
  const provider = new GoogleGenerateContentProvider(config, async url => {
    const path = new URL(String(url)).pathname
    routes.push(path)
    if (path.endsWith('/interactions')) {
      return new Response(
        JSON.stringify({ error: { code: 400, message: errorMessage } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    return sse([generate])
  })
  try {
    const events = await collect(provider.harnessModel.stream(request()))
    expect(routes).toEqual(['/v1beta/interactions', '/v1beta/models/gemini-4-carbon:streamGenerateContent'])
    expect(events.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)
  } finally {
    provider.destroy()
  }
})

it('reports initial_input_tokens as requestInputTokens with billing scope on multi-step and multi-hop Interactions responses', async () => {
  const provider = new GoogleGenerateContentProvider(config, async () => sse([
    created('int-initial-1'),
    start(0, { type: 'model_output' }),
    delta(0, { type: 'text', text: 'verified' }),
    stop(0),
    completed('int-initial-1', 'completed', {
      usage: {
        initial_input_tokens: 120,
        total_input_tokens: 340,
        total_tool_use_tokens: 20,
        total_output_tokens: 45,
        total_thought_tokens: 15,
        total_cached_tokens: 30,
        total_tokens: 420,
      },
    }),
  ]))
  try {
    const events = await collect(provider.harnessModel.stream(request()))
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      final: true,
      usage: {
        inputTokensScope: 'billing',
        requestInputTokens: 120,
        inputTokens: 360,
        outputTokens: 60,
        reasoningOutputTokens: 15,
        cachedInputTokens: 30,
        totalTokens: 420,
      },
    })
  } finally {
    provider.destroy()
  }

  let hop = 0
  const multiHopProvider = new GoogleGenerateContentProvider(config, async () => {
    hop += 1
    if (hop === 1) {
      return sse([
        created('int-hop-a'),
        start(0, { type: 'model_output' }),
        delta(0, { type: 'text', text: 'part1-' }),
        completed('int-hop-a', 'requires_continuation', {
          continuation_token: 'tok-hop-2',
          usage: { initial_input_tokens: 90, total_input_tokens: 180, total_output_tokens: 10, total_tokens: 190 },
        }),
      ])
    }
    return sse([
      created('int-hop-b'),
      delta(0, { type: 'text', text: 'part2' }),
      stop(0),
      completed('int-hop-b', 'completed', {
        usage: { initial_input_tokens: 200, total_input_tokens: 210, total_output_tokens: 12, total_tokens: 222 },
      }),
    ])
  })
  try {
    const events = await collect(multiHopProvider.harnessModel.stream(request()))
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('part1-part2')
    expect(events.find(e => e.type === 'usage')).toEqual({
      type: 'usage',
      final: true,
      usage: {
        inputTokensScope: 'billing',
        requestInputTokens: 90,
        inputTokens: 390,
        outputTokens: 22,
        totalTokens: 412,
      },
    })
  } finally {
    multiHopProvider.destroy()
  }
})

it('projects Gemini 4 budgetTokens into Interactions generation_config.thinking_level instead of dropping thinking config', async () => {
  const bodies: Array<Record<string, unknown>> = []
  const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
    bodies.push(await new Response(init?.body).json() as Record<string, unknown>)
    return sse([
      created('int-budget'),
      start(0, { type: 'model_output' }),
      delta(0, { type: 'text', text: 'ok' }),
      stop(0),
      completed('int-budget', 'completed'),
    ])
  })
  try {
    await collect(provider.harnessModel.stream(request({
      reasoning: { enabled: true, effort: 'high', budgetTokens: 2048, summary: 'auto' },
    })))
    expect(bodies[0]?.generation_config).toEqual({
      thinking_level: 'medium',
      thinking_summaries: 'auto',
    })
  } finally {
    provider.destroy()
  }
})

it('preserves consecutive assistant messages without dropping turns or shifting tool call IDs in Interactions projection', async () => {
  const bodies: CapturedBody[] = []
  let callCount = 0
  const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
    bodies.push(await new Response(init?.body).json() as CapturedBody)
    callCount += 1
    if (callCount === 1) {
      return sse([created('merged-int-1'), ...textOutput('aligned'), completed('merged-int-1', 'completed')])
    }
    if (callCount === 2) {
      return sse([
        created('merged-int-2'),
        start(0, { type: 'model_output' }),
        delta(0, { type: 'text', text: 'second consecutive assistant note' }),
        stop(0),
        start(1, { type: 'function_call', name: 'lookup', id: 'call_after_merge', arguments: {} }),
        delta(1, { type: 'arguments_delta', arguments: '{"q":"hz"}' }),
        stop(1),
        completed('merged-int-2', 'requires_action'),
      ])
    }
    return sse([created('merged-int-3'), ...textOutput('done'), completed('merged-int-3', 'completed')])
  })
  try {
    const firstTurnEvents = await collect(provider.harnessModel.stream(request({ sessionId: 'seed-1', turnId: 't-merge-1', messages: [user('start')] })))
    const firstContinuation = firstTurnEvents.find(e => e.type === 'provider_continuation')?.continuation
    const secondTurnEvents = await collect(provider.harnessModel.stream(request({ sessionId: 'seed-2', turnId: 't-merge-2', messages: [user('seed')] })))
    const secondContinuation = secondTurnEvents.find(e => e.type === 'provider_continuation')?.continuation
    const secondCalls = secondTurnEvents.filter(e => e.type === 'tool_call').map(e => e.call)
    const messages: HarnessModelMessage[] = [
      user('start'),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'aligned' }],
        providerContinuation: firstContinuation,
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'second consecutive assistant note' }],
        toolCalls: secondCalls,
        providerContinuation: secondContinuation,
      },
      {
        role: 'tool',
        toolResult: { callId: secondCalls[0]!.id, toolName: 'lookup', status: 'completed', isError: false },
        content: [{ type: 'text', text: 'result-hz' }],
      },
      user('continue'),
    ]
    await collect(provider.harnessModel.stream(request({ sessionId: 'merge-replay', turnId: 't-merge-3', messages })))
    expect(bodies[2]?.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'start' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'aligned' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'second consecutive assistant note' }] },
      { type: 'function_call', id: 'call_after_merge', name: 'lookup', arguments: { q: 'hz' } },
      { type: 'function_result', call_id: 'call_after_merge', name: 'lookup', result: [{ type: 'text', text: 'result-hz' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'continue' }] },
    ])
  } finally {
    provider.destroy()
  }
})

it('coalesces multi-chunk generateContent thought parts into one signed ThoughtStep when replaying on Interactions', async () => {
  const bodies: CapturedBody[] = []
  const provider = new GoogleGenerateContentProvider(config, async (_url, init) => {
    bodies.push(await new Response(init?.body).json() as CapturedBody)
    return sse([created('int-thought-replay'), ...textOutput('replayed'), completed('int-thought-replay', 'completed')])
  })
  try {
    const gcContinuation = createProviderContinuation(googleContinuationScope(config), {
      parts: [
        { thought: true, text: 'Step 1. ' },
        { thought: true, text: '' },
        { thought: true, text: 'Step 2.' },
        { thought: true, text: ' Done.', thoughtSignature: 'sig-thought-final' },
        { text: 'Visible answer' },
      ],
      toolCallIds: [],
      finishReason: 'STOP',
    })
    const messages: HarnessModelMessage[] = [
      user('Solve'),
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Visible answer' }],
        providerContinuation: gcContinuation,
      },
      user('Follow up'),
    ]
    await collect(provider.harnessModel.stream(request({ sessionId: 'thought-coalesce', turnId: 't-tc', messages })))
    expect(bodies[0]?.input).toEqual([
      { type: 'user_input', content: [{ type: 'text', text: 'Solve' }] },
      {
        type: 'thought',
        signature: 'sig-thought-final',
        summary: [{ type: 'text', text: 'Step 1. Step 2. Done.' }],
      },
      { type: 'model_output', content: [{ type: 'text', text: 'Visible answer' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Follow up' }] },
    ])
  } finally {
    provider.destroy()
  }
})

it('preserves real thoughtSignature when falling back from Interactions to generateContent and publishes manifest once across continuation hops', async () => {
  const bodies: Array<Record<string, unknown>> = []
  let hop = 0
  const provider = new GoogleGenerateContentProvider(config, async (url, init) => {
    const path = new URL(String(url)).pathname
    const body = await new Response(init?.body).json() as Record<string, unknown>
    bodies.push({ path, ...body })
    if (path.endsWith('/interactions')) {
      hop += 1
      if (hop === 1) {
        return sse([
          created('int-hop-1'),
          start(0, { type: 'thought' }),
          delta(0, { type: 'thought_summary', content: { type: 'text', text: 'Plan A' } }),
          delta(0, { type: 'thought_signature', signature: 'sig-interactions-real' }),
          stop(0),
          completed('int-hop-1', 'requires_continuation', { continuation_token: 'tok-1' }),
        ])
      }
      return sse([
        created('int-hop-2'),
        start(0, { type: 'model_output' }),
        delta(0, { type: 'text', text: 'Answer 1' }),
        stop(0),
        completed('int-hop-2', 'completed'),
      ])
    }
    return sse([generate])
  })
  try {
    const req1 = request({ sessionId: 'int-fallback-sig', turnId: 't-1', messages: [user('First')] })
    const manifests: unknown[] = []
    const stop = observeProviderRequestManifests(req1.cacheHint, manifest => { manifests.push(manifest) })
    const events1 = await collect(provider.harnessModel.stream(req1))
    stop()
    expect(manifests).toHaveLength(1)
    const continuation = events1.find(event => event.type === 'provider_continuation')
    expect(continuation).toBeDefined()

    const req2 = request({
      sessionId: 'int-fallback-sig',
      turnId: 't-2',
      finalOutput: {
        name: 'summary',
        jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      },
      messages: [
        user('First'),
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Answer 1' }],
          providerContinuation: (continuation as Extract<HarnessModelEvent, { type: 'provider_continuation' }>).continuation,
        },
        user('Summarize'),
      ],
    })
    await collect(provider.harnessModel.stream(req2))
    const fallbackBody = bodies.at(-1) as { path?: string; contents?: Array<{ role: string; parts: Array<Record<string, unknown>> }> }
    expect(fallbackBody.path).toContain(':streamGenerateContent')
    const modelTurn = fallbackBody.contents?.find(c => c.role === 'model')
    expect(modelTurn?.parts).toContainEqual({ thought: true, text: 'Plan A', thoughtSignature: 'sig-interactions-real' })
    expect(JSON.stringify(modelTurn?.parts)).not.toContain('skip_thought_signature_validator')
  } finally {
    provider.destroy()
  }
})

it('routes stateless compaction turns directly to streamGenerateContent on Vertex and AI Studio unless Interactions is explicitly configured', async () => {
  const vertexPaths: string[] = []
  const vertexProvider = new GoogleGenerateContentProvider({
    provider: 'google-vertex',
    apiKey: 'vertex-cloud-key',
    baseUrl: googleVertexBaseUrl('compact-proj', 'global'),
    model: 'google/gemini-helium',
  }, async url => {
    vertexPaths.push(new URL(String(url)).pathname)
    return sse([generate])
  })
  const studioPaths: string[] = []
  const studioProvider = new GoogleGenerateContentProvider({
    ...config,
    model: 'gemini-helium',
  }, async url => {
    studioPaths.push(new URL(String(url)).pathname)
    return sse([generate])
  })
  const explicitPaths: string[] = []
  const explicitProvider = new GoogleGenerateContentProvider({
    provider: 'google-vertex',
    apiKey: 'vertex-cloud-key',
    baseUrl: googleVertexBaseUrl('compact-proj', 'global'),
    model: 'google/gemini-helium',
    openaiProtocol: 'google_interactions',
  }, async url => {
    explicitPaths.push(new URL(String(url)).pathname)
    return sse([created('i-compact'), ...textOutput('summary'), completed('i-compact', 'completed')])
  })
  try {
    const compactReq = request({
      sessionId: 'compact-session',
      turnId: 'compaction:compaction-1',
      modelId: 'google/gemini-helium',
      trailingUserInstruction: 'Summarize this conversation.',
    })
    const vertexEvents = await collect(vertexProvider.harnessModel.stream(compactReq))
    expect(vertexEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(vertexPaths).toEqual(['/v1beta1/projects/compact-proj/locations/global/publishers/google/models/gemini-helium:streamGenerateContent'])

    const studioEvents = await collect(studioProvider.harnessModel.stream({ ...compactReq, modelId: 'gemini-helium' }))
    expect(studioEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(studioPaths).toEqual(['/v1beta/models/gemini-helium:streamGenerateContent'])

    const explicitEvents = await collect(explicitProvider.harnessModel.stream(compactReq))
    expect(explicitEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(explicitPaths).toEqual(['/v1beta1/projects/compact-proj/locations/global/interactions'])
  } finally {
    vertexProvider.destroy()
    studioProvider.destroy()
    explicitProvider.destroy()
  }
})

it.each([
  [404, 'Publisher Model `projects/v-proj/locations/global/publishers/google/models/gemini-helium` was not found or your project does not have access to it.'],
  [400, 'Model gemini-helium is not supported by the Interactions API in this project.'],
] as const)('falls back to streamGenerateContent and caches Vertex model rejection (%i) without affecting sibling models or parameter errors', async (status, message) => {
  const paths: string[] = []
  const sharedFetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    if (path.endsWith('/interactions')) {
      const body = await new Response(init?.body).json() as { model?: string }
      if (body.model === 'gemini-helium') return Response.json({ error: { message } }, { status })
      return sse([created('h-1'), ...textOutput('hydrogen-ok'), completed('h-1', 'completed')])
    }
    return sse([generate])
  }
  const baseCfg = {
    provider: 'google-vertex',
    apiKey: 'vertex-cloud-key',
    baseUrl: googleVertexBaseUrl('v-proj', 'global'),
    model: 'google/gemini-helium',
  }
  const heliumProvider = new GoogleGenerateContentProvider(baseCfg, sharedFetch)
  const heliumNextProvider = new GoogleGenerateContentProvider(baseCfg, sharedFetch)
  const hydrogenProvider = new GoogleGenerateContentProvider({ ...baseCfg, model: 'google/gemini-4-hydrogen' }, sharedFetch)
  const paramErrorPaths: string[] = []
  const paramErrorProvider = new GoogleGenerateContentProvider(baseCfg, async url => {
    paramErrorPaths.push(new URL(String(url)).pathname)
    return Response.json({ error: { message: 'Invalid value for generation_config.thinking_level in Interactions' } }, { status: 400 })
  })
  try {
    const first = await collect(heliumProvider.harnessModel.stream(request({ sessionId: 'vh-1', turnId: 't1', modelId: 'google/gemini-helium' })))
    expect(first.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)

    // Second provider sharing the same host fetch reuses the cached unsupported entry for gemini-helium.
    const second = await collect(heliumNextProvider.harnessModel.stream(request({ sessionId: 'vh-2', turnId: 't2', modelId: 'google/gemini-helium' })))
    expect(second.some(e => e.type === 'text_delta' && e.delta === 'fallback')).toBe(true)

    // Sibling model on the same Vertex endpoint still uses Interactions.
    const sibling = await collect(hydrogenProvider.harnessModel.stream(request({ sessionId: 'vh-3', turnId: 't3', modelId: 'google/gemini-4-hydrogen' })))
    expect(sibling.some(e => e.type === 'text_delta' && e.delta === 'hydrogen-ok')).toBe(true)

    expect(paths).toEqual([
      '/v1beta1/projects/v-proj/locations/global/interactions',
      '/v1beta1/projects/v-proj/locations/global/publishers/google/models/gemini-helium:streamGenerateContent',
      '/v1beta1/projects/v-proj/locations/global/publishers/google/models/gemini-helium:streamGenerateContent',
      '/v1beta1/projects/v-proj/locations/global/interactions',
    ])

    // Parameter validation errors on Vertex Interactions still surface directly without falling back.
    const rejected = await collect(paramErrorProvider.harnessModel.stream(request({ sessionId: 'vh-4', turnId: 't4', modelId: 'google/gemini-helium' })))
    expect(rejected.at(-1)).toMatchObject({ type: 'error', code: 'google_http_400' })
    expect(paramErrorPaths).toEqual(['/v1beta1/projects/v-proj/locations/global/interactions'])
  } finally {
    heliumProvider.destroy()
    heliumNextProvider.destroy()
    hydrogenProvider.destroy()
    paramErrorProvider.destroy()
  }
})
