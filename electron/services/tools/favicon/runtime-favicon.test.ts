// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'
import { readBrowserFavicon } from '../../browser/browser-favicon'
import { encodeFixture, fixturePixels } from '../../providers/assets/test-support/image-fixtures.mts'
import { runInternalRuntimeWebSearch } from '../web-search/runtime-web-search-executor'
import { createRuntimeWebSearchProviderRegistry, makeStaticRuntimeWebSearchProvider } from '../web-search/runtime-web-search-provider'
import { RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION } from '../web-search/runtime-web-search-provider-config'
import { readIcoFavicon } from './runtime-favicon-ico'
import { encodeRuntimeFaviconBytes, RUNTIME_FAVICON_MAX_BUFFERED_BYTES } from './runtime-favicon-image'
import { createRuntimeFaviconResolver, sanitizeRuntimeFaviconUrl } from './runtime-favicon-resolver'
import { multiFrameIcon } from './test-support/multiframe-ico.fixture'

const publicAddresses = async () => [{ address: '93.184.216.34', family: 4 }]

function iconResponse(input: {
  bytes?: Uint8Array
  contentType?: string
  contentLength?: string
  ok?: boolean
} = {}) {
  const bytes = input.bytes ?? new Uint8Array([137, 80, 78, 71])
  return new Response(bytes.slice().buffer, {
    status: input.ok === false ? 404 : 200,
    headers: {
      'content-type': input.contentType ?? 'image/png',
      ...(input.contentLength ? { 'content-length': input.contentLength } : {}),
    },
  })
}

function resolverWithFixtures(options: Parameters<typeof createRuntimeFaviconResolver>[0]) {
  return createRuntimeFaviconResolver({ resolver: publicAddresses, ...options })
}

/** 测试里不碰 nativeImage：编码是注入点，这里只关心取图和缓存的判断。 */
const encodeIcon = (bytes: Uint8Array) => `data:image/png;base64,len-${bytes.byteLength}`

describe('runtime favicon resolver', () => {
  afterEach(() => vi.restoreAllMocks())

  it('validates and reads each public CDN redirect separately', async () => {
    const resolver = vi.fn(publicAddresses)
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://static.example.org/icon' } }))
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/icon.png' } }))
      .mockResolvedValueOnce(iconResponse())
    const resolve = resolverWithFixtures({ fetchImpl, resolver, encodeIcon })
    expect(await resolve({ key: 'example.com', url: 'https://cdn.example.com/icon' })).toBe('data:image/png;base64,len-4')
    expect(resolver.mock.calls).toEqual([['cdn.example.com'], ['static.example.org'], ['static.example.org']])
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
      ['https://cdn.example.com/icon', 'manual'], ['https://static.example.org/icon', 'manual'],
      ['https://static.example.org/icon.png', 'manual'],
    ])
  })

  it('stops before transport when a redirect has mixed public and non-public DNS records', async () => {
    const resolver = vi.fn().mockResolvedValueOnce(await publicAddresses()).mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 }, { address: '192.168.1.3', family: 4 },
    ])
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: 'https://assets.example.org/icon' },
    }))
    const resolve = resolverWithFixtures({ fetchImpl, resolver, encodeIcon })
    expect(await resolve({ key: 'example.com', url: 'https://example.com/icon' })).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(resolver).toHaveBeenCalledTimes(2)
  })

  it('rejects redirects to another page hostname and isolates page icons from the search CDN cache', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(iconResponse())
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://static.example.org/icon' } }))
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon })
    const input = { key: 'example.com', url: 'https://example.com/icon' }
    expect(await resolve(input)).toBe('data:image/png;base64,len-4')
    expect(await resolve({ ...input, requiredHostname: 'example.com' })).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('accepts HTTPS redirects to a different port on the same normalized page hostname', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://example.com:8443/icon' } }))
      .mockResolvedValueOnce(iconResponse())
    const resolver = vi.fn(publicAddresses)
    const resolve = resolverWithFixtures({ fetchImpl, resolver, encodeIcon })
    expect(await resolve({ key: 'example.com', url: 'https://EXAMPLE.com./icon', requiredHostname: 'example.com' }))
      .toBe('data:image/png;base64,len-4')
    expect(resolver.mock.calls).toEqual([['example.com.'], ['example.com']])
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['https://example.com./icon', 'https://example.com:8443/icon'])
  })

  it('cancels an unbounded image stream when the decoded byte budget is exceeded', async () => {
    const cancel = vi.fn()
    const encode = vi.fn(encodeIcon)
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(8)) },
      cancel,
    }), { headers: { 'content-type': 'image/png' } }))
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon: encode, maxResponseBytes: 8 })
    expect(await resolve({ key: 'example.com', url: 'https://example.com/icon' })).toBeUndefined()
    expect(cancel).toHaveBeenCalledOnce()
    expect(encode).not.toHaveBeenCalled()
  })

  it('cancels an unfinished response and allows a later lookup for the same site', async () => {
    const cancel = vi.fn()
    let startReading!: () => void
    const reading = new Promise<void>(resolve => { startReading = resolve })
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
      pull() { startReading() }, cancel,
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'image/png' } })).mockResolvedValueOnce(iconResponse())
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon })
    const input = { key: 'example.com', url: 'https://example.com/icon' }
    const controller = new AbortController()
    const pending = resolve({ ...input, signal: controller.signal })
    await reading
    controller.abort()
    expect(await pending).toBeUndefined()
    expect(cancel).toHaveBeenCalledOnce()
    expect(await resolve(input)).toBe('data:image/png;base64,len-4')
  })

  it('selects the TLS connection address with the public DNS lookup used by web_fetch', async () => {
    const resolver = vi.fn(publicAddresses)
    const selected = vi.fn()
    vi.spyOn(https, 'request').mockImplementation((...args) => {
      const options = args[0] as https.RequestOptions
      const listener = args.at(-1)
      if (!options.lookup || typeof listener !== 'function') throw new Error('Expected an address lookup and response handler')
      expect(options.hostname).toBe('example.com')
      expect(options.agent).toBe(false)
      const request = new EventEmitter() as http.ClientRequest
      const response = new http.IncomingMessage(new Socket())
      response.statusCode = 200
      response.headers = { 'content-type': 'image/png' }
      request.destroy = () => { response.destroy(); return request }
      request.end = () => {
        options.lookup!('example.com', { family: 4 }, (error, address, family) => {
          if (error) { request.emit('error', error); return }
          selected(address, family)
          listener(response)
          response.push(Buffer.from([1, 2, 3, 4]))
          response.push(null)
        })
        return request
      }
      return request
    })
    const resolve = resolverWithFixtures({ resolver, encodeIcon })
    expect(await resolve({ key: 'example.com', url: 'https://example.com/icon' })).toBe('data:image/png;base64,len-4')
    expect(resolver).toHaveBeenCalledWith('example.com')
    expect(selected).toHaveBeenCalledWith('93.184.216.34', 4)
  })

  it('returns immediately on a cache miss while warming the same cache used for later results', async () => {
    let release!: (response: Response) => void
    const promise = new Promise<Response>(resolve => { release = resolve })
    const fetchImpl = vi.fn<typeof fetch>(() => promise)
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon })
    const input = { key: 'example.com', url: 'https://cdn.example.com/f.png' }
    expect(await resolve({ ...input, background: true })).toBeUndefined()
    expect(await resolve({ ...input, background: true })).toBeUndefined()
    const pending = resolve(input)
    release(iconResponse())
    const icon = await pending
    expect(icon).toBe('data:image/png;base64,len-4')
    expect(await resolve({ ...input, background: true })).toBe(icon)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('rejects non-HTTPS, loopback, local, credentialed, and data favicon URLs before transport', async () => {
    expect(sanitizeRuntimeFaviconUrl('https://cdn.example.com/f.png')).toBe('https://cdn.example.com/f.png')
    const fetchImpl = vi.fn<typeof fetch>(async () => iconResponse())
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon })
    for (const invalid of [
      'http://cdn.example.com/f.png',
      'https://127.0.0.1/f.png',
      'https://localhost/f.png',
      'https://box.local/f.png',
      'https://user:pass@cdn.example.com/f.png',
      'data:image/png;base64,AAAA',
    ]) {
      expect(sanitizeRuntimeFaviconUrl(invalid)).toBeUndefined()
      expect(await resolve({ key: 'example.com', url: invalid })).toBeUndefined()
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('coalesces concurrent fetches, caches hits and misses, expires by TTL, and evicts beyond cacheLimit', async () => {
    let clock = 1_000
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const fetchImpl = vi.fn<typeof fetch>(async () => { await gate; return iconResponse() })
    const resolve = resolverWithFixtures({ fetchImpl, encodeIcon, now: () => clock, cacheTtlMs: 500, cacheLimit: 2 })
    const pending = Promise.all([
      resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' }),
      resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' }),
      resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' }),
    ])
    release()
    expect(await pending).toEqual(['data:image/png;base64,len-4', 'data:image/png;base64,len-4', 'data:image/png;base64,len-4'])
    expect(await resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' })).toBe('data:image/png;base64,len-4')
    expect(fetchImpl).toHaveBeenCalledOnce()

    clock += 600
    await resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    await resolve({ key: 'b.example.com', url: 'https://b.example.com/f.png' })
    await resolve({ key: 'c.example.com', url: 'https://c.example.com/f.png' })
    await resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' })
    expect(fetchImpl).toHaveBeenCalledTimes(5)

    const missFetch = vi.fn<typeof fetch>(async () => iconResponse({ ok: false }))
    const missResolve = resolverWithFixtures({ fetchImpl: missFetch, encodeIcon })
    expect(await missResolve({ key: 'miss.example.com', url: 'https://cdn.example.com/f.png' })).toBeUndefined()
    expect(await missResolve({ key: 'miss.example.com', url: 'https://cdn.example.com/f.png' })).toBeUndefined()
    expect(missFetch).toHaveBeenCalledOnce()
  })

  it('rejects non-image, SVG, oversized responses, and enforces renderer allowlist on encoded output', async () => {
    for (const opts of [
      { contentType: 'text/html' },
      { contentType: 'image/svg+xml' },
      { contentLength: '999999' },
      { bytes: new Uint8Array(128) },
    ]) {
      const resolve = resolverWithFixtures({ fetchImpl: async () => iconResponse(opts), encodeIcon, maxResponseBytes: 64 })
      expect(await resolve({ key: 'a.example.com', url: 'https://a.example.com/f.png' })).toBeUndefined()
    }

    const onePixelPng = new Uint8Array(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ))
    const resolve = resolverWithFixtures({ fetchImpl: async () => iconResponse({ bytes: onePixelPng }) })
    const icon = await resolve({ key: 'example.com', url: 'https://cdn.example.com/f.png' })
    expect(icon?.startsWith('data:image/')).toBe(true)
    expect(projectSourceFavicon(icon)).toBe(icon)

    const ico = encodeRuntimeFaviconBytes(new Uint8Array([0, 0, 1, 0, 1, 0]), 'image/vnd.microsoft.icon')
    expect(ico?.startsWith('data:image/x-icon;base64,')).toBe(true)
    expect(projectSourceFavicon(ico)).toBe(ico)
    expect(encodeRuntimeFaviconBytes(new Uint8Array(32_768), 'image/x-icon')).toBeUndefined()
    expect(encodeRuntimeFaviconBytes(new Uint8Array([1, 2, 3]), 'image/svg+xml')).toBeUndefined()
  })
})

describe('streamed ICO frames', () => {
  async function readIcon(icon: Buffer, budget = RUNTIME_FAVICON_MAX_BUFFERED_BYTES, encode: typeof encodeRuntimeFaviconBytes = (bytes, type) =>
    `data:${type};base64,${Buffer.from(bytes).toString('base64')}`) {
    let position = 6, largestRead = 0, skipped = 0
    const value = await readIcoFavicon(icon.subarray(0, 6), {
      async read(length) {
        largestRead = Math.max(largestRead, length)
        const result = icon.subarray(position, position + length)
        position += result.length
        return result
      },
      async skip(length) {
        if (position + length > icon.length) return false
        skipped += length
        position += length
        return true
      },
    }, encode, budget)
    return { value, position, largestRead, skipped }
  }

  function largeDib(bits: 24 | 32, sourceAlpha: number | ((x: number) => number), topDown: boolean) {
    const edge = 256, bytesPerPixel = bits / 8, maskStride = edge / 8
    const maskOffset = 40 + edge * edge * bytesPerPixel
    const frame = Buffer.alloc(maskOffset + edge * maskStride)
    frame.writeUInt32LE(40)
    frame.writeInt32LE(edge, 4)
    frame.writeInt32LE((topDown ? -2 : 2) * edge, 8)
    frame.writeUInt16LE(1, 12)
    frame.writeUInt16LE(bits, 14)
    for (let row = 0; row < edge; row++) {
      const y = topDown ? row : edge - 1 - row
      for (let x = 0; x < edge; x++) {
        const pixel = 40 + (row * edge + x) * bytesPerPixel
        frame[pixel] = 30
        frame[pixel + 1] = y < 128 ? 60 : 90
        frame[pixel + 2] = x < 128 ? 120 : 150
        if (bits === 32) frame[pixel + 3] = typeof sourceAlpha === 'number' ? sourceAlpha : sourceAlpha(x)
      }
      if (y < 128) frame.fill(255, maskOffset + row * maskStride, maskOffset + row * maskStride + 16)
    }
    const { bytes } = multiFrameIcon([32], frame)
    bytes[6] = bytes[7] = 0
    bytes.writeUInt16LE(bits, 12)
    return bytes
  }

  it.each([
    [24, 0, false, 255],
    [32, 0, true, 255],
    [32, 128, false, 128],
  ] as const)('samples a standalone 256px %ibit DIB with alpha %i and its AND plane', async (bits, alpha, topDown, expected) => {
    const icon = largeDib(bits, alpha, topDown)
    const { value, largestRead, skipped } = await readIcon(icon, 2048)
    expect(largestRead).toBeLessThanOrEqual(1024)
    expect(skipped).toBeGreaterThan(0)
    expect(value).toMatch(/^data:image\/png;base64,/u)
    const { data, info } = await fixturePixels(Buffer.from(value!.split(',')[1]!, 'base64'))
    expect(info).toMatchObject({ width: 32, height: 32, channels: 4 })
    const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)]
    expect(pixel(0, 0)).toEqual([120, 60, 30, bits === 32 ? alpha : 0])
    expect(pixel(31, 0)).toEqual([150, 60, 30, expected])
    expect(pixel(0, 31)).toEqual([120, 90, 30, expected])
  })

  it('uses intrinsic alpha for every 32-bit pixel when any alpha byte is nonzero, independent of its AND bit', async () => {
    const alpha = [255, 128, 0, 64]
    const icon = largeDib(32, x => alpha[Math.floor(x / 32) % alpha.length]!, false)
    const { value } = await readIcon(icon, 2048)
    const pixels = (await fixturePixels(Buffer.from(value!.split(',')[1]!, 'base64'), true)).data
    for (const [index, expected] of alpha.entries()) {
      const x = index * 4
      expect(pixels[4 * x + 3]).toBe(expected)
      expect(pixels[4 * (x + 16) + 3]).toBe(expected)
    }
  })

  it('finds the last directory entry at the maximum legal count without consuming the later fallback layer', async () => {
    const count = 0xffff
    const source = multiFrameIcon([32, 16])
    const dirEnd = 6 + 16 * count
    const payload = source.bytes.subarray(38)
    const bytes = Buffer.alloc(dirEnd + payload.length)
    source.bytes.copy(bytes, 0, 0, 6)
    bytes.writeUInt16LE(count, 4)
    const fallbackEntry = Buffer.from(source.bytes.subarray(22, 38))
    fallbackEntry.writeUInt32LE(dirEnd + source.target.length, 12)
    bytes.fill(fallbackEntry, 6, dirEnd - 16)
    source.bytes.copy(bytes, dirEnd - 16, 6, 22)
    bytes.writeUInt32LE(dirEnd, dirEnd - 4)
    payload.copy(bytes, dirEnd)
    const { value, position } = await readIcon(bytes)
    expect(Buffer.from(value!.split(',')[1]!, 'base64').subarray(22)).toEqual(source.target)
    expect(position).toBe(dirEnd + source.target.length)
  })

  it('stops immediately on a short directory read', async () => {
    const reads: number[] = []
    const value = await readIcoFavicon(Uint8Array.from([0, 0, 1, 0, 255, 255]), {
      async read(length) { reads.push(length); return new Uint8Array(reads.length === 1 ? 11 : 0) },
      async skip() { throw new Error('unexpected skip') },
    }, encodeRuntimeFaviconBytes, RUNTIME_FAVICON_MAX_BUFFERED_BYTES)
    expect(value).toBeUndefined()
    expect(reads).toEqual([16 * 0xffff])
  })

  it('orders directory entries by file offset, preserves a compact DIB, and stops at the first best frame', async () => {
    const { bytes, targetEnd, target } = multiFrameIcon([32, 16, 256])
    const firstEntry = Buffer.from(bytes.subarray(6, 22))
    bytes.copy(bytes, 6, 38, 54)
    firstEntry.copy(bytes, 38)
    const { value, position } = await readIcon(bytes)
    expect(position).toBe(targetEnd)
    expect(value).toMatch(/^data:image\/x-icon;base64,/u)
    const result = Buffer.from(value!.split(',')[1]!, 'base64')
    expect(result.readUInt16LE(4)).toBe(1)
    expect(result.readUInt32LE(18)).toBe(22)
    expect(result.subarray(22)).toEqual(target)
  })

  it('skips an overlapping length without reading through the next independent frame', async () => {
    const { bytes, targetEnd } = multiFrameIcon([16, 32, 256])
    bytes.writeUInt32LE(0xffff_ffff, 14)
    const { position, largestRead, value } = await readIcon(bytes)
    expect(largestRead).toBeLessThan(5000)
    expect(position).toBe(targetEnd)
    expect(value).toMatch(/^data:image\/x-icon;base64,/u)
  })

  it('keeps the earlier working icon if the preferred frame has corrupt PNG data or mismatched dimensions', async () => {
    const png = await encodeFixture({ create: { width: 32, height: 32, channels: 4, background: 'green' } })
    const badData = Buffer.from(png)
    badData[badData.indexOf('IDAT') + 4] = 0
    const wrongSize = await encodeFixture({ create: { width: 256, height: 256, channels: 4, background: 'blue' } })
    for (const frame of [badData, wrongSize]) {
      const { value } = await readIcon(multiFrameIcon([16, 32], frame).bytes)
      const result = Buffer.from(value!.split(',')[1]!, 'base64')
      expect(result[6]).toBe(16)
    }
    const { value } = await readIcon(multiFrameIcon([16, 32], png).bytes)
    expect(value).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  it('selects a real PNG after a large DIB and encodes its pixels with the production encoder', async () => {
    const target = await encodeFixture({ create: { width: 32, height: 32, channels: 4, background: { r: 13, g: 184, b: 82, alpha: 1 } } })
    const { bytes, targetEnd } = multiFrameIcon([256, 32, 16], target)
    const { value, position } = await readIcon(bytes, RUNTIME_FAVICON_MAX_BUFFERED_BYTES, encodeRuntimeFaviconBytes)
    expect(position).toBe(targetEnd)
    expect(value).toMatch(/^data:image\/png;base64,/u)
    const actual = (await fixturePixels(Buffer.from(value!.split(',')[1]!, 'base64'), true)).data
    expect(actual).toEqual(Buffer.alloc(32 * 32 * 4, Buffer.from([13, 184, 82, 255])))
  })
})

describe('end-to-end search and browser ICO streaming', () => {
  const iconUrl = 'https://cdn.example.org/assets/brand'
  const green = { r: 13, g: 184, b: 82, alpha: 1 }

  afterEach(() => vi.restoreAllMocks())

  function chunkedResponse(bytes: Buffer, type: string, includeLength: boolean) {
    let delivered = 0, pulls = 0
    const cancel = vi.fn()
    const chunks = [3, 7, 19, 233, 887]
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (delivered === bytes.length) { controller.close(); return }
        const end = Math.min(bytes.length, delivered + chunks[pulls++ % chunks.length]!)
        controller.enqueue(bytes.subarray(delivered, end))
        delivered = end
      },
      cancel,
    }, { highWaterMark: 0 }), { headers: { 'content-type': type, ...(includeLength ? { 'content-length': String(bytes.length) } : {}) } })
    return { response, cancel, delivered: () => delivered }
  }

  async function searchIcon(resolver: ReturnType<typeof createRuntimeFaviconResolver>) {
    const provider = makeStaticRuntimeWebSearchProvider({ id: 'mock', results: [{
      title: 'Example documentation', url: 'https://article.example.org/guide', snippet: 'A reference entry with a site icon.', favicon: iconUrl,
    }] })
    const registry = createRuntimeWebSearchProviderRegistry({ defaultProviderId: 'mock', providers: [provider] })
    const search = () => runInternalRuntimeWebSearch({
      query: 'guide', providerId: 'mock', providerRegistry: registry,
      providerConfigs: [{
        schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION, providerId: 'mock', displayName: 'Fixture',
        status: 'enabled', maxResults: 5, audit: { logProviderId: true, logResultCount: true, logQueryText: false },
      }],
      faviconResolver: request => resolver({ ...request, background: true }),
    })
    await search()
    await resolver({ key: 'article.example.org', url: iconUrl })
    const result = await search()
    expect(result.status).toBe('completed')
    return result.status === 'completed' ? result.results[0]?.favicon : undefined
  }

  async function expectTargetFrame(value: string | undefined, target: Buffer) {
    expect(value).toBeDefined()
    expect(projectSourceFavicon(value)).toBe(value)
    const [prefix, data] = value!.split(',')
    const image = Buffer.from(data!, 'base64')
    if (prefix === 'data:image/png;base64') {
      const { data: pixels, info } = await fixturePixels(image, true)
      expect(info).toMatchObject({ width: 32, height: 32, channels: 4 })
      expect(pixels.equals(Buffer.alloc(32 * 32 * 4, Buffer.from([green.r, green.g, green.b, 255])))).toBe(true)
    } else {
      expect(prefix).toBe('data:image/x-icon;base64')
      expect([...image.subarray(0, 8)]).toEqual([0, 0, 1, 0, 1, 0, 32, 32])
      expect(image.readUInt32LE(14)).toBe(target.length)
      expect(image.readUInt32LE(18)).toBe(22)
      expect(image.subarray(22).equals(target)).toBe(true)
    }
  }

  describe.each(['search', 'browser'] as const)('%s website icon', entry => {
    it.each([
      { name: 'declared length and early DIB', order: [16, 32, 256], mime: 'image/x-icon', length: true },
      { name: 'unknown length and late DIB', order: [256, 32, 16], mime: 'image/vnd.microsoft.icon', length: false },
      { name: 'ICO signature under an image/png header', order: [32, 256, 16], mime: 'image/png', length: true },
    ] as const)('displays the 32px frame and stops at it ($name)', async ({ order, mime, length }) => {
      const icon = multiFrameIcon(order)
      expect(icon.bytes.length).toBe(267_438)
      const download = chunkedResponse(icon.bytes, mime, length)
      const fetchIcon = vi.fn<typeof fetch>().mockResolvedValue(download.response)
      const inline = entry === 'browser' ? await readBrowserFavicon(iconUrl, fetchIcon)
        : await searchIcon(createRuntimeFaviconResolver({ resolver: publicAddresses, fetchImpl: fetchIcon }))
      await expectTargetFrame(inline, icon.target)
      expect(fetchIcon).toHaveBeenCalledOnce()
      expect(download.delivered()).toBeGreaterThanOrEqual(icon.targetEnd)
      expect(download.delivered()).toBeLessThan(icon.bytes.length)
      expect(download.cancel).toHaveBeenCalledOnce()
    })
  })

  it('cancels a browser icon read while waiting for the selected late frame', async () => {
    const icon = multiFrameIcon([256, 32, 16])
    let waiting!: () => void, resume!: () => void
    const waitingForFrame = new Promise<void>(resolve => { waiting = resolve })
    const remaining = new Promise<void>(resolve => { resume = resolve })
    const abort = new AbortController()
    const cancel = vi.fn(() => resume())
    let delivered = 0
    const response = new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (delivered === 0) {
          delivered = 512
          controller.enqueue(icon.bytes.subarray(0, delivered))
        } else {
          waiting()
          await remaining
          if (!cancel.mock.calls.length) {
            controller.enqueue(icon.bytes.subarray(delivered))
            delivered = icon.bytes.length
            controller.close()
          }
        }
      },
      cancel,
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'image/x-icon' } })
    const pending = readBrowserFavicon(iconUrl, async () => response, abort.signal)
    try {
      await Promise.race([waitingForFrame, pending.then(() => { throw new Error('Icon read ended before the late frame') })])
      abort.abort()
      resume()
      expect(await pending).toBeUndefined()
      expect(cancel).toHaveBeenCalledOnce()
      expect(delivered).toBeLessThan(icon.targetEnd)
    } finally {
      abort.abort()
      resume()
    }
  })

  it.each(['early DIB', 'gzip with late PNG'] as const)('reads the selected ICO frame over public-address-pinned HTTPS (%s)', async kind => {
    const compressed = kind === 'gzip with late PNG'
    const icon = compressed ? multiFrameIcon([256, 32, 16], await encodeFixture({ create: { width: 32, height: 32, channels: 4, background: green } }))
      : multiFrameIcon([16, 32, 256])
    const wire = compressed ? gzipSync(icon.bytes) : icon.bytes
    const resolver = vi.fn(publicAddresses)
    const connected = vi.fn()
    let sent = 0
    const closed = vi.fn()
    const request = vi.spyOn(https, 'request').mockImplementation((...args) => {
      const options = args[0] as https.RequestOptions, onResponse = args.at(-1)
      if (!options.lookup || typeof onResponse !== 'function') throw new Error('Expected DNS-pinned HTTPS options')
      const req = new EventEmitter() as http.ClientRequest
      const source = Readable.from((async function* () {
        while (sent < wire.length) {
          await setImmediate()
          const end = Math.min(wire.length, sent + (compressed ? 29 : 997))
          const chunk = wire.subarray(sent, end)
          sent = end
          yield chunk
        }
      })(), { objectMode: false, highWaterMark: 1024 })
      const reply = Object.assign(source, {
        statusCode: 200,
        headers: { 'content-type': 'image/ico', ...(compressed ? { 'content-encoding': 'gzip' } : {}), 'content-length': String(wire.length) },
      })
      reply.on('close', closed)
      req.destroy = () => { reply.destroy(); return req }
      req.end = () => {
        options.lookup!(String(options.hostname), { family: 4 }, (error, address, family) => {
          if (error) { req.emit('error', error); return }
          connected(options.hostname, address, family)
          onResponse(reply as http.IncomingMessage)
        })
        return req
      }
      return req
    })
    await expectTargetFrame(await searchIcon(createRuntimeFaviconResolver({ resolver })), icon.target)
    expect(request).toHaveBeenCalledOnce()
    expect(connected).toHaveBeenCalledWith('cdn.example.org', '93.184.216.34', 4)
    if (!compressed) {
      expect(sent).toBeGreaterThanOrEqual(icon.targetEnd)
      expect(sent).toBeLessThan(wire.length)
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce())
    }
  })
})
