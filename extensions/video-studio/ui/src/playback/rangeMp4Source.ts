// SPDX-License-Identifier: MPL-2.0
import type { MP4Clip } from '@webav/av-cliper'
import { t } from '../i18n.ts'

// Prevent third-party OPFS temporary-file startup probe inside opaque sandboxed iframes
// (where storage directory access raises SecurityError).
if (typeof globalThis !== 'undefined' && typeof globalThis.window !== 'undefined' && globalThis.window.origin === 'null') {
  Reflect.set(globalThis, '__opfs_tools_tmpfile_init__', true)
}

export type PreviewQualityMode = 'proxy' | 'original'

export interface HbsRangeReadOptions {
  readonly at?: number
}

export interface HbsRangeMp4Reader {
  read(size: number, opts?: HbsRangeReadOptions): Promise<ArrayBuffer>
  getSize(): Promise<number>
  close(): Promise<void>
}

export interface HbsRangeMp4SourceOptions {
  readonly prefetchChunkBytes?: number
  readonly maxCacheBytes?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly name?: string
}

export interface HbsRangeCacheStats {
  readonly networkRequests: number
  readonly cacheHits: number
  readonly bytesFetched: number
  readonly cachedBytes: number
  readonly closed: boolean
}

export interface HbsRangeMp4Source {
  readonly kind: 'file'
  readonly path: string
  readonly name: string
  readonly streamUrl: string
  readonly byteLength: number
  createReader(): Promise<HbsRangeMp4Reader>
  getSize(): Promise<number>
  stats(): HbsRangeCacheStats
  close(): void
}

export interface ResolvedAssetStream {
  readonly assetId: string
  readonly streamUrl: string
  readonly byteLength: number
  readonly mode: PreviewQualityMode
  readonly usedProxy: boolean
  readonly mimeType?: string
}

export interface PreviewAssetSourceCandidates {
  readonly assetId: string
  readonly originalStreamUrl: string
  readonly originalByteLength: number
  readonly proxyStreamUrl?: string
  readonly proxyByteLength?: number
  readonly mimeType?: string
}

const DEFAULT_PREFETCH_CHUNK_BYTES = 512 * 1024
const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024

function assertValidStreamUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) {
    throw new Error(t('媒体流地址不能为空'))
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(t('媒体流地址格式无效'))
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') {
      throw new Error(t('沙箱媒体源禁止访问外部网络地址'))
    }
  } else if (parsed.protocol !== 'hbs-extension:' && parsed.protocol !== 'blob:') {
    throw new Error(t('不支持的媒体流协议：{{protocol}}', { protocol: parsed.protocol }))
  }
  return trimmed
}

function normalizePositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.floor(value))
}

function createAbortError(message = 'Range read aborted'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function combineSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  if (!b) return a
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b])
  }
  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
  }
  if (a.aborted || b.aborted) {
    abort()
  } else {
    a.addEventListener('abort', abort, { once: true })
    b.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

function parseContentRangeTotal(headerValue: string | null): number | null {
  if (!headerValue) return null
  const match = /^bytes\s+\d+-\d+\/(\d+)$/iu.exec(headerValue.trim())
  if (!match?.[1]) return null
  const total = Number(match[1])
  return Number.isSafeInteger(total) && total >= 0 ? total : null
}

/**
 * Selects proxy vs original stream URL deterministically for a media asset.
 * When `mode === 'proxy'` and a valid proxy stream is present, prefers the lightweight 480p proxy;
 * switching to `'original'` always binds the full-resolution fileLease / slot-asset stream.
 */
export function selectPreviewAssetStream(
  candidate: PreviewAssetSourceCandidates,
  mode: PreviewQualityMode,
): ResolvedAssetStream {
  const hasProxy =
    typeof candidate.proxyStreamUrl === 'string' &&
    candidate.proxyStreamUrl.trim().length > 0 &&
    Number.isFinite(candidate.proxyByteLength) &&
    (candidate.proxyByteLength ?? 0) > 0

  if (mode === 'proxy' && hasProxy) {
    return {
      assetId: candidate.assetId,
      streamUrl: candidate.proxyStreamUrl!.trim(),
      byteLength: Math.floor(candidate.proxyByteLength!),
      mode: 'proxy',
      usedProxy: true,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
    }
  }

  return {
    assetId: candidate.assetId,
    streamUrl: candidate.originalStreamUrl.trim(),
    byteLength: Math.max(0, Math.floor(candidate.originalByteLength)),
    mode,
    usedProxy: false,
    ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
  }
}

/**
 * Casts an `HbsRangeMp4Source` to the source union accepted by `MP4Clip`.
 * At runtime `MP4Clip` only checks `source.kind === 'file' && source.createReader instanceof Function`
 * and calls `reader.read(size, { at: offset })` + `reader.close()`.
 */
export function toMp4ClipSource(source: HbsRangeMp4Source): ConstructorParameters<typeof MP4Clip>[0] {
  return source as unknown as ConstructorParameters<typeof MP4Clip>[0]
}

/**
 * Zero-OPFS, zero-OOM HTTP 206 Range adapter for `MP4Clip`.
 * Consumes HBS `hbs-extension://<token>/__file-lease/...` or `/__slot-asset/...` URLs directly
 * with an aligned LRU page cache (default 4 MiB sliding window) and strict `AbortSignal` cleanup.
 */
export function createHbsRangeMp4Source(
  streamUrl: string,
  byteLength: number,
  options?: HbsRangeMp4SourceOptions,
): HbsRangeMp4Source {
  const safeUrl = assertValidStreamUrl(streamUrl)
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new RangeError(t('无效的媒体字节长度：{{byteLength}}', { byteLength: String(byteLength) }))
  }

  const chunkBytes = normalizePositiveInt(
    options?.prefetchChunkBytes ?? DEFAULT_PREFETCH_CHUNK_BYTES,
    DEFAULT_PREFETCH_CHUNK_BYTES,
  )
  const maxCacheBytes = Math.max(
    chunkBytes,
    normalizePositiveInt(options?.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES, DEFAULT_MAX_CACHE_BYTES),
  )
  const fetchFn: typeof fetch = options?.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const externalSignal = options?.signal

  let knownSize = byteLength
  let closed = false
  let networkRequests = 0
  let cacheHits = 0
  let bytesFetched = 0
  let cachedBytes = 0

  const lifecycle = new AbortController()
  const activeReaders = new Set<AbortController>()
  const pageCache = new Map<number, Uint8Array>()
  const inflightPages = new Map<number, Promise<Uint8Array>>()

  function evictIfNeeded(): void {
    while (cachedBytes > maxCacheBytes && pageCache.size > 0) {
      const oldestKey = pageCache.keys().next().value
      if (oldestKey === undefined) break
      const evicted = pageCache.get(oldestKey)
      pageCache.delete(oldestKey)
      if (evicted) cachedBytes -= evicted.byteLength
    }
  }

  function touchPage(pageIndex: number, bytes: Uint8Array): void {
    const existing = pageCache.get(pageIndex)
    if (existing) {
      cachedBytes -= existing.byteLength
      pageCache.delete(pageIndex)
    }
    pageCache.set(pageIndex, bytes)
    cachedBytes += bytes.byteLength
    evictIfNeeded()
  }

  function getCachedPage(pageIndex: number): Uint8Array | undefined {
    const found = pageCache.get(pageIndex)
    if (!found) return undefined
    // Refresh LRU order.
    pageCache.delete(pageIndex)
    pageCache.set(pageIndex, found)
    return found
  }

  async function fetchRangeBytes(start: number, endInclusive: number, signal: AbortSignal): Promise<Uint8Array> {
    if (closed || signal.aborted) {
      throw createAbortError()
    }
    const expectedLen = endInclusive - start + 1
    if (expectedLen <= 0) {
      return new Uint8Array(0)
    }

    const reqAbort = new AbortController()
    const requestSignal = combineSignals(signal, reqAbort.signal)
    networkRequests += 1
    const response = await fetchFn(safeUrl, {
      method: 'GET',
      headers: {
        Range: `bytes=${start}-${endInclusive}`,
      },
      signal: requestSignal,
    })

    if (response.status !== 206 && response.status !== 200) {
      reqAbort.abort()
      throw new Error(
        t('HTTP Range 读取失败：状态码 {{status}}（bytes={{start}}-{{end}}）', {
          status: response.status,
          start,
          end: endInclusive,
        }),
      )
    }

    const totalFromHeader = parseContentRangeTotal(response.headers?.get?.('content-range') ?? null)
    if (totalFromHeader !== null && totalFromHeader >= 0) {
      knownSize = totalFromHeader
    }

    if (response.status === 200) {
      const contentLenRaw = response.headers?.get?.('content-length')
      const contentLen = contentLenRaw ? Number(contentLenRaw) : NaN
      if (knownSize === 0 && Number.isSafeInteger(contentLen) && contentLen > 0) {
        knownSize = contentLen
      }

      // Stream HTTP 200 incrementally and cancel as soon as [start, endInclusive] is filled,
      // never buffering the whole media file into memory.
      if (response.body && typeof response.body.getReader === 'function') {
        const bodyReader = response.body.getReader()
        const out = new Uint8Array(expectedLen)
        let streamPos = 0
        let written = 0
        try {
          while (written < expectedLen) {
            if (closed || signal.aborted) {
              await bodyReader.cancel().catch(() => {})
              reqAbort.abort()
              throw createAbortError()
            }
            const { done, value } = await bodyReader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue

            const chunkStart = streamPos
            const chunkEnd = chunkStart + value.byteLength
            bytesFetched += value.byteLength

            if (chunkEnd > start && chunkStart <= endInclusive) {
              const copyFrom = Math.max(0, start - chunkStart)
              const copyTo = Math.min(value.byteLength, endInclusive + 1 - chunkStart)
              const count = copyTo - copyFrom
              if (count > 0) {
                out.set(value.subarray(copyFrom, copyTo), written)
                written += count
              }
            }
            streamPos = chunkEnd
            if (streamPos > endInclusive) {
              break
            }
          }
        } finally {
          await bodyReader.cancel().catch(() => {})
          bodyReader.releaseLock()
          reqAbort.abort()
        }
        if (closed || signal.aborted) {
          throw createAbortError()
        }
        return written === expectedLen ? out : out.slice(0, written)
      }

      // Rare fallback when a synthetic Response mock has no ReadableStream body.
      const raw = await response.arrayBuffer()
      if (closed || signal.aborted) {
        throw createAbortError()
      }
      const bytes = new Uint8Array(raw)
      bytesFetched += bytes.byteLength
      if (knownSize === 0 && bytes.byteLength > 0) {
        knownSize = bytes.byteLength
      }
      const sliceEnd = Math.min(bytes.byteLength, endInclusive + 1)
      return start >= sliceEnd ? new Uint8Array(0) : bytes.slice(start, sliceEnd)
    }

    const raw = await response.arrayBuffer()
    if (closed || signal.aborted) {
      throw createAbortError()
    }
    const bytes = new Uint8Array(raw)
    bytesFetched += bytes.byteLength
    return bytes.byteLength > expectedLen ? bytes.slice(0, expectedLen) : bytes
  }

  async function fetchExactRange(start: number, endInclusive: number, signal: AbortSignal): Promise<Uint8Array> {
    const totalNeeded = endInclusive - start + 1
    if (totalNeeded <= 0) return new Uint8Array(0)
    const first = await fetchRangeBytes(start, endInclusive, signal)
    if (first.byteLength === 0 || first.byteLength >= totalNeeded) {
      return first
    }
    const assembled = new Uint8Array(totalNeeded)
    assembled.set(first, 0)
    let filled = first.byteLength
    while (filled < totalNeeded && start + filled < knownSize) {
      const next = await fetchRangeBytes(start + filled, endInclusive, signal)
      if (next.byteLength === 0) break
      const take = Math.min(next.byteLength, totalNeeded - filled)
      assembled.set(next.subarray(0, take), filled)
      filled += take
    }
    return filled === totalNeeded ? assembled : assembled.slice(0, filled)
  }

  const sourceSignal = combineSignals(lifecycle.signal, externalSignal)

  async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw createAbortError()
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(createAbortError())
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        error => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  async function loadPage(pageIndex: number, readerSignal: AbortSignal, cacheResult: boolean): Promise<Uint8Array> {
    if (closed || readerSignal.aborted) {
      throw createAbortError()
    }
    const cached = getCachedPage(pageIndex)
    if (cached) {
      cacheHits += 1
      return cached
    }

    let requestPromise = inflightPages.get(pageIndex)
    if (!requestPromise) {
      const pageStart = pageIndex * chunkBytes
      if (pageStart >= knownSize) {
        return new Uint8Array(0)
      }
      const pageEnd = Math.min(knownSize - 1, pageStart + chunkBytes - 1)

      requestPromise = fetchExactRange(pageStart, pageEnd, sourceSignal)
        .then(bytes => {
          inflightPages.delete(pageIndex)
          if (cacheResult && !closed && bytes.byteLength > 0) {
            touchPage(pageIndex, bytes)
          }
          return bytes
        })
        .catch(error => {
          inflightPages.delete(pageIndex)
          throw error
        })

      inflightPages.set(pageIndex, requestPromise)
    }

    return await awaitWithSignal(requestPromise, readerSignal)
  }

  function clearAll(): void {
    if (closed) return
    closed = true
    lifecycle.abort()
    for (const readerAbort of activeReaders) {
      readerAbort.abort()
    }
    activeReaders.clear()
    pageCache.clear()
    inflightPages.clear()
    cachedBytes = 0
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearAll()
    } else {
      externalSignal.addEventListener('abort', clearAll, { once: true })
    }
  }

  const resolvedName = options?.name ?? safeUrl.split('?')[0]?.split('/').pop() ?? 'media.mp4'

  return {
    kind: 'file',
    path: `/${resolvedName}`,
    name: resolvedName,
    streamUrl: safeUrl,
    get byteLength() {
      return knownSize
    },
    async getSize() {
      return knownSize
    },
    stats(): HbsRangeCacheStats {
      return {
        networkRequests,
        cacheHits,
        bytesFetched,
        cachedBytes,
        closed,
      }
    },
    close: clearAll,
    async createReader(): Promise<HbsRangeMp4Reader> {
      if (closed) {
        throw createAbortError('Range MP4 source already closed')
      }
      const readerAbort = new AbortController()
      activeReaders.add(readerAbort)
      const signal = combineSignals(combineSignals(lifecycle.signal, readerAbort.signal), externalSignal)
      let readerClosed = false
      let cursor = 0

      return {
        async read(size: number, opts?: HbsRangeReadOptions): Promise<ArrayBuffer> {
          if (closed || readerClosed || signal.aborted) {
            throw createAbortError()
          }
          if (!Number.isFinite(size) || size <= 0) {
            return new ArrayBuffer(0)
          }

          const rawOffset = opts?.at !== undefined ? opts.at : cursor
          if (!Number.isFinite(rawOffset) || rawOffset < 0) {
            throw new RangeError(t('无效的读取偏移量：{{offset}}', { offset: String(rawOffset) }))
          }
          const offset = Math.floor(rawOffset)
          if (offset >= knownSize) {
            return new ArrayBuffer(0)
          }

          const clampedLength = Math.min(Math.floor(size), knownSize - offset)
          if (clampedLength <= 0) {
            return new ArrayBuffer(0)
          }

          const firstPage = Math.floor(offset / chunkBytes)
          const lastPage = Math.floor((offset + clampedLength - 1) / chunkBytes)
          // Cache pages for normal reads within the LRU window; oversized reads still fetch
          // page-by-page without evicting hot header/moov pages from the LRU cache.
          const shouldCachePages = clampedLength <= maxCacheBytes

          // Fast path: single-page read returns a fresh ArrayBuffer slice.
          if (firstPage === lastPage) {
            const page = await loadPage(firstPage, signal, shouldCachePages)
            const localStart = offset - firstPage * chunkBytes
            const localEnd = Math.min(page.byteLength, localStart + clampedLength)
            if (localStart >= localEnd) {
              return new ArrayBuffer(0)
            }
            const out = new Uint8Array(localEnd - localStart)
            out.set(page.subarray(localStart, localEnd))
            cursor = offset + out.byteLength
            return out.buffer
          }

          // Multi-page read: request aligned pages sequentially and assemble the exact range.
          const output = new Uint8Array(clampedLength)
          let written = 0
          for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex += 1) {
            const page = await loadPage(pageIndex, signal, shouldCachePages)
            const pageStart = pageIndex * chunkBytes
            const copyStart = Math.max(0, offset - pageStart)
            const copyEnd = Math.min(page.byteLength, offset + clampedLength - pageStart)
            if (copyEnd <= copyStart) break
            output.set(page.subarray(copyStart, copyEnd), written)
            written += copyEnd - copyStart
          }

          cursor = offset + written
          return written === output.byteLength ? output.buffer : output.buffer.slice(0, written)
        },

        async getSize(): Promise<number> {
          return knownSize
        },

        async close(): Promise<void> {
          if (readerClosed) return
          readerClosed = true
          readerAbort.abort()
          activeReaders.delete(readerAbort)
          // Release cached pages when the last active reader closes.
          if (activeReaders.size === 0) {
            pageCache.clear()
            cachedBytes = 0
          }
        },
      }
    },
  }
}
