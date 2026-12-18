// SPDX-License-Identifier: MPL-2.0
import { app as electronApp, net as electronNet, session as electronSession } from 'electron'
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import { markMcpRequestNotSent, mcpRequestNotSent } from './mcp-remote-errors'

export type FetchPort = (input: URL, init?: RequestInit) => Promise<Response>
type RemoteMcpResolvedAddress = Readonly<{
  address: string
  family: 4 | 6
}>
export type RemoteMcpDnsResolver = (hostname: string) => Promise<readonly RemoteMcpResolvedAddress[]>

const REMOTE_MCP_BLOCKED_ADDRESSES = new BlockList()

// 198.18.0.0/15 is intentionally omitted so Clash/Surge/Mihomo TUN Fake-IP
// virtual addresses can connect to public HTTPS MCP and OAuth endpoints.
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  REMOTE_MCP_BLOCKED_ADDRESSES.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 96],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:10::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  REMOTE_MCP_BLOCKED_ADDRESSES.addSubnet(network, prefix, 'ipv6')
}

function normalizedHostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
}

function extractMappedIpv4(address: string): string | undefined {
  if (!address.toLowerCase().startsWith('::ffff:')) return undefined
  const tail = address.slice(7)
  if (isIP(tail) === 4) return tail
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(tail)
  if (!hexMatch) return undefined
  const hi = Number.parseInt(hexMatch[1]!, 16)
  const lo = Number.parseInt(hexMatch[2]!, 16)
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

export function isBlockedRemoteMcpAddress(address: string, family: 4 | 6): boolean {
  if (family === 6 && address.toLowerCase().startsWith('::ffff:')) {
    const mapped = extractMappedIpv4(address)
    return mapped === undefined || REMOTE_MCP_BLOCKED_ADDRESSES.check(mapped, 'ipv4')
  }
  return REMOTE_MCP_BLOCKED_ADDRESSES.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
}

function validateRemoteMcpTargetUrl(url: URL, configuredEndpoints: readonly URL[]) {
  const explicitlyConfigured = configuredEndpoints.some(endpoint => endpoint.origin === url.origin)
  if (
    url.protocol !== 'https:' && !(explicitlyConfigured && url.protocol === 'http:')
    || url.username
    || url.password
    || url.hash
  ) {
    throw new Error('mcp_remote_url_invalid')
  }
  const hostname = normalizedHostname(url)
  const literalFamily = isIP(hostname)
  if (!explicitlyConfigured) {
    if (
      !hostname
      || hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || ((literalFamily === 4 || literalFamily === 6) && isBlockedRemoteMcpAddress(hostname, literalFamily))
    ) {
      throw new Error('mcp_remote_destination_forbidden')
    }
  }
  return { explicitlyConfigured, hostname, literalFamily }
}

export async function defaultRemoteMcpDnsResolver(hostname: string): Promise<readonly RemoteMcpResolvedAddress[]> {
  try {
    const results = await lookup(hostname, { all: true, verbatim: true })
    return results.flatMap((result) => (
      result.family === 4 || result.family === 6
        ? [{ address: result.address, family: result.family }]
        : []
    ))
  } catch (error) {
    throw new Error('mcp_remote_dns_resolution_failed', { cause: error })
  }
}

async function resolveAllowedRemoteMcpAddresses(
  url: URL,
  resolver: RemoteMcpDnsResolver,
  configuredEndpoints: readonly URL[],
): Promise<readonly RemoteMcpResolvedAddress[]> {
  const { explicitlyConfigured, hostname, literalFamily } = validateRemoteMcpTargetUrl(url, configuredEndpoints)
  const addresses = literalFamily === 4 || literalFamily === 6
    ? [{ address: hostname, family: literalFamily } as const]
    : await resolver(hostname)
  const allowed = addresses.filter(({ address, family }) => (
    isIP(address) === family && (explicitlyConfigured || !isBlockedRemoteMcpAddress(address, family))
  ))
  if (allowed.length === 0) {
    throw new Error('mcp_remote_destination_forbidden')
  }
  return Object.freeze(allowed.map((address) => Object.freeze({ ...address })))
}

function responseHeadersFromRaw(rawHeaders: readonly string[]) {
  const headers = new Headers()
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    const value = rawHeaders[index + 1]
    if (name && value !== undefined) headers.append(name, value)
  }
  return headers
}

/** HTTPS carries no request byte before its TLS session exists, and a pooled
 * socket already has one. Only failures before that are proof of non-delivery. */
export function rejectWithMcpDeliveryEvidence(request: ClientRequest, reject: (error: unknown) => void, secure = true): void {
  let connected = false
  request.once('socket', socket => {
    if (request.reusedSocket) connected = true
    else socket.once(secure ? 'secureConnect' : 'connect', () => { connected = true })
  })
  request.once('error', error => reject(connected ? error : markMcpRequestNotSent(error)))
}

async function resolveMcpRequestTarget(url: URL, resolver: RemoteMcpDnsResolver, configuredEndpoints: readonly URL[]): Promise<readonly RemoteMcpResolvedAddress[]> {
  try { return await resolveAllowedRemoteMcpAddresses(url, resolver, configuredEndpoints) }
  catch (error) { throw markMcpRequestNotSent(error) }
}

function readEnvCaseInsensitive(key: string): string | undefined {
  const direct = process.env[key] ?? process.env[key.toLowerCase()]
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const lower = key.toLowerCase()
  for (const [entryKey, value] of Object.entries(process.env)) {
    if (entryKey.toLowerCase() === lower && typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function hasConfiguredEnvProxy(protocol: string): boolean {
  const specific = protocol === 'https:' ? readEnvCaseInsensitive('HTTPS_PROXY') : readEnvCaseInsensitive('HTTP_PROXY')
  return Boolean(specific || readEnvCaseInsensitive('ALL_PROXY'))
}

let cachedProxyDispatcher: { signature: string; agent: EnvHttpProxyAgent } | undefined

function isNonDirectPacProxy(pacResult: string | undefined): boolean {
  if (typeof pacResult !== 'string') return false
  return pacResult
    .split(';')
    .some(directive => /^(?:PROXY|SOCKS|SOCKS4|SOCKS5|HTTP|HTTPS)\b/iu.test(directive.trim()))
}

export function sendElectronNetRequest(
  url: URL,
  init: RequestInit = {},
  requestFactory: (options: Electron.ClientRequestConstructorOptions) => Electron.ClientRequest = options => electronNet.request(options),
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(markMcpRequestNotSent(init.signal.reason ?? new Error('MCP request aborted')))
      return
    }
    let settled = false
    let requestEnded = false
    let responseStarted = false
    const request = requestFactory({
      url: url.toString(),
      method: init.method ?? 'GET',
      redirect: 'manual',
      credentials: 'omit',
    })
    const headers = new Headers(init.headers)
    headers.forEach((value, name) => {
      request.setHeader(name, value)
    })
    const onAbort = () => {
      request.abort()
      if (!settled) {
        settled = true
        const abortErr = init.signal?.reason ?? new Error('MCP request aborted')
        // Once request.end() has been called on Electron's ClientRequest, we have
        // no transport proof that request bytes did not leave the Host.
        reject(requestEnded || responseStarted ? abortErr : markMcpRequestNotSent(abortErr))
      }
    }
    init.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanupAbort = () => {
      init.signal?.removeEventListener('abort', onAbort)
    }
    request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return
      settled = true
      responseStarted = true
      cleanupAbort()
      const mappedHeaders = new Headers()
      for (const [name, values] of Object.entries(responseHeaders ?? {})) {
        if (Array.isArray(values)) {
          for (const item of values) mappedHeaders.append(name, item)
        }
      }
      if (redirectUrl && !mappedHeaders.has('location')) {
        mappedHeaders.set('location', redirectUrl)
      }
      resolve(new Response(null, { status: statusCode, headers: mappedHeaders }))
      request.abort()
    })
    request.once('response', (incoming) => {
      if (settled) return
      settled = true
      responseStarted = true
      const status = incoming.statusCode || 500
      const mappedHeaders = new Headers()
      for (const [name, rawVal] of Object.entries(incoming.headers ?? {})) {
        if (Array.isArray(rawVal)) {
          for (const item of rawVal) mappedHeaders.append(name, item)
        } else if (typeof rawVal === 'string') {
          mappedHeaders.append(name, rawVal)
        }
      }
      if (status === 204 || status === 205 || status === 304) {
        cleanupAbort()
        resolve(new Response(null, { status, statusText: incoming.statusMessage, headers: mappedHeaders }))
        return
      }
      let streamClosed = false
      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const finishClose = () => {
            if (streamClosed) return
            streamClosed = true
            cleanupAbort()
            try { controller.close() } catch { /* already closed */ }
          }
          const finishError = (err: unknown) => {
            if (streamClosed) return
            streamClosed = true
            cleanupAbort()
            try { controller.error(err) } catch { /* already closed */ }
          }
          // Electron IncomingMessage requires 'end' to be attached before 'data'.
          incoming.once('end', finishClose)
          incoming.once('error', finishError)
          incoming.once('aborted', () => {
            finishError(
              init.signal?.aborted
                ? (init.signal.reason ?? new Error('MCP request aborted'))
                : new Error('mcp_response_stream_aborted'),
            )
          })
          incoming.on('data', (chunk: Buffer) => {
            if (streamClosed) return
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          })
        },
        cancel() {
          streamClosed = true
          cleanupAbort()
          request.abort()
        },
      })
      resolve(new Response(bodyStream, { status, statusText: incoming.statusMessage, headers: mappedHeaders }))
    })
    request.once('error', (error) => {
      if (settled) return
      settled = true
      cleanupAbort()
      reject(error)
    })
    const body = init.body
    if (body === undefined || body === null) {
      requestEnded = true
      request.end()
    } else if (typeof body === 'string') {
      requestEnded = true
      request.end(body)
    } else if (body instanceof Uint8Array) {
      requestEnded = true
      request.end(Buffer.from(body))
    } else if (body instanceof URLSearchParams) {
      requestEnded = true
      request.end(body.toString())
    } else {
      settled = true
      cleanupAbort()
      request.abort()
      reject(markMcpRequestNotSent(new Error('mcp_remote_request_body_invalid')))
    }
  })
}

function normalizeHttpEnvProxyUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString()
  } catch {
    // Ignore non-HTTP or malformed proxy values so undici EnvHttpProxyAgent stays valid.
  }
  return undefined
}

async function resolveHostProxyFetch(url: URL): Promise<((input: URL, init?: RequestInit) => Promise<Response>) | undefined> {
  const envProxyConfigured = hasConfiguredEnvProxy(url.protocol)
  const electronRequest = (electronNet as { request?: typeof electronNet.request } | undefined)?.request
  if (typeof electronRequest === 'function') {
    let systemProxyActive = false
    try {
      if (
        typeof electronApp?.isReady === 'function'
        && electronApp.isReady()
        && typeof electronSession?.defaultSession?.resolveProxy === 'function'
      ) {
        const pac = await electronSession.defaultSession.resolveProxy(url.toString())
        systemProxyActive = isNonDirectPacProxy(pac)
      }
    } catch {
      systemProxyActive = false
    }
    if (systemProxyActive) {
      return (target, init) => sendElectronNetRequest(target, init)
    }
    // When Windows/OS system proxy is off, fall through to EnvHttpProxyAgent if
    // HTTPS_PROXY/HTTP_PROXY/ALL_PROXY is set in process.env.
    if (!envProxyConfigured) return undefined
  }
  if (!envProxyConfigured) return undefined
  const allProxy = normalizeHttpEnvProxyUrl(readEnvCaseInsensitive('ALL_PROXY'))
  const httpProxy = normalizeHttpEnvProxyUrl(readEnvCaseInsensitive('HTTP_PROXY')) ?? allProxy
  const httpsProxy = normalizeHttpEnvProxyUrl(readEnvCaseInsensitive('HTTPS_PROXY')) ?? allProxy
  const noProxy = readEnvCaseInsensitive('NO_PROXY')
  if (!httpProxy && !httpsProxy) return undefined
  const signature = JSON.stringify([httpsProxy ?? '', httpProxy ?? '', noProxy ?? ''])
  if (cachedProxyDispatcher?.signature !== signature) {
    cachedProxyDispatcher = {
      signature,
      agent: new EnvHttpProxyAgent({
        ...(httpProxy ? { httpProxy } : {}),
        ...(httpsProxy ? { httpsProxy } : {}),
        ...(noProxy ? { noProxy } : {}),
      }),
    }
  }
  const dispatcher = cachedProxyDispatcher.agent
  return async (target, init) => {
    const body = init?.body
    const normalizedBody = body instanceof URLSearchParams ? body.toString() : body
    const normalizedHeaders = init?.headers
      ? Array.from(new Headers(init.headers).entries())
      : undefined
    return await undiciFetch(target.toString(), {
      method: init?.method,
      headers: normalizedHeaders,
      body: normalizedBody as string | Uint8Array | null | undefined,
      redirect: 'manual',
      signal: init?.signal ?? undefined,
      dispatcher,
    }) as unknown as Response
  }
}

function sendPinnedRequest(
  url: URL,
  target: RemoteMcpResolvedAddress,
  originalHostname: string,
  headers: Headers,
  init: RequestInit,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const secure = url.protocol === 'https:'
    const request = (secure ? httpsRequest : httpRequest)({
      protocol: url.protocol,
      hostname: target.address,
      family: target.family,
      port: url.port ? Number(url.port) : secure ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(headers.entries()),
      ...(secure && isIP(originalHostname) === 0 ? { servername: originalHostname } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    }, (incoming) => {
      const status = incoming.statusCode ?? 500
      const body = status === 204 || status === 205 || status === 304
        ? null
        : Readable.toWeb(incoming) as ReadableStream<Uint8Array>
      resolve(new Response(body, {
        status,
        statusText: incoming.statusMessage,
        headers: responseHeadersFromRaw(incoming.rawHeaders),
      }))
    })
    rejectWithMcpDeliveryEvidence(request, reject, secure)
    const body = init.body
    if (body === undefined || body === null) request.end()
    else if (typeof body === 'string' || body instanceof Uint8Array) request.end(body)
    else if (body instanceof URLSearchParams) request.end(body.toString())
    else {
      request.destroy()
      reject(markMcpRequestNotSent(new Error('mcp_remote_request_body_invalid')))
    }
  })
}

/** A configured MCP origin may be local/private. Discovered third-party URLs
 * retain the public HTTPS policy; production respects Host/system proxies. */
export function createPinnedHttpFetch(resolver: RemoteMcpDnsResolver, beforeSend?: () => void, configuredEndpoints: readonly URL[] = []): FetchPort {
  return async (url, init = {}) => {
    let validated: ReturnType<typeof validateRemoteMcpTargetUrl>
    try {
      validated = validateRemoteMcpTargetUrl(url, configuredEndpoints)
    } catch (error) {
      throw markMcpRequestNotSent(error)
    }
    const { explicitlyConfigured, hostname, literalFamily } = validated
    if (resolver === defaultRemoteMcpDnsResolver && !isLoopbackHostname(hostname)) {
      const proxyFetch = await resolveHostProxyFetch(url)
      if (proxyFetch) {
        if (!explicitlyConfigured && literalFamily === 0) {
          let localAddresses: readonly RemoteMcpResolvedAddress[] | undefined
          try {
            localAddresses = await resolver(hostname)
          } catch {
            // Proxy-only DNS environments resolve external hostnames on the proxy.
            localAddresses = undefined
          }
          if (localAddresses && localAddresses.length > 0) {
            const allAllowedPublicAddresses = localAddresses.every(({ address, family }) => (
              isIP(address) === family && !isBlockedRemoteMcpAddress(address, family)
            ))
            if (!allAllowedPublicAddresses) {
              throw markMcpRequestNotSent(new Error('mcp_remote_destination_forbidden'))
            }
          }
        }
        try { beforeSend?.(); init.signal?.throwIfAborted() } catch (error) { throw markMcpRequestNotSent(error) }
        return await proxyFetch(url, { ...init, redirect: 'manual' })
      }
    }
    const targets = await resolveMcpRequestTarget(url, resolver, configuredEndpoints)
    try { beforeSend?.(); init.signal?.throwIfAborted() } catch (error) { throw markMcpRequestNotSent(error) }
    if (targets.length === 0) throw markMcpRequestNotSent(new Error('mcp_remote_dns_resolution_failed'))
    const originalHostname = normalizedHostname(url)
    const headers = new Headers(init.headers)
    headers.set('Host', url.host)
    let lastError: unknown
    for (let index = 0; index < targets.length; index++) {
      try {
        return await sendPinnedRequest(url, targets[index]!, originalHostname, headers, init)
      } catch (error) {
        lastError = error
        if (index + 1 >= targets.length || init.signal?.aborted || !mcpRequestNotSent(error)) {
          throw error
        }
      }
    }
    throw lastError
  }
}

export function bindRemoteMcpNetworkPolicy(fetchPort: FetchPort, resolver: RemoteMcpDnsResolver, beforeSend?: () => void, configuredEndpoints: readonly URL[] = []): FetchPort {
  return async (url, init) => {
    await resolveMcpRequestTarget(url, resolver, configuredEndpoints)
    try { beforeSend?.(); init?.signal?.throwIfAborted() } catch (error) { throw markMcpRequestNotSent(error) }
    return fetchPort(url, { ...init, redirect: 'manual' })
  }
}
