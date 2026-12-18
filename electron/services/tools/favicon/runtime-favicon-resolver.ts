// SPDX-License-Identifier: MPL-2.0
import { fetchPublicWebAsset, type RuntimeWebFetchInput } from '../web-fetch/runtime-web-fetch-runner'
import { readFaviconResponse } from './runtime-favicon-body'
import { RUNTIME_FAVICON_MAX_BUFFERED_BYTES } from './runtime-favicon-image'
export { encodeRuntimeFaviconBytes } from './runtime-favicon-image'

/**
 * 站点图标解析：Host 侧取图、缩成小 PNG、转成内嵌图片交给界面。
 *
 * 图标由 Host 获取，渲染进程的 projectSourceFavicon 只放行内嵌图片和 Host
 * 自签的本地媒体地址，任何 http 地址一律拒。这道白名单挡的是「工具结果里塞一个地址就
 * 让渲染进程去请求任意服务器」，不能为了显示图标把它拆掉。
 *
 * 为什么不落一份磁盘缓存：图标字节本来就跟着工具结果进消息库，那份是它的持久副本，
 * 跟着会话一起被删。仓库里没有统一的缓存回收服务（各存储各写各的上限，设置里也没有
 * 清缓存入口），再开一份磁盘缓存就是第二份没人负责清的拷贝。所以这里只做进程内的、
 * 有条数上限和过期时间的域名表，用来避免一次会话里对同一个站重复取图，进程退出就没了。
 *
 * ICO 按目录提取适合 32 像素显示的图层。其余位图在缓冲预算内交给解码器，
 * 无法缩放时只允许原样内嵌小图。
 */

export const RUNTIME_FAVICON_CACHE_LIMIT = 128
export const RUNTIME_FAVICON_CACHE_TTL_MS = 6 * 60 * 60 * 1_000
/** Background icon lookups should release their network resources promptly. */
export const RUNTIME_FAVICON_TIMEOUT_MS = 2_000
// Preserve the redirect limit of the Fetch transport previously used for icons.
const MAX_FAVICON_REDIRECTS = 20

export interface RuntimeFaviconRequest {
  /** 缓存键，传站点主机名，让同一个站在一次会话里只取一次。 */
  key: string
  url: string
  signal?: AbortSignal
  /** Every HTTPS hop for a web_fetch page icon must stay on the page's hostname. */
  requiredHostname?: string
  /** Return any cached icon now and warm the cache on a miss. */
  background?: boolean
}

export type RuntimeFaviconResolver = (request: RuntimeFaviconRequest) => Promise<string | undefined>

export interface RuntimeFaviconResolverOptions {
  /** A test transport. Production connects through the public-address-pinned web_fetch transport. */
  fetchImpl?: typeof fetch
  resolver?: RuntimeWebFetchInput['resolver']
  /** 注入点：默认是 nativeImage 缩图 + 小图原样内嵌，测试里换成确定性实现。 */
  encodeIcon?: (bytes: Uint8Array, contentType: string) => string | undefined
  now?: () => number
  /** Budget for a whole encoded raster or buffered ICO frame. */
  maxResponseBytes?: number
  cacheLimit?: number
  cacheTtlMs?: number
  timeoutMs?: number
}

interface FaviconCacheEntry {
  at: number
  value?: string
}

/**
 * 图标地址的准入：只收 https，且主机得是个公网名字。
 * 这是纵深防御，两个调用方各自还有更紧的约束：搜索那边只收服务商给的地址并过一遍
 * 搜索结果的主机黑名单，读网页那边只收与页面同主机的地址。
 */
export function sanitizeRuntimeFaviconUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 2_048) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return undefined
  }
  const host = url.hostname.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host || !host.includes('.') || host === 'localhost') {
    return undefined
  }
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return undefined
  }
  url.hash = ''
  return url.toString()
}

function isSupportedIconContentType(value: string | null): boolean {
  const type = value?.split(';')[0]?.trim().toLowerCase() ?? ''
  // svg 两头都不收：nativeImage 解不了，渲染侧白名单也不放行。
  return type.startsWith('image/') && type !== 'image/svg+xml'
}

export function createRuntimeFaviconResolver(
  options: RuntimeFaviconResolverOptions = {},
): RuntimeFaviconResolver {
  const now = options.now ?? Date.now
  const maxBufferedBytes = options.maxResponseBytes ?? RUNTIME_FAVICON_MAX_BUFFERED_BYTES
  const cacheLimit = options.cacheLimit ?? RUNTIME_FAVICON_CACHE_LIMIT
  const cacheTtlMs = options.cacheTtlMs ?? RUNTIME_FAVICON_CACHE_TTL_MS
  const timeoutMs = options.timeoutMs ?? RUNTIME_FAVICON_TIMEOUT_MS
  const cache = new Map<string, FaviconCacheEntry>()
  const inflight = new Map<string, Promise<string | undefined>>()

  const remember = (key: string, value: string | undefined) => {
    // 失败也记：不然一个没图标的站每次搜索都要重试一遍。
    cache.set(key, value === undefined ? { at: now() } : { at: now(), value })
    while (cache.size > cacheLimit) {
      const oldest = cache.keys().next()
      if (oldest.done) {
        break
      }
      cache.delete(oldest.value)
    }
  }

  const download = async (initialUrl: string, requiredHostname?: string, signal?: AbortSignal): Promise<string | undefined> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const forwardAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', forwardAbort, { once: true })
    try {
      let url = initialUrl
      const visited = new Set<string>()
      while (!visited.has(url) && visited.size <= MAX_FAVICON_REDIRECTS) {
        controller.signal.throwIfAborted()
        visited.add(url)
        const response = await fetchPublicWebAsset({
          url, requiredHostname, signal: controller.signal,
          accept: 'image/png,image/webp,image/*;q=0.8', acceptsContentType: isSupportedIconContentType,
          resolver: options.resolver, fetchImpl: options.fetchImpl,
        })
        if (!response) return undefined
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location')
          if (!location) return undefined
          const next = new URL(location, url)
          const allowed = sanitizeRuntimeFaviconUrl(next.href)
          if (!allowed) return undefined
          url = allowed
          continue
        }
        if (!response.ok || !response.body) return undefined
        return await readFaviconResponse(response, { signal: controller.signal, maxBufferedBytes, encodeIcon: options.encodeIcon })
      }
      return undefined
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
    }
  }

  return async (request: RuntimeFaviconRequest): Promise<string | undefined> => {
    const site = typeof request.key === 'string' && request.key ? request.key : request.url
    const key = JSON.stringify([site, request.requiredHostname ?? null])
    const cached = cache.get(key)
    if (cached && now() - cached.at < cacheTtlMs) {
      return cached.value
    }
    const url = sanitizeRuntimeFaviconUrl(request.url)
    if (!url || request.signal?.aborted) {
      if (request.signal?.aborted) return undefined
      remember(key, undefined)
      return undefined
    }
    const pending = inflight.get(key)
    if (pending) {
      // 同一次搜索里同域名的多条结果只发一次请求。
      return request.background ? undefined : pending
    }
    const task = download(url, request.requiredHostname, request.signal)
      .then((value) => {
        if (!request.signal?.aborted) remember(key, value)
        return value
      })
      .catch(() => {
        remember(key, undefined)
        return undefined
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, task)
    return request.background ? undefined : task
  }
}

let sharedResolver: RuntimeFaviconResolver | undefined

/** 生产环境共用一份，缓存才有意义。 */
export function resolveRuntimeFavicon(request: RuntimeFaviconRequest): Promise<string | undefined> {
  sharedResolver ??= createRuntimeFaviconResolver()
  return sharedResolver(request)
}
