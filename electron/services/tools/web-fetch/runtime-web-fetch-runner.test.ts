// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Socket } from 'node:net'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import { brotliCompressSync, deflateSync, gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { safeRuntimeWebFetchCapabilityDataForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'

const processPort = vi.hoisted(() => ({ exec: vi.fn(), executable: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: processPort.exec }))
vi.mock('../runtime-command/runtime-executable-resolver', () => ({ resolveRuntimeExecutable: processPort.executable }))

import { resolveGitHubCliAuthorization } from './runtime-web-fetch-github-auth'
import {
  fetchPublicWebAsset,
  runWebFetchObservation,
  runtimeWebFetchManagedAssetPort,
  type RuntimeWebFetchTransport,
} from './runtime-web-fetch-runner'
import { clearAllRuntimeWebFetchSnapshots } from './runtime-web-fetch-snapshots'

function response(body: string, contentType = 'text/plain') {
  const bodyBytes = new TextEncoder().encode(body)
  return {
    status: 200,
    ok: true,
    headers: { get: (name: string) => name.toLowerCase() === 'content-type' ? contentType : null },
    bodyBytes,
    text: body,
    bytes: bodyBytes.byteLength,
    truncated: false,
  }
}

function observeBytes(body: Uint8Array, contentType: string, transport: 'direct' | 'injected', contentEncoding?: string, chunkSize?: number) {
  if (transport === 'direct') {
    vi.spyOn(http, 'request').mockImplementation((...args) => {
      const listener = args.at(-1)
      if (typeof listener !== 'function') throw new Error('Expected an HTTP response listener.')
      const reply = new http.IncomingMessage(new Socket())
      reply.statusCode = 200
      reply.headers = { 'content-type': contentType, ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}) }
      const request = new EventEmitter() as http.ClientRequest
      request.end = () => request
      request.destroy = () => { reply.destroy(); return request }
      queueMicrotask(() => {
        listener(reply)
        if (chunkSize !== undefined) {
          let offset = 0
          const pump = () => {
            if (reply.destroyed) return
            if (offset >= body.byteLength) { reply.push(null); return }
            reply.push(body.subarray(offset, offset + chunkSize))
            offset += chunkSize
            setImmediate(pump)
          }
          pump()
          return
        }
        reply.push(body.subarray(0, 4))
        reply.push(body.subarray(4))
        reply.push(null)
      })
      return request
    })
  }
  return runWebFetchObservation({
    sessionId: 'web-decoding-test',
    url: 'http://example.com/page',
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    ...(transport === 'injected' ? {
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.subarray(0, 4))
          controller.enqueue(body.subarray(4))
          controller.close()
        },
      }), { headers: { 'content-type': contentType } }),
    } : {}),
  })
}

function openFixtureAsset(stream: Readable, status: number, headers: http.IncomingHttpHeaders, signal = new AbortController().signal) {
  const incoming = Object.assign(stream, { statusCode: status, headers }) as http.IncomingMessage
  vi.spyOn(https, 'request').mockImplementation((...args) => {
    const listener = args.at(-1)
    if (typeof listener !== 'function') throw new Error('Expected an HTTPS response handler.')
    const request = new EventEmitter() as http.ClientRequest
    request.end = () => { queueMicrotask(() => listener(incoming)); return request }
    request.destroy = () => { incoming.destroy(); return request }
    return request
  })
  return fetchPublicWebAsset({
    url: 'https://example.com/favicon.ico', signal, accept: 'image/*',
    acceptsContentType: value => value?.startsWith('image/') === true,
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
  })
}

describe('runtime web fetch runner', () => {
  beforeEach(() => {
    processPort.exec.mockReset()
    processPort.executable.mockReset().mockReturnValue({ status: 'unavailable' })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    clearAllRuntimeWebFetchSnapshots()
  })

  it('delivers asset headers before the body finishes and streams decoded gzip bytes', async () => {
    const source = new PassThrough()
    const expected = Buffer.alloc(256 * 1024 + 31, 0x63)
    const wire = gzipSync(expected)
    const res = await openFixtureAsset(source, 200, {
      'content-type': 'image/png', 'content-encoding': 'gzip', 'content-length': String(wire.length),
    })
    expect(res?.ok).toBe(true)
    expect(res?.headers.get('content-length')).toBeNull()
    const received = new Response(res!.body).arrayBuffer()
    for (let offset = 0; offset < wire.length; offset += 23) {
      source.write(wire.subarray(offset, offset + 23))
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    source.end()
    expect(Buffer.from(await received).equals(expected)).toBe(true)
  })

  it.each(['identity', 'gzip'])('backpressures an unread %s asset and closes the source on reader cancellation', async coding => {
    const bytes = randomBytes(16 * 1024)
    const chunk = coding === 'gzip' ? gzipSync(bytes) : bytes
    const bridge = vi.spyOn(Readable, 'toWeb')
    let pulled = 0
    const source = Readable.from(function* () {
      while (pulled < 256) { pulled++; yield chunk }
    }(), { objectMode: false, highWaterMark: chunk.length })
    const closed = new Promise<void>(resolve => { source.once('close', resolve) })
    const res = await openFixtureAsset(source, 200, { 'content-type': 'image/png', 'content-encoding': coding })
    const reader = res!.body!.getReader()
    expect((await reader.read()).value?.byteLength).toBeGreaterThan(0)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(bridge.mock.calls[0]?.[0].isPaused()).toBe(true)
    expect(pulled).toBeLessThan(256)
    await reader.cancel()
    await closed
    expect(source.destroyed).toBe(true)
  })

  it('aborts a compressed asset that has returned headers without a reader and rejects truncated gzip', async () => {
    const controller = new AbortController()
    const source = new PassThrough()
    const closed = new Promise<void>(resolve => { source.once('close', resolve) })
    const res = await openFixtureAsset(source, 200, { 'content-type': 'image/png', 'content-encoding': 'gzip' }, controller.signal)
    controller.abort()
    await closed
    await expect(res!.body!.getReader().read()).rejects.toThrow()
    expect(source.destroyed).toBe(true)

    const truncatedSource = new PassThrough()
    const truncatedRes = await openFixtureAsset(truncatedSource, 200, { 'content-type': 'image/png', 'content-encoding': 'gzip' })
    const read = new Response(truncatedRes!.body).arrayBuffer()
    truncatedSource.end(gzipSync(Buffer.from('image fixture')).subarray(0, -4))
    await expect(read).rejects.toThrow()
  })

  it.each([[302, 'image/png'], [200, 'text/plain'], [404, 'image/png']] as const)(
    'discards status %s with %s before consuming the asset', async (status, contentType) => {
      const read = vi.fn()
      const source = new Readable({ read })
      const res = await openFixtureAsset(source, status, { 'content-type': contentType, location: '/next.png' })
      expect(res?.status).toBe(status)
      expect(res?.body).toBeNull()
      expect(source.destroyed).toBe(true)
      expect(read).not.toHaveBeenCalled()
    },
  )

  it.each(['cancel', 'timeout'] as const)('stops an unfinished injected response body on explicit %s', async kind => {
    vi.useFakeTimers()
    const controller = new AbortController(), cancelled = vi.fn()
    let opened!: () => void
    const started = new Promise<void>(resolve => { opened = resolve })
    const pending = runWebFetchObservation({
      url: 'https://example.com/page', signal: controller.signal,
      ...(kind === 'timeout' ? { timeoutMs: 25 } : {}), resolver: async () => [{ address: '93.184.216.34' }],
      fetchImpl: async () => { opened(); return new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('partial')) }, cancel: cancelled }), { headers: { 'Content-Type': 'text/plain' } }) },
    })
    await started
    if (kind === 'cancel') controller.abort()
    else await vi.advanceTimersByTimeAsync(26)
    expect(await pending).toMatchObject({ ok: false, ...(kind === 'cancel' ? { reasonCode: 'web_fetch_cancelled' } : { status: 'timeout' }) })
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('follows same-host and unauthenticated public cross-host redirects while detecting loops', async () => {
    const input = { url: 'https://example.com/start', resolver: async () => [{ address: '93.184.216.34', family: 4 }] }
    let steps = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      steps += 1
      return steps <= 8
        ? new Response(null, { status: 302, headers: { location: '/hop-' + steps } })
        : new Response('final content', { headers: { 'content-type': 'text/plain' } })
    })
    expect(await runWebFetchObservation({ ...input, fetchImpl })).toMatchObject({ ok: true, excerpt: 'final content' })
    expect(fetchImpl).toHaveBeenCalledTimes(9)

    fetchImpl.mockReset().mockResolvedValue(new Response(null, { status: 302, headers: { location: '/start#another-fragment' } }))
    expect(await runWebFetchObservation({ ...input, fetchImpl })).toMatchObject({ ok: false, reasonCode: 'web_fetch_redirect_loop' })
    expect(fetchImpl).toHaveBeenCalledOnce()

    const crossHostFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 301, headers: { location: 'https://www.example.com/docs' } }))
      .mockResolvedValueOnce(new Response('Redirected public docs', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } }))
    expect(await runWebFetchObservation({
      url: 'https://example.com/docs', resolver: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl: crossHostFetch,
    })).toMatchObject({ ok: true, status: 'completed', url: 'https://example.com/docs', finalUrl: 'https://www.example.com/docs', excerpt: 'Redirected public docs' })
    expect(crossHostFetch).toHaveBeenCalledTimes(2)
  })

  it('uses Host-resolved GitHub authentication without leaking it, blocks cross-host credential redirects, and honors cancellation', async () => {
    const authorization = vi.fn(async () => 'Bearer host-only-test-token')
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"name":"public-repo","description":"' + 'x'.repeat(5000) + '"}', {
      headers: { 'content-type': 'application/json', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999' },
    }))
    const result = await runWebFetchObservation({
      sessionId: 'github-auth', url: 'https://api.github.com/repos/example/project',
      resolver: async () => [{ address: '140.82.114.5', family: 4 }], fetchImpl, githubAuthorizationResolver: authorization,
    })
    expect(authorization).toHaveBeenCalledOnce()
    expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer host-only-test-token')
    expect(result).toMatchObject({ ok: true, authentication: 'github_cli', rateLimit: { limit: 5000, remaining: 4999 } })
    expect(JSON.stringify(result)).not.toContain('host-only-test-token')
    const tail = await runWebFetchObservation({ sessionId: 'github-auth', ...result.nextFetch!, fetchImpl, githubAuthorizationResolver: authorization })
    expect(tail.sourceVersion).toBe(result.sourceVersion)
    expect(JSON.stringify(tail)).not.toContain('host-only-test-token')
    expect(authorization).toHaveBeenCalledOnce()
    expect(fetchImpl).toHaveBeenCalledOnce()

    for (const url of ['https://example.org/api', 'http://api.github.com/repos/example/project']) {
      const unusedAuth = vi.fn(async () => 'Bearer host-only-test-token')
      const pubFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('Public text', { headers: { 'content-type': 'text/plain' } }))
      await runWebFetchObservation({ url, resolver: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl: pubFetch, githubAuthorizationResolver: unusedAuth })
      expect(unusedAuth).not.toHaveBeenCalled()
      expect(new Headers(pubFetch.mock.calls[0]![1]?.headers).has('authorization')).toBe(false)
    }

    const redirectFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 302, headers: { location: 'https://other.example.net/collect', 'content-type': 'text/plain' } }))
    const blocked = await runWebFetchObservation({
      url: 'https://api.github.com/repos/example/project',
      resolver: async () => [{ address: '140.82.114.5', family: 4 }], fetchImpl: redirectFetch, githubAuthorizationResolver: authorization,
    })
    expect(blocked.status).toBe('blocked')
    expect(redirectFetch).toHaveBeenCalledOnce()
    expect(JSON.stringify(blocked)).not.toContain('host-only-test-token')

    const controller = new AbortController()
    const neverFetch = vi.fn<typeof fetch>()
    expect((await runWebFetchObservation({
      url: 'https://api.github.com/repos/example/project', signal: controller.signal,
      resolver: async () => [{ address: '140.82.114.5', family: 4 }], fetchImpl: neverFetch,
      githubAuthorizationResolver: async () => { controller.abort(); return 'Bearer host-only-test-token' },
    })).ok).toBe(false)
    expect(neverFetch).not.toHaveBeenCalled()
  })

  it.each([403, 429])('preserves recovery timing for an HTTP %s rate limit', async status => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"message":"API rate limit exceeded"}', {
      status,
      headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1792594206' },
    }))
    const result = await runWebFetchObservation({
      url: 'https://api.github.com/repos/example/project', resolver: async () => [{ address: '140.82.114.5', family: 4 }], fetchImpl,
    })
    expect(result).toMatchObject({
      ok: false, status: 'failed', reasonCode: 'web_fetch_rate_limited', retryable: true,
      retryAfterSeconds: 60, rateLimit: { limit: 60, remaining: 0, resetAt: '2026-10-21T14:50:06.000Z' },
    })
    expect(result.message).toContain('rate limit')
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('recognizes GitHub secondary throttling without mistaking an ordinary forbidden response for a rate limit', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{"message":"You have exceeded a secondary rate limit."}', {
      status: 403, headers: { 'content-type': 'application/json', 'retry-after': '10' },
    })).mockResolvedValueOnce(new Response('{"message":"Resource not accessible"}', { status: 403, headers: { 'content-type': 'application/json' } }))
    const input = { url: 'https://api.github.com/repos/example/project', resolver: async () => [{ address: '140.82.114.5', family: 4 }], fetchImpl }
    expect(await runWebFetchObservation(input)).toMatchObject({ reasonCode: 'web_fetch_rate_limited', retryable: true, retryAfterSeconds: 10 })
    expect(await runWebFetchObservation(input)).toMatchObject({ reasonCode: 'web_fetch_http_error', retryable: false })
  })

  it.each([
    ['identity', (body: Buffer) => body],
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
    ['gzip, br', (body: Buffer) => brotliCompressSync(gzipSync(body))],
  ] as const)('decodes %s before text extraction and capture paging', async (coding, encode) => {
    const original = Buffer.from('PUBLIC_CONTENT '.repeat(50000) + 'REACHABLE_TAIL')
    const first = await observeBytes(encode(original), 'text/plain; charset=utf-8', 'direct', coding)
    expect(first).toMatchObject({ ok: true, status: 'completed', bytes: original.length, sourceTruncated: false, truncated: true })
    let page = first, recovered = first.excerpt ?? ''
    while (page.nextFetch) {
      page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch })
      recovered += page.excerpt ?? ''
    }
    expect(recovered).toBe(original.toString())
    expect(page).toMatchObject({ hasMore: false, sourceTruncated: false, truncated: false })
    expect(page.nextFetch).toBeUndefined()
  })

  it('applies declared charset after gzip decoding and handles large optional gzip headers', async () => {
    const body = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
    expect(await observeBytes(gzipSync(body), 'text/plain; charset=gb18030', 'direct', 'gzip')).toMatchObject({
      ok: true, excerpt: '中文', bytes: body.length, sourceTruncated: false, hasMore: false,
    })

    const original = gzipSync(Buffer.from('tail'))
    original[3] |= 8
    const headerBody = Buffer.concat([original.subarray(0, 10), Buffer.alloc(600 * 1024, 'a'), Buffer.from([0]), original.subarray(10)])
    expect(gunzipSync(headerBody).toString()).toBe('tail')
    expect(await observeBytes(headerBody, 'text/plain', 'direct', 'gzip')).toMatchObject({
      ok: true, status: 'completed', excerpt: 'tail', sourceTruncated: false,
    })
  })

  it.each([
    ['unsupported', Buffer.from('Some text'), 'web_fetch_content_encoding_unsupported'],
    ['gzip', Buffer.from('not a compressed stream'), 'web_fetch_content_decoding_failed'],
    ['gzip', gzipSync(Buffer.from('text')).subarray(0, -3), 'web_fetch_content_decoding_failed'],
  ] as const)('fails an unsupported or damaged %s representation instead of returning completed text', async (coding, body, reasonCode) => {
    expect(await observeBytes(body, 'text/plain', 'direct', coding)).toMatchObject({
      ok: false, status: 'failed', reasonCode, url: 'http://example.com/page',
    })
  })

  it.each([16_384, 65_536, 1_000_000])('captures the same multi-member gzip body with %s-byte reads', async chunkSize => {
    const prefix = Buffer.from('Public introduction. '.repeat(200))
    const body = Buffer.from('A legal public UTF-8 document. 中文😀 Next line. '.repeat(16000))
    const plain = Buffer.concat([prefix, body])
    const encoded = Buffer.concat([gzipSync(prefix), gzipSync(body, { level: 0 })])
    expect(gunzipSync(encoded)).toEqual(plain)
    let page = await observeBytes(encoded, 'text/plain; charset=utf-8', 'direct', 'gzip', chunkSize)
    expect(page).toMatchObject({ ok: true, status: 'completed', bytes: plain.length, sourceTruncated: false })
    let captured = page.excerpt ?? ''
    while (page.nextFetch) {
      page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch })
      captured += page.excerpt ?? ''
    }
    expect(captured).toBe(new TextDecoder().decode(plain))
    expect(page).toMatchObject({ hasMore: false, sourceTruncated: false })
  })

  it.each([65_536, 2_000_000])('captures stacked gzip coding with %s-byte reads', async chunkSize => {
    const body = Buffer.from('Unicode 中文😀. '.repeat(50_000))
    const encoded = gzipSync(gzipSync(body, { level: 0 }), { level: 0 })
    let page = await observeBytes(encoded, 'text/plain; charset=utf-8', 'direct', 'gzip, gzip', chunkSize)
    expect(page).toMatchObject({ ok: true, bytes: body.length, sourceTruncated: false })
    let captured = page.excerpt ?? ''
    while (page.nextFetch) { page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch }); captured += page.excerpt ?? '' }
    expect(captured).toBe(new TextDecoder().decode(body))
  })

  it('rejects a real CRC error without treating estimated memory headroom as a capture limit', async () => {
    const original = Buffer.from('Unicode 中文😀. '.repeat(50_000))
    expect(await observeBytes(gzipSync(original), 'text/plain', 'direct', 'gzip', 1))
      .toMatchObject({ ok: true, sourceTruncated: false, bytes: original.length })
    const corrupt = gzipSync(Buffer.from('small body'))
    corrupt[corrupt.length - 8] ^= 0xff
    expect(await observeBytes(corrupt, 'text/plain', 'direct', 'gzip', 1))
      .toMatchObject({ ok: false, reasonCode: 'web_fetch_content_decoding_failed' })
    const stored = gzipSync(original, { level: 0 })
    vi.spyOn(process, 'availableMemory').mockReturnValue(1024 * 1024)
    let page = await observeBytes(stored, 'text/plain', 'direct', 'gzip', 60_000)
    expect(page).toMatchObject({ ok: true, sourceTruncated: false, bytes: original.length })
    let text = page.excerpt ?? ''
    while (page.nextFetch) { page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch }); text += page.excerpt ?? '' }
    expect(text).toBe(original.toString())
  })

  it('passes an explicit wait longer than the old cap, omits a default deadline, and cancels active compressed or injected transports', async () => {
    const fetchMock = vi.fn<RuntimeWebFetchTransport['fetch']>().mockResolvedValue(response('result'))
    const input = { url: 'https://example.com', resolver: async () => [{ address: '93.184.216.34' }], transport: { id: 'test', fetch: fetchMock } }
    expect((await runWebFetchObservation(input)).ok).toBe(true)
    expect(fetchMock.mock.calls[0]?.[0].timeoutMs).toBeUndefined()
    expect((await runWebFetchObservation({ ...input, timeoutMs: 60_000 })).ok).toBe(true)
    expect(fetchMock.mock.calls[1]?.[0].timeoutMs).toBe(60_000)

    const abortTransport = new AbortController()
    const injectedFetch = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.signal?.aborted).toBe(false)
      abortTransport.abort()
      expect(init?.signal?.aborted).toBe(true)
      throw new DOMException('Cancelled', 'AbortError')
    })
    expect(await runWebFetchObservation({
      url: 'https://example.com/readme.txt', signal: abortTransport.signal,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl: injectedFetch,
    })).toMatchObject({ ok: false, reasonCode: 'web_fetch_cancelled' })

    const controller = new AbortController()
    let reply: http.IncomingMessage | undefined
    let started = false
    vi.spyOn(http, 'request').mockImplementation((...args) => {
      const listener = args.at(-1)
      if (typeof listener !== 'function') throw new Error('Expected HTTP response callback')
      reply = new http.IncomingMessage(new Socket())
      reply.statusCode = 200
      reply.headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' }
      const request = new EventEmitter() as http.ClientRequest
      request.end = () => request
      request.destroy = () => { reply?.destroy(); return request }
      queueMicrotask(() => {
        listener(reply!)
        reply!.push(gzipSync(Buffer.from('unfinished response')).subarray(0, 8))
        started = true
      })
      return request
    })
    const pending = runWebFetchObservation({ url: 'http://example.com/page', signal: controller.signal, resolver: async () => [{ address: '93.184.216.34', family: 4 }] })
    await vi.waitFor(() => expect(started).toBe(true))
    controller.abort()
    expect(await pending).toMatchObject({ ok: false })
    expect(reply?.destroyed).toBe(true)
  })

  describe.each(['direct', 'injected'] as const)('%s response decoding', transport => {
    const html = '<p>中文𠀀</p>'
    const legacy = Buffer.concat([
      Buffer.from('<p>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x95, 0x32, 0x82, 0x36]), Buffer.from('</p>'),
    ])

    it.each([
      { name: 'quoted GB18030 charset across chunks', body: legacy, contentType: 'text/html; charset="GB18030"' },
      { name: 'declared UTF-16BE without a BOM', body: Buffer.from(html, 'utf16le').swap16(), contentType: 'text/html; charset=utf-16be' },
      { name: 'UTF-16 BOM preceding a conflicting charset', body: Buffer.from(`\ufeff${html}`, 'utf16le'), contentType: 'text/html; charset=utf-8' },
      { name: 'UTF-8 without a charset', body: Buffer.from(html), contentType: 'text/html' },
      { name: 'the existing UTF-8 attempt for an unknown charset', body: Buffer.from(html), contentType: 'text/html; charset=unknown-charset' },
      { name: 'HTML meta charset without a transport charset', body: Buffer.concat([Buffer.from('<meta charset="gb18030">'), legacy]), contentType: 'text/html' },
      { name: 'HTML http-equiv with content before the pragma', body: Buffer.concat([Buffer.from('<meta content="text/html; charset=gb18030" http-equiv="content-type">'), legacy]), contentType: 'text/html' },
      { name: 'a valid meta after comments and an unknown label', body: Buffer.concat([Buffer.from('<!-- <meta charset="utf-8"> --><meta charset="unknown"><meta charset="gb18030">'), legacy]), contentType: 'text/html' },
      { name: 'the HTTP charset ahead of a conflicting meta', body: Buffer.concat([Buffer.from('<meta charset="utf-8">'), legacy]), contentType: 'text/html; charset=gb18030' },
      { name: 'a BOM ahead of HTTP and meta declarations', body: Buffer.from(`\ufeff<meta charset="gb18030">${html}`), contentType: 'text/html; charset=gb18030' },
    ])('reads $name', async ({ body, contentType }) => {
      expect(await observeBytes(body, contentType, transport)).toMatchObject({
        ok: true, status: 'completed', excerpt: '中文𠀀', contentType, bytes: body.byteLength, truncated: false,
      })
    })

    it('does not apply HTML meta sniffing to ordinary text', async () => {
      const body = '<meta charset="gb18030">中文'
      expect((await observeBytes(Buffer.from(body), 'text/plain', transport)).excerpt).toBe(body)
    })

    it('extracts readable Markdown and retains source for a large HTML page despite a low memory estimate', async () => {
      vi.spyOn(process, 'availableMemory').mockReturnValue(1024)
      const padding = 'a'.repeat(600 * 1024)
      const ending = '<h2>tail</h2><a href="/last">last link</a>'
      const body = Buffer.concat([legacy, Buffer.from(`${padding}${ending}`)])
      let page = await observeBytes(body, 'text/html; charset=gb18030', transport)
      expect(page).toMatchObject({ ok: true, format: 'markdown', bytes: body.byteLength, truncated: true, sourceTruncated: false })
      const sourceFetch = page.sourceFetch!
      let text = page.excerpt ?? ''
      while (page.nextFetch) {
        page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch, maxChars: 12_000 })
        text += page.excerpt ?? ''
      }
      expect(text).toContain('中文𠀀')
      expect(text).toContain(padding)
      expect(text).toContain('## tail')
      expect(text).toContain('[last link](http://example.com/last)')
      expect(page).toMatchObject({ hasMore: false, sourceTruncated: false })
      page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...sourceFetch })
      let source = page.excerpt ?? ''
      while (page.nextFetch) { page = await runWebFetchObservation({ sessionId: 'web-decoding-test', ...page.nextFetch }); source += page.excerpt ?? '' }
      expect(source).toBe(`${html}${padding}${ending}`)
    })
  })

  it('replaces invalid numeric HTML entities in body and title without losing readable text', async () => {
    const invalid = ['&#1114112;', '&#x110000;', '&#xD800;', '&#55296;', '&#0;', '&#x0;', `&#${'9'.repeat(400)};`]
    const html = `<title>before &#x110000; after</title><p>before ${invalid.join(' ')} after &amp; &#x1F642; &#128578; &#x10FFFF;</p>`
    const fetch = vi.fn<RuntimeWebFetchTransport['fetch']>().mockResolvedValue(response(html, 'text/html'))
    expect(await runWebFetchObservation({
      url: 'https://example.com/page', resolver: async () => [{ address: '93.184.216.34', family: 4 }], transport: { id: 'test', fetch },
    })).toMatchObject({
      ok: true, status: 'completed', title: 'before \uFFFD after',
      excerpt: 'before \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD \uFFFD after & 🙂 🙂 \u{10ffff}',
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('honors explicit maxChars > 12,000, computes managed sourceId, and blocks credential-like query parameters', async () => {
    const fullBody = 'section-marker-'.repeat(1_400)
    const fetch = vi.fn<RuntimeWebFetchTransport['fetch']>().mockResolvedValue(response(fullBody))
    const result = await runWebFetchObservation({
      sessionId: 'explicit-max-chars', url: 'https://example.com/large-readme.txt', maxChars: 25_000,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }], transport: { id: 'test', fetch },
    })
    expect(result).toMatchObject({
      ok: true, status: 'completed', finalUrl: 'https://example.com/large-readme.txt', excerpt: fullBody,
      truncated: false, hasMore: false, sourceId: runtimeWebFetchManagedAssetPort.createSourceId('https://example.com/large-readme.txt'),
    })
    expect(result.nextFetch).toBeUndefined()

    const unusedFetch = vi.fn<RuntimeWebFetchTransport['fetch']>()
    expect(await runWebFetchObservation({
      url: 'https://example.com/file?access_token=secret', resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: { id: 'test', fetch: unusedFetch },
    })).toMatchObject({ ok: false, status: 'blocked', reasonCode: 'web_fetch_sensitive_url_blocked' })
    expect(unusedFetch).not.toHaveBeenCalled()
  })

  it.each([
    { contentType: 'application/problem+json; charset=utf-8', body: '{"type":"about:blank","title":"Problem"}' },
    { contentType: 'application/vnd.html+json', body: '{"note":"<p>not html</p>"}' },
    { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"><text>chart</text></svg>' },
    { contentType: 'application/yaml', body: 'name: hbs\nversion: 1' },
    { contentType: 'application/typescript', body: 'export const ready = true;' },
    { contentType: 'application/x-ndjson', body: '{"id":1}\n{"id":2}' },
  ])('admits structured and developer textual media type $contentType as text', async ({ contentType, body }) => {
    const fetch = vi.fn<RuntimeWebFetchTransport['fetch']>().mockResolvedValue(response(body, contentType))
    expect(await runWebFetchObservation({
      url: 'https://example.com/resource', resolver: async () => [{ address: '93.184.216.34', family: 4 }], transport: { id: 'test', fetch },
    })).toMatchObject({ ok: true, status: 'completed', format: 'text', excerpt: body })
  })

  it('bounds decompressed direct gzip and streamed injected fetch responses at maxResponseBytes', async () => {
    const bomb = gzipSync(Buffer.from('A'.repeat(256 * 1024), 'utf8'))
    let replyDestroyed = false
    vi.spyOn(http, 'request').mockImplementation((...args) => {
      const listener = args.at(-1)
      if (typeof listener !== 'function') throw new Error('Expected HTTP response callback')
      const reply = new http.IncomingMessage(new Socket())
      reply.statusCode = 200
      reply.headers = { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' }
      reply.once('close', () => { replyDestroyed = true })
      const request = new EventEmitter() as http.ClientRequest
      request.end = () => request
      request.destroy = () => { reply.destroy(); return request }
      queueMicrotask(() => { listener(reply); reply.push(bomb); reply.push(null) })
      return request
    })
    const directRes = await runWebFetchObservation({
      sessionId: 'web-gzip-cap-test', url: 'http://example.com/bomb', maxResponseBytes: 1024, maxChars: 512,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(directRes).toMatchObject({ ok: true, status: 'completed', truncated: true, sourceTruncated: true, bytes: 1024, excerpt: 'A'.repeat(512) })
    expect(replyDestroyed).toBe(true)

    const cancelled = vi.fn()
    const chunk = new TextEncoder().encode('B'.repeat(600))
    const streamRes = await runWebFetchObservation({
      sessionId: 'web-stream-cap-test', url: 'https://example.com/stream', maxResponseBytes: 1000, maxChars: 400,
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(chunk) }, cancel: cancelled }), { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    })
    expect(streamRes).toMatchObject({ ok: true, status: 'completed', truncated: true, sourceTruncated: true, bytes: 1000, excerpt: 'B'.repeat(400) })
    expect(cancelled).toHaveBeenCalledOnce()
  })
})

describe('web fetch favicon discovery and model projection', () => {
  afterEach(() => clearAllRuntimeWebFetchSnapshots())

  async function observeHtml(input: { head?: string; url?: string; faviconResolver?: Parameters<typeof runWebFetchObservation>[0]['faviconResolver'] }) {
    const body = `<!doctype html><html><head><title>示例页</title>${input.head ?? ''}</head><body>正文内容足够长，用来产生摘录。</body></html>`
    const transport = vi.fn<RuntimeWebFetchTransport['fetch']>().mockResolvedValue(response(body, 'text/html; charset=utf-8'))
    return runWebFetchObservation({
      url: input.url ?? 'https://example.com/post',
      transport: { id: 'injected-fetch', fetch: transport },
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      ...(input.faviconResolver ? { faviconResolver: input.faviconResolver } : {}),
    })
  }

  it('selects same-host link icons closest to target size, falls back to /favicon.ico, and rejects third-party or HTTP-page icons', async () => {
    const seen: string[] = []
    const recording = async ({ url }: { url: string }) => { seen.push(url); return 'data:image/png;base64,AAAA' }

    const direct = await observeHtml({ head: '<link rel="icon" href="/assets/icon-32.png">', faviconResolver: recording })
    expect(direct.favicon).toBe('data:image/png;base64,AAAA')

    await observeHtml({ head: '<link rel="icon" href="https://cdn.other-site.com/icon.png">', faviconResolver: recording })
    await observeHtml({ head: '<link rel="apple-touch-icon" sizes="180x180" href="/big.png"><link rel="icon" sizes="32x32" href="/small.png">', faviconResolver: recording })
    await observeHtml({ faviconResolver: async ({ url }) => { seen.push(url); return undefined } })
    expect(seen).toEqual([
      'https://example.com/assets/icon-32.png',
      'https://example.com/favicon.ico',
      'https://example.com/small.png',
      'https://example.com/favicon.ico',
    ])

    const crossPort = vi.fn(async () => undefined)
    await observeHtml({ url: 'https://example.com:8443/post', head: '<link rel="icon" href="https://example.com/icon.png">', faviconResolver: crossPort })
    expect(crossPort).toHaveBeenCalledWith({ key: 'example.com', url: 'https://example.com/icon.png', requiredHostname: 'example.com' })

    const httpPage = vi.fn(async () => undefined)
    await observeHtml({ url: 'http://example.com/post', head: '<link rel="icon" href="https://example.com/icon.png">', faviconResolver: httpPage })
    expect(httpPage).not.toHaveBeenCalled()
  })

  it('excludes favicon from model projection', () => {
    const projected = safeRuntimeWebFetchCapabilityDataForModel({
      toolName: 'web_fetch',
      data: { status: 'completed', url: 'https://example.com/post', title: '示例页', excerpt: '正文', fetchedAt: '2026-09-09T00:00:00.000Z', favicon: 'data:image/png;base64,AAAA' },
    })
    expect(projected?.favicon).toBeUndefined()
    expect(projected?.title).toBe('示例页')
  })
})

describe('Host GitHub CLI credential handoff', () => {
  afterEach(() => {
    vi.useRealTimers()
    processPort.exec.mockReset()
    processPort.executable.mockReset()
  })

  function delayedCredentialLookup() {
    processPort.executable.mockReturnValue({ status: 'resolved', executablePath: '/host/bin/gh' })
    processPort.exec.mockImplementation((_file, _args, options, done) => {
      let finished = false
      let deadline: ReturnType<typeof setTimeout> | undefined
      const finish = (error: Error | null) => {
        if (finished) return
        finished = true
        clearTimeout(reply)
        clearTimeout(deadline)
        options.signal?.removeEventListener('abort', abort)
        done(error, error ? '' : 'host-only-token', '')
      }
      const abort = () => finish(new Error('cancelled'))
      const reply = setTimeout(() => finish(null), 11000)
      if (options.timeout) deadline = setTimeout(() => finish(new Error('timeout')), options.timeout)
      options.signal?.addEventListener('abort', abort, { once: true })
    })
  }

  it('waits for a slow credential lookup when no deadline was requested', async () => {
    vi.useFakeTimers()
    delayedCredentialLookup()
    let finished = false
    const pending = resolveGitHubCliAuthorization({ url: new URL('https://api.github.com') }).then(value => { finished = true; return value })
    await vi.advanceTimersByTimeAsync(10001)
    expect(finished).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await pending).toBe('Bearer host-only-token')
  })

  it.each(['timeout', 'cancel'] as const)('retains explicit %s during credential lookup', async kind => {
    vi.useFakeTimers()
    delayedCredentialLookup()
    const controller = new AbortController()
    const pending = resolveGitHubCliAuthorization({ url: new URL('https://api.github.com'), signal: controller.signal, ...(kind === 'timeout' ? { timeoutMs: 25 } : {}) })
    if (kind === 'cancel') controller.abort()
    else await vi.advanceTimersByTimeAsync(26)
    expect(await pending).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses the active CLI account from an absolute executable and keeps credentials out of argv', async () => {
    processPort.executable.mockReturnValue({ status: 'resolved', executablePath: '/host/bin/gh' })
    processPort.exec.mockImplementation((_file, _args, _options, done) => done(null, 'host-only-token\n', ''))
    const controller = new AbortController()
    expect(await resolveGitHubCliAuthorization({ url: new URL('https://api.github.com/repos/example/project'), timeoutMs: 10000, signal: controller.signal })).toBe('Bearer host-only-token')
    expect(processPort.exec).toHaveBeenCalledWith('/host/bin/gh', ['auth', 'token', '--hostname', 'github.com'],
      expect.objectContaining({ cwd: os.homedir(), windowsHide: true, signal: controller.signal }), expect.any(Function))
    expect(JSON.stringify(processPort.exec.mock.calls[0]!.slice(0, 3))).not.toContain('host-only-token')
  })

  it.each(['https://api.github.com.evil.example/repos/a/b', 'http://api.github.com/repos/a/b', 'https://api.github.com:8443/repos/a/b'])('does not consult credentials for %s', async url => {
    expect(await resolveGitHubCliAuthorization({ url: new URL(url), timeoutMs: 10000 })).toBeUndefined()
    expect(processPort.executable).not.toHaveBeenCalled()
    expect(processPort.exec).not.toHaveBeenCalled()
  })

  it('leaves anonymous public reads available when CLI is absent, cancelled, or returns invalid output', async () => {
    processPort.executable.mockReturnValue({ status: 'unavailable' })
    expect(await resolveGitHubCliAuthorization({ url: new URL('https://api.github.com'), timeoutMs: 10000 })).toBeUndefined()
    expect(processPort.exec).not.toHaveBeenCalled()

    const aborted = new AbortController()
    aborted.abort()
    expect(await resolveGitHubCliAuthorization({ url: new URL('https://api.github.com'), timeoutMs: 10000, signal: aborted.signal })).toBeUndefined()

    processPort.executable.mockReturnValue({ status: 'resolved', executablePath: '/host/bin/gh' })
    for (const [error, stdout] of [[new Error('keyring failure'), 'token-that-must-not-escape'], [null, 'token\r\nInjected: header']] as const) {
      processPort.exec.mockImplementationOnce((_file, _args, _options, done) => done(error, stdout, 'private diagnostics'))
      expect(await resolveGitHubCliAuthorization({ url: new URL('https://api.github.com'), timeoutMs: 10000 })).toBeUndefined()
    }
  })
})
