// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import { lookup as dnsLookup } from 'dns/promises'
import http from 'http'
import https from 'https'
import { isIP } from 'net'
import { MIMEType } from 'util'
import { addAbortSignal, Readable, Writable, type Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import sniffHtmlEncoding from 'html-encoding-sniffer'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { createWebObservation } from '@shared/tools/webObservation'
import { MAX_HOST_TIMER_DELAY_MS } from '@shared/runtime/hostTimerDelay'
import { RUNTIME_FAVICON_PIXELS } from '../favicon/runtime-favicon-image'
import type { RuntimeFaviconResolver } from '../favicon/runtime-favicon-resolver'
import { extractRuntimeWebFetchContent, type WebContentRecoverySignal } from './runtime-web-fetch-content'
import { prepareRuntimeWebFetchSnapshot, readRuntimeWebFetchSnapshot } from './runtime-web-fetch-snapshots'

const DEFAULT_MAX_CHARS = 4_000
const DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES = 32 * 1024 * 1024

const ALLOWED_CONTENT_TYPES = [
  'text/',
  'application/json',
  'application/ld+json',
  'application/xhtml+xml',
  'application/xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/markdown',
  'application/x-markdown',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'application/typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/graphql',
  'application/sql',
  'application/x-sh',
  'application/jsonl',
  'application/x-ndjson',
  'application/x-www-form-urlencoded',
] as const

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'auth',
  'authorization',
  'authorization_code',
  'api_key',
  'apikey',
  'api_token',
  'apitoken',
  'session',
  'session_id',
  'sessionid',
  'session_token',
  'sessiontoken',
  'cookie',
  'credential',
  'credentials',
  'access_key',
  'accesskey',
  'access_key_id',
  'accesskeyid',
  'secret_access_key',
  'secretaccesskey',
  'aws_access_key_id',
  'awsaccesskeyid',
  'aws_secret_access_key',
  'awssecretaccesskey',
  'aws_secret_key',
  'awssecretkey',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'security_token',
  'securitytoken',
  'x_amz_security_token',
  'xamzsecuritytoken',
  'x_amz_credential',
  'xamzcredential',
  'id_token',
  'idtoken',
  'bearer_token',
  'bearertoken',
  'csrf_token',
  'csrftoken',
  'xsrf_token',
  'xsrftoken',
  'client_secret',
  'clientsecret',
  'secret_key',
  'secretkey',
  'private_key',
  'privatekey',
  'ssh_private_key',
  'sshprivatekey',
  'rsa_private_key',
  'rsaprivatekey',
])

const SENSITIVE_QUERY_KEY_SUFFIXES = [
  '_token',
  '_secret',
  '_secret_key',
  '_password',
  '_passwd',
  '_api_key',
  '_access_key',
  '_session',
  '_session_id',
  '_cookie',
  '_credential',
  '_credentials',
  '_private_key',
] as const

export type RuntimeWebFetchStatus = 'completed' | 'blocked' | 'failed' | 'timeout'

export interface RuntimeWebFetchResult {
  ok: boolean
  status: RuntimeWebFetchStatus
  reasonCode?: string
  message?: string
  retryable?: boolean
  authentication?: 'github_cli' | 'anonymous'
  retryAfterSeconds?: number
  rateLimit?: { limit?: number; remaining?: number; resetAt?: string }
  browserRecovery?: {
    reason: 'empty_html' | 'unlabeled_graphics' | 'client_redirect' | 'layout_dependent' | 'dynamic_content'
    url: string
    clientRedirectUrl?: string
    signals?: WebContentRecoverySignal[]
  }
  sourceId?: string
  url?: string
  finalUrl?: string
  title?: string
  statusCode?: number
  contentType?: string
  bytes?: number
  fetchedAt: string
  observation?: import('@shared/tools/webObservation').WebObservation
  excerpt?: string
  truncated?: boolean
  format?: 'markdown' | 'text' | 'source'
  sourceVersion?: string
  sourceTruncated?: boolean
  contentRange?: { start: number; end: number; total: number }
  hasMore?: boolean
  nextFetch?: { url: string; cursor: string; maxChars: number }
  sourceFetch?: { url: string; cursor: string; maxChars: number }
  purpose?: string
  /** 站点图标的内嵌图片。不在模型侧白名单上，只到消息库和渲染进程。 */
  favicon?: string
  policy?: {
    status: 'allowed' | 'blocked'
    reasonCode?: string
    safeSummary: string
  }
  diagnostics?: {
    proxyDiscoveryStatus?: RuntimeWebFetchProxyDiscoveryDiagnosticStatus
  }
}

export type RuntimeWebFetchProxyDiscoveryStatus = 'proxy' | 'direct' | 'unknown' | 'failed'
export type RuntimeWebFetchProxyDiscoveryDiagnosticStatus =
  | RuntimeWebFetchProxyDiscoveryStatus
  | 'not_run'

export interface RuntimeWebFetchProxyDiscoveryResult {
  status: RuntimeWebFetchProxyDiscoveryStatus
}

export interface RuntimeWebFetchInput {
  signal?: AbortSignal
  /** Host-owned scope; never accepted from model arguments. */
  sessionId?: string
  cursor?: unknown
  url?: unknown
  purpose?: unknown
  maxChars?: unknown
  /** Host/test safety ceiling on captured decompressed response bytes (defaults to 32 MiB). */
  maxResponseBytes?: number
  timeoutMs?: unknown
  fetchImpl?: typeof fetch
  resolver?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>
  proxyResolver?: (url: string) => Promise<RuntimeWebFetchProxyDiscoveryResult>
  transport?: RuntimeWebFetchTransport
  /** 不传就不取图标，读网页本身不会多发任何请求。 */
  faviconResolver?: RuntimeFaviconResolver
  /** Supplied by the Host after admission; never taken from model arguments. */
  githubAuthorizationResolver?: (input: { url: URL; signal?: AbortSignal; timeoutMs?: number }) => Promise<string | undefined>
}

export interface BoundedHttpResponse {
  status: number
  ok: boolean
  headers: {
    get(name: string): string | null
  }
  bodyBytes: Uint8Array
  text: string
  bytes: number
  truncated: boolean
}

export interface RuntimeWebFetchCompletedCapture {
  response: BoundedHttpResponse
  finalUrl: string
  sourceId: string
  fetchedAt: string
  extractedText: string
}

export interface RuntimeWebFetchObservationCoreResult {
  result: RuntimeWebFetchResult
  completedCapture?: RuntimeWebFetchCompletedCapture
}

export interface RuntimeWebFetchObservationCoreOptions {
  fetchedAt?: unknown
}

export interface RuntimeWebFetchTransportRequest {
  signal?: AbortSignal
  currentUrl: URL
  inputUrl: string
  timeoutMs?: number
  maxResponseBytes?: number
  resolver: NonNullable<RuntimeWebFetchInput['resolver']>
  purpose?: string
  /** Transient Host credential, scoped to the exact GitHub API origin. */
  githubAuthorization?: string
}

export interface RuntimeWebFetchTransport {
  id: 'strict-direct' | 'injected-fetch' | string
  fetch(request: RuntimeWebFetchTransportRequest): Promise<BoundedHttpResponse>
}

class WebFetchTimeoutError extends Error {
  constructor() {
    super('Web fetch timed out.')
    this.name = 'WebFetchTimeoutError'
  }
}

class ResponseCaptureLimitError extends Error {
  constructor() {
    super('Web fetch response capture limit reached.')
    this.name = 'ResponseCaptureLimitError'
  }
}

class WebFetchResultError extends Error {
  constructor(readonly result: RuntimeWebFetchResult) {
    super(result.message ?? result.reasonCode ?? 'Web fetch blocked.')
    this.name = 'WebFetchResultError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isBoundedHttpResponse(value: unknown): value is BoundedHttpResponse {
  if (!isRecord(value)) return false
  const headers = value.headers
  return typeof value.status === 'number' &&
    typeof value.ok === 'boolean' &&
    isRecord(headers) &&
    typeof headers.get === 'function' &&
    value.bodyBytes instanceof Uint8Array &&
    typeof value.text === 'string' &&
    typeof value.bytes === 'number' &&
    Number.isInteger(value.bytes) &&
    value.bytes >= 0 &&
    typeof value.truncated === 'boolean'
}

function readErrorField(error: unknown, field: string): string {
  if (!isRecord(error)) return ''
  const value = error[field]
  return typeof value === 'string' ? value : ''
}

function classifyRequestFailure(error: unknown): {
  status: RuntimeWebFetchStatus
  reasonCode: string
  message: string
} {
  const name = error instanceof Error ? error.name : readErrorField(error, 'name')
  const message = error instanceof Error ? error.message : readErrorField(error, 'message')
  const code = readErrorField(error, 'code')
  const combined = `${code} ${name} ${message}`.toUpperCase()

  if (name === 'AbortError' || error instanceof WebFetchTimeoutError || /\b(?:ETIMEDOUT|ERR_TIMED_OUT|TIMEOUT)\b/.test(combined)) {
    return {
      status: 'timeout',
      reasonCode: 'web_fetch_timeout',
      message: 'The web fetch timed out.',
    }
  }

  if (/(?:ENOTFOUND|EAI_AGAIN|GETADDRINFO|ERR_NAME_NOT_RESOLVED|NAME_RESOLUTION|DNS)/.test(combined)) {
    return {
      status: 'failed',
      reasonCode: 'web_fetch_dns_lookup_failed',
      message: 'The public host could not be resolved.',
    }
  }

  if (/(?:PROXY|TUNNEL|SOCKS)/.test(combined)) {
    return {
      status: 'failed',
      reasonCode: 'web_fetch_proxy_failed',
      message: 'The public URL could not be fetched through the configured network proxy.',
    }
  }

  if (/(?:CERT|TLS|SSL|EPROTO|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|DEPTH_ZERO_SELF_SIGNED)/.test(combined)) {
    return {
      status: 'failed',
      reasonCode: 'web_fetch_tls_failed',
      message: 'The public URL could not be fetched because TLS validation failed.',
    }
  }

  if (/(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|EPERM|EACCES|ERR_CONNECTION|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE|SOCKET|CONNECTION)/.test(combined)) {
    return {
      status: 'failed',
      reasonCode: 'web_fetch_connection_failed',
      message: 'The public URL could not be reached.',
    }
  }

  return {
    status: 'failed',
    reasonCode: 'web_fetch_network_failed',
    message: 'The public URL could not be fetched.',
  }
}

function shouldRunProxyDiscoveryForFailure(reasonCode: string): boolean {
  return reasonCode === 'web_fetch_connection_failed' || reasonCode === 'web_fetch_network_failed'
}

function urlForProxyDiscovery(url: URL): string {
  const discoveryUrl = new URL(url.toString())
  discoveryUrl.hash = ''
  return discoveryUrl.toString()
}

function now() {
  return new Date().toISOString()
}

function hashRef(value: string) {
  return createHash('sha1').update(value).digest('hex').slice(0, 16)
}

function createRuntimeWebFetchSourceId(value: string): string {
  return `web-source:${hashRef(value)}`
}

function readPositiveInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback
  }
  return Math.min(Math.trunc(value), max)
}

function readOptionalString(value: unknown, maxLength?: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return maxLength !== undefined && trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function safeResultUrl(inputUrl?: string): string | undefined {
  if (!inputUrl) return undefined
  let url: URL
  try {
    url = new URL(inputUrl)
  } catch {
    return undefined
  }
  const protocol = url.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    return `${protocol}[redacted]`
  }
  return projectWebSourceUrl(inputUrl)
}

function blocked(reasonCode: string, safeSummary: string, inputUrl?: string, purpose?: string): RuntimeWebFetchResult {
  const safeUrl = safeResultUrl(inputUrl)
  return {
    ok: false,
    status: 'blocked',
    reasonCode,
    message: safeSummary,
    ...(safeUrl ? { url: safeUrl } : {}),
    fetchedAt: now(),
    ...(purpose ? { purpose } : {}),
    policy: {
      status: 'blocked',
      reasonCode,
      safeSummary,
    },
  }
}

function blockedCrossHostRedirect(inputUrl: string, targetUrl: URL, purpose?: string): RuntimeWebFetchResult {
  const safeTargetUrl = safeResultUrl(targetUrl.toString())
  const targetHost = normalizeHostname(targetUrl.hostname)
  const safeSummary = safeTargetUrl
    ? `Redirect blocked to ${safeTargetUrl} (domain ${targetHost}). Retry web_fetch with that URL if it is the intended public target.`
    : `Redirect blocked to a different public host (${targetHost}). Retry web_fetch with the final public URL if it is the intended target.`
  const result = blocked(
    'web_fetch_cross_host_redirect_blocked',
    safeSummary,
    inputUrl,
    purpose,
  )
  return safeTargetUrl ? { ...result, finalUrl: safeTargetUrl } : result
}

function safeProxyDiscoveryDiagnostics(
  status: RuntimeWebFetchProxyDiscoveryDiagnosticStatus | undefined,
): RuntimeWebFetchResult['diagnostics'] | undefined {
  if (!status) return undefined
  return { proxyDiscoveryStatus: status }
}

function failed(
  reasonCode: string,
  safeSummary: string,
  inputUrl?: string,
  purpose?: string,
  diagnostics?: RuntimeWebFetchResult['diagnostics'],
): RuntimeWebFetchResult {
  const safeUrl = safeResultUrl(inputUrl)
  return {
    ok: false,
    status: 'failed',
    reasonCode,
    message: safeSummary,
    ...(safeUrl ? { url: safeUrl } : {}),
    fetchedAt: now(),
    ...(purpose ? { purpose } : {}),
    ...(diagnostics ? { diagnostics } : {}),
    policy: {
      status: 'allowed',
      reasonCode,
      safeSummary,
    },
  }
}

function webFetchCoreResult(
  result: RuntimeWebFetchResult,
  completedCapture?: RuntimeWebFetchCompletedCapture,
): RuntimeWebFetchObservationCoreResult {
  return completedCapture ? { result, completedCapture } : { result }
}

async function maybeProjectProxyRequired(input: {
  failureReasonCode: string
  inputUrl: string
  currentUrl: URL
  purpose?: string
  proxyResolver?: RuntimeWebFetchInput['proxyResolver']
}): Promise<{
  result: RuntimeWebFetchResult | null
  proxyDiscoveryStatus?: RuntimeWebFetchProxyDiscoveryDiagnosticStatus
}> {
  if (!shouldRunProxyDiscoveryForFailure(input.failureReasonCode)) {
    return { result: null }
  }
  if (!input.proxyResolver) {
    return { result: null, proxyDiscoveryStatus: 'not_run' }
  }
  try {
    const discovery = await input.proxyResolver(urlForProxyDiscovery(input.currentUrl))
    if (discovery.status !== 'proxy') {
      return { result: null, proxyDiscoveryStatus: discovery.status }
    }
    const result = failed(
      'web_fetch_proxy_required',
      'A system proxy appears to be required for this public URL, but proxy execution is not enabled.',
      input.inputUrl,
      input.purpose,
      safeProxyDiscoveryDiagnostics('proxy'),
    )
    return { result, proxyDiscoveryStatus: 'proxy' }
  } catch {
    return { result: null, proxyDiscoveryStatus: 'failed' }
  }
}

function normalizeHostname(hostname: string) {
  return hostname.trim().replace(/\.$/, '').toLowerCase()
}

function normalizeQueryKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[-.\s]+/g, '_')
}

const NON_CREDENTIAL_PAGINATION_QUERY_KEYS = new Set([
  'page_token',
  'next_page_token',
  'prev_page_token',
  'previous_page_token',
  'continuation_token',
  'sync_token',
  'cursor_token',
])

function isSensitiveQueryKey(key: string): boolean {
  const normalized = normalizeQueryKey(key)
  if (!normalized || NON_CREDENTIAL_PAGINATION_QUERY_KEYS.has(normalized)) return false
  if (SENSITIVE_QUERY_KEYS.has(normalized)) return true
  return SENSITIVE_QUERY_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

function parseIPv4(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => Number(part))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null
  }
  return octets
}

function isPrivateIPv4(address: string): boolean {
  const octets = parseIPv4(address)
  if (!octets) return true
  const [a, b] = octets
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function isPrivateIPv6(address: string): boolean {
  const normalized = address.toLowerCase()
  if (normalized.startsWith('::ffff:')) {
    return isPrivateIPv4(normalized.slice('::ffff:'.length))
  }
  const firstHextet = Number.parseInt(normalized.split(':')[0] ?? '', 16)
  if (
    normalized === '::'
    || normalized === '::1'
    || (Number.isFinite(firstHextet) && firstHextet >= 0xfc00 && firstHextet <= 0xfdff)
    || (Number.isFinite(firstHextet) && firstHextet >= 0xfe80 && firstHextet <= 0xfebf)
    || (Number.isFinite(firstHextet) && firstHextet >= 0xff00 && firstHextet <= 0xffff)
  ) {
    return true
  }
  return false
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  if (!normalized) return true
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local')) {
    return true
  }
  if (normalized === 'metadata.google.internal') return true
  if (!normalized.includes('.') && !isIP(normalized)) {
    return true
  }
  return false
}

function isBlockedAddress(address: string): boolean {
  const kind = isIP(address)
  if (kind === 4) return isPrivateIPv4(address)
  if (kind === 6) return isPrivateIPv6(address)
  return true
}

function parseAllowedHttpUrl(rawUrl: string): URL | RuntimeWebFetchResult {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return blocked('web_fetch_invalid_url', 'Only valid http/https URLs can be fetched.', rawUrl)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return blocked('web_fetch_scheme_blocked', 'Only http and https URLs can be fetched.', rawUrl)
  }
  if (url.username || url.password) {
    return blocked('web_fetch_credentials_url_blocked', 'Credential-bearing URLs are blocked.', rawUrl)
  }
  for (const key of url.searchParams.keys()) {
    if (isSensitiveQueryKey(key)) {
      return blocked(
        'web_fetch_sensitive_url_blocked',
        'Remove credential-like query parameters such as token, api_key, password, session, or cookie, then retry with a public URL.',
        rawUrl,
      )
    }
  }
  if (isBlockedHostname(url.hostname)) {
    return blocked('web_fetch_host_blocked', 'Local, private, single-label, and metadata hosts are blocked.', rawUrl)
  }
  if (isIP(url.hostname) && isBlockedAddress(url.hostname)) {
    return blocked('web_fetch_private_address_blocked', 'Private, loopback, link-local, multicast, and metadata addresses are blocked.', rawUrl)
  }
  return url
}

async function defaultResolver(hostname: string) {
  return dnsLookup(hostname, { all: true, verbatim: true })
}

async function validateResolvedAddresses(
  url: URL,
  resolver: NonNullable<RuntimeWebFetchInput['resolver']>,
): Promise<RuntimeWebFetchResult | null> {
  if (isIP(url.hostname)) return null
  let records: Array<{ address: string }>
  try {
    records = await resolver(url.hostname)
  } catch {
    return failed('web_fetch_dns_lookup_failed', 'The public host could not be resolved.', url.toString())
  }
  if (!records.length) {
    return failed('web_fetch_dns_lookup_failed', 'The public host could not be resolved.', url.toString())
  }
  const blockedRecord = records.find((record) => isBlockedAddress(record.address))
  if (blockedRecord) {
    return blocked('web_fetch_private_address_blocked', 'DNS resolved to a private, loopback, link-local, multicast, or metadata address.', url.toString())
  }
  return null
}

function isAllowedContentType(contentType: string): boolean {
  const normalized = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!normalized) return true
  if (normalized.includes('/') && (normalized.endsWith('+json') || normalized.endsWith('+xml'))) {
    return true
  }
  return ALLOWED_CONTENT_TYPES.some((allowed) => (
    allowed.endsWith('/') ? normalized.startsWith(allowed) : normalized === allowed
  ))
}

function decodeResponseText(bodyBytes: Uint8Array, contentType: string | null): string {
  let mimeType: MIMEType | undefined
  try { mimeType = new MIMEType(contentType || 'text/plain') } catch { /* Keep the UTF-8 attempt for malformed MIME types. */ }
  const encoding = sniffHtmlEncoding(bodyBytes, {
    xml: mimeType?.essence !== 'text/html',
    transportLayerEncodingLabel: mimeType?.params.get('charset') ?? undefined,
    defaultEncoding: 'UTF-8',
  })
  try {
    return new TextDecoder(encoding).decode(bodyBytes)
  } catch {
    // Keep the existing attempt if the runtime cannot decode a recognized label.
    return new TextDecoder('utf-8').decode(bodyBytes)
  }
}

async function readResponseText(
  response: Response,
  signal?: AbortSignal,
  maxBytes = DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES,
): Promise<{
  bodyBytes: Uint8Array
  text: string
  bytes: number
  truncated: boolean
}> {
  const body = response.body
  if (!body) {
    return { bodyBytes: new Uint8Array(), text: '', bytes: 0, truncated: false }
  }
  const reader = body.getReader()
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let bytes = 0
  let truncated = false
  try {
    signal?.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      if (!value) continue
      if (bytes + value.byteLength > maxBytes) {
        const remaining = maxBytes - bytes
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          bytes += remaining
        }
        truncated = true
        await reader.cancel().catch(() => undefined)
        break
      }
      bytes += value.byteLength
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined)
    throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    bodyBytes: merged,
    text: decodeResponseText(merged, response.headers.get('content-type')),
    bytes,
    truncated,
  }
}

function headerValue(value: string | string[] | number | undefined): string | null {
  if (value === undefined) return null
  if (Array.isArray(value)) return value[0] ?? null
  return String(value)
}

function familyForAddress(address: string, fallback?: number): 4 | 6 {
  const detected = isIP(address)
  if (detected === 4 || detected === 6) return detected
  return fallback === 6 ? 6 : 4
}

function chooseResolvedAddress(
  records: Array<{ address: string; family?: number }>,
  family?: number,
): { address: string; family: 4 | 6 } | null {
  const record = records.find((entry) => !family || entry.family === family || familyForAddress(entry.address, entry.family) === family)
    ?? records[0]
  if (!record) return null
  return { address: record.address, family: familyForAddress(record.address, record.family) }
}

function normalizeLookupFamily(value: unknown): number | undefined {
  if (value === 4 || value === 6) return value
  if (value === 'IPv4') return 4
  if (value === 'IPv6') return 6
  return undefined
}

function responseHeaders(headers: http.IncomingHttpHeaders): BoundedHttpResponse['headers'] {
  return {
    get(name: string) {
      return headerValue(headers[name.toLowerCase()])
    },
  }
}

async function readInjectedFetchResponse(
  response: Response,
  signal?: AbortSignal,
  maxResponseBytes = DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES,
): Promise<BoundedHttpResponse> {
  const includeBody = shouldReadResponseBody(response.status, response.headers.get('content-type'))
  if (!includeBody) void response.body?.cancel().catch(() => undefined)
  const body = includeBody ? await readResponseText(response, signal, maxResponseBytes) : emptyResponseBody()
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    bodyBytes: body.bodyBytes,
    text: body.text,
    bytes: body.bytes,
    truncated: body.truncated,
  }
}

function shouldReadResponseBody(status: number, contentType: string | null): boolean {
  return !(status >= 300 && status < 400) && isAllowedContentType(contentType ?? '')
}

function emptyResponseBody() {
  return { bodyBytes: Buffer.alloc(0), text: '', bytes: 0, truncated: false }
}

function responseDecoders(response: http.IncomingMessage, inputUrl: string, purpose?: string): Transform[] {
  const codings = (headerValue(response.headers['content-encoding']) ?? 'identity')
    .split(',').map(coding => coding.trim().toLowerCase())
  const decoders: Transform[] = []
  for (const coding of codings.reverse()) {
    if (coding === 'identity') continue
    if (coding === 'gzip' || coding === 'x-gzip') decoders.push(createGunzip())
    else if (coding === 'br') decoders.push(createBrotliDecompress())
    else if (coding === 'deflate') decoders.push(createInflate())
    else {
      for (const decoder of decoders) decoder.destroy()
      response.destroy()
      throw new WebFetchResultError(failed('web_fetch_content_encoding_unsupported', 'The response uses an unsupported content encoding.', inputUrl, purpose))
    }
  }
  return decoders
}

async function readDirectResponseBody(response: http.IncomingMessage, {
  signal, inputUrl, purpose, maxResponseBytes,
}: Pick<RuntimeWebFetchTransportRequest, 'signal' | 'inputUrl' | 'purpose' | 'maxResponseBytes'>) {
  const maxBytes = maxResponseBytes ?? DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES
  const decoders = responseDecoders(response, inputUrl, purpose)
  const chunks: Buffer[] = []
  let bytes = 0
  let truncated = false
  const onAbort = () => { response.destroy() }
  signal?.addEventListener('abort', onAbort, { once: true })
  const capture = new Writable({ write(chunk: Buffer, _encoding, callback) {
    if (bytes + chunk.byteLength > maxBytes) {
      const remaining = maxBytes - bytes
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining))
        bytes += remaining
      }
      truncated = true
      callback(new ResponseCaptureLimitError())
      return
    }
    chunks.push(chunk)
    bytes += chunk.byteLength
    callback()
  } })
  try {
    await pipeline([response, ...decoders, capture], { signal })
  } catch (error) {
    if (!(error instanceof ResponseCaptureLimitError) && !(truncated && !signal?.aborted)) {
      if (readErrorField(error, 'code').startsWith('Z_')) {
        throw new WebFetchResultError(failed('web_fetch_content_decoding_failed', 'The response content encoding could not be decoded.', inputUrl, purpose))
      }
      throw error
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  const bodyBytes = Buffer.concat(chunks, bytes)
  return {
    bodyBytes,
    text: decodeResponseText(bodyBytes, headerValue(response.headers['content-type'])),
    bytes,
    truncated,
  }
}

function requestPublicUrl<T>(
  { currentUrl: url, inputUrl, timeoutMs, resolver, purpose, signal, githubAuthorization }: RuntimeWebFetchTransportRequest,
  read: (response: http.IncomingMessage, request: http.ClientRequest) => T | Promise<T>,
  assetAccept?: string,
): Promise<T> {
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    let settled = false
    let req: http.ClientRequest
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    req = client.request({
      signal,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      // An auxiliary asset must validate DNS at connection time even after a same-origin redirect.
      ...(assetAccept ? { agent: false } : {}),
      headers: {
        accept: assetAccept ?? 'text/html, text/plain, text/markdown, application/json, application/xml;q=0.9, */*;q=0.1',
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': 'HongBaoShu-WebObservation/0.1',
        ...(githubAuthorization && url.origin === 'https://api.github.com' ? { authorization: githubAuthorization } : {}),
      },
      lookup: (hostname, options, callback) => {
        resolver(String(hostname))
          .then((records) => {
            if (!records.length) {
              callback(new Error('DNS lookup failed'), '', 4)
              return
            }
            const blockedRecord = records.find((record) => isBlockedAddress(record.address))
            if (blockedRecord) {
              callback(new WebFetchResultError(blocked(
                'web_fetch_private_address_blocked',
                'DNS resolved to a private, loopback, link-local, multicast, or metadata address.',
                inputUrl,
                purpose,
              )), '', 4)
              return
            }
            const family = normalizeLookupFamily(typeof options === 'object' ? options.family : undefined)
            const candidates = records
              .map((record) => ({
                address: record.address,
                family: familyForAddress(record.address, record.family),
              }))
              .filter((record) => !family || record.family === family)
            if (typeof options === 'object' && options.all === true) {
              if (!candidates.length) {
                callback(new Error('DNS lookup failed'), '', 4)
                return
              }
              ;(callback as (error: Error | null, addresses: typeof candidates) => void)(null, candidates)
              return
            }
            const chosen = chooseResolvedAddress(records, family)
            if (!chosen) {
              callback(new Error('DNS lookup failed'), '', 4)
              return
            }
            callback(null, chosen.address, chosen.family)
          })
          .catch(() => callback(new Error('DNS lookup failed'), '', 4))
      },
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    }, (response) => {
      const fail = (error: unknown) => {
        finish(() => reject(error))
        response.destroy()
        req.destroy()
      }
      try {
        Promise.resolve(read(response, req)).then(value => finish(() => resolve(value)), fail)
      } catch (error) {
        fail(error)
      }
    })

    req.on('timeout', () => {
      finish(() => reject(new WebFetchTimeoutError()))
      req.destroy()
    })
    req.on('error', (error) => {
      finish(() => reject(error))
    })
    req.end()
  })
}

interface PublicWebAssetRequest {
  url: string
  requiredHostname?: string
  signal: AbortSignal
  accept: string
  acceptsContentType(contentType: string | null): boolean
  resolver?: RuntimeWebFetchInput['resolver']
  fetchImpl?: typeof fetch
}

interface PublicWebAssetResponse {
  status: number
  ok: boolean
  headers: Pick<Headers, 'get'>
  body: ReadableStream<Uint8Array> | null
}

function readPublicAssetStream(response: http.IncomingMessage, input: PublicWebAssetRequest): PublicWebAssetResponse {
  const status = response.statusCode ?? 0
  const ok = status >= 200 && status < 300
  const headers = new Headers()
  for (const name of ['location', 'content-type', 'content-length']) {
    const value = headerValue(response.headers[name])
    if (value !== null) headers.set(name, value)
  }
  if (!ok || !input.acceptsContentType(headers.get('content-type'))) {
    response.destroy()
    return { status, ok, headers, body: null }
  }

  const decoders = responseDecoders(response, input.url)
  const source = addAbortSignal(input.signal, response)
  const decoded = decoders.at(-1) ?? source
  // A slow or stopped consumer must not enqueue a Node high-water mark's worth of *chunks*.
  const body = Readable.toWeb(decoded, { strategy: { highWaterMark: 0 } }) as ReadableStream<Uint8Array>
  if (decoders.length) {
    // Content-Length describes the encoded wire body. Consumers inspect decoded bytes.
    headers.delete('content-length')
    // pipeline propagates errors and cancellation to all stages, including the returned readable.
    void pipeline([source, ...decoders], { signal: input.signal }).catch(() => undefined)
  }
  return { status, ok, headers, body }
}

/** Returns the anonymous, decoded body of a single URL-checked and connection-pinned hop. */
export async function fetchPublicWebAsset(input: PublicWebAssetRequest): Promise<PublicWebAssetResponse | undefined> {
  input.signal.throwIfAborted()
  const target = parseAllowedHttpUrl(input.url)
  if (!(target instanceof URL)) return undefined
  if (input.requiredHostname !== undefined && normalizeHostname(target.hostname) !== normalizeHostname(input.requiredHostname)) return undefined
  const resolver = input.resolver ?? defaultResolver
  if (!input.fetchImpl) {
    return requestPublicUrl({
      currentUrl: target, inputUrl: input.url, resolver, signal: input.signal,
    }, response => readPublicAssetStream(response, input), input.accept)
  }

  if (await validateResolvedAddresses(target, resolver)) return undefined
  input.signal.throwIfAborted()
  const response = await input.fetchImpl(target.href, {
    method: 'GET', headers: { accept: input.accept }, redirect: 'manual', signal: input.signal,
  })
  const { ok, status } = response
  const headers = new Headers(response.headers)
  if (!ok || !input.acceptsContentType(headers.get('content-type')) || input.signal.aborted) {
    void response.body?.cancel(input.signal.reason).catch(() => undefined)
    return { status, ok, headers, body: null }
  }
  if (headers.has('content-encoding') && headers.get('content-encoding') !== 'identity') headers.delete('content-length')
  headers.delete('content-encoding')
  return { status, ok, headers, body: response.body }
}

export const strictDirectWebFetchTransport: RuntimeWebFetchTransport = {
  id: 'strict-direct',
  fetch(input) {
    return requestPublicUrl(input, async (response, request) => {
      const status = response.statusCode ?? 0
      const headers = responseHeaders(response.headers)
      const ok = status >= 200 && status < 300
      if (!shouldReadResponseBody(status, headers.get('content-type'))) {
        response.destroy()
        return { status, ok, headers, ...emptyResponseBody() }
      }
      const body = await readDirectResponseBody(response, input)
      if (body.truncated) request.destroy()
      return { status, ok, headers, ...body }
    })
  },
}

function createInjectedFetchTransport(fetchImpl: typeof fetch): RuntimeWebFetchTransport {
  return {
    id: 'injected-fetch',
    async fetch(request) {
      const boundedTimeoutMs = request.timeoutMs === undefined
        ? undefined
        : Math.min(Math.max(1, Math.trunc(request.timeoutMs)), MAX_HOST_TIMER_DELAY_MS)
      const controller = boundedTimeoutMs === undefined ? undefined : new AbortController()
      const timeout = controller ? setTimeout(() => controller.abort(), boundedTimeoutMs) : undefined
      const signal = controller && request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller?.signal ?? request.signal
      try {
        const injectedResponse = await fetchImpl(request.currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: {
            accept: 'text/html, text/plain, text/markdown, application/json, application/xml;q=0.9, */*;q=0.1',
            'user-agent': 'HongBaoShu-WebObservation/0.1',
            ...(request.githubAuthorization && request.currentUrl.origin === 'https://api.github.com' ? { authorization: request.githubAuthorization } : {}),
          },
        })
        return await readInjectedFetchResponse(injectedResponse, signal, request.maxResponseBytes)
      } finally {
        clearTimeout(timeout)
      }
    },
  }
}

function contentToExcerpt(input: {
  body: string
  contentType: string
  maxChars: number
  url: string
}) {
  const content = extractRuntimeWebFetchContent(input)
  let units = 0
  let count = 0
  for (const character of content.text) {
    if (count === input.maxChars) break
    units += character.length
    count += 1
  }
  return {
    ...content,
    excerpt: content.text.slice(0, units),
    truncated: units < content.text.length,
  }
}

function httpResponseFacts(response: BoundedHttpResponse, observedAt: string) {
  const numberHeader = (name: string): number | undefined => {
    const raw = response.headers.get(name)?.trim()
    if (!raw || !/^\d+$/.test(raw)) return undefined
    const value = Number(raw)
    return Number.isSafeInteger(value) ? value : undefined
  }
  const limit = numberHeader('x-ratelimit-limit')
  const remaining = numberHeader('x-ratelimit-remaining')
  const reset = numberHeader('x-ratelimit-reset')
  const resetAt = reset !== undefined && reset <= 8_640_000_000_000 ? new Date(reset * 1000).toISOString() : undefined
  const rawRetry = response.headers.get('retry-after')?.trim()
  const retryAfterSeconds = numberHeader('retry-after') ?? (rawRetry && Number.isFinite(Date.parse(rawRetry))
    ? Math.max(0, Math.ceil((Date.parse(rawRetry) - Date.parse(observedAt)) / 1000)) : undefined)
  const rateLimited = response.status === 429 || (response.status === 403
    && (remaining === 0 || /(?:API rate limit (?:exceeded|reached)|(?:exceeded|reached) (?:a |the )?secondary rate limit|secondary rate limit (?:exceeded|reached))/i.test(response.text)))
  return {
    rateLimited,
    ...(limit !== undefined || remaining !== undefined || resetAt ? { rateLimit: {
      ...(limit !== undefined ? { limit } : {}), ...(remaining !== undefined ? { remaining } : {}), ...(resetAt ? { resetAt } : {}),
    } } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  }
}

export async function runWebFetchObservation(input: RuntimeWebFetchInput): Promise<RuntimeWebFetchResult> {
  if (input.cursor != null) {
    const rawUrl = readOptionalString(input.url)
    if (!rawUrl) return blocked('web_fetch_url_required', 'web_fetch requires a non-empty url.')
    const parsed = parseAllowedHttpUrl(rawUrl)
    if (!(parsed instanceof URL)) return parsed
    return readRuntimeWebFetchSnapshot({
      sessionId: input.sessionId, cursor: input.cursor, url: safeResultUrl(parsed.toString()) ?? parsed.toString(),
      maxChars: readPositiveInt(input.maxChars, DEFAULT_MAX_CHARS, Number.MAX_SAFE_INTEGER),
    })
  }
  const retainSnapshot = input.sessionId ? prepareRuntimeWebFetchSnapshot(input.sessionId) : undefined
  const core = await runWebFetchObservationCore(input)
  const favicon = await resolveObservedFavicon(core, input)
  const result = favicon ? { ...core.result, favicon } : core.result
  if (retainSnapshot && core.completedCapture && result.url && !input.signal?.aborted) {
    return retainSnapshot({
      result, content: core.completedCapture.extractedText,
      source: core.completedCapture.response.text, sourceTruncated: core.completedCapture.response.truncated,
      maxChars: readPositiveInt(input.maxChars, DEFAULT_MAX_CHARS, Number.MAX_SAFE_INTEGER),
    })
  }
  return result
}

/**
 * 读网页顺带取图标，便宜在两处：HTML 已经在手，找图标地址是零网络；目标主机是刚刚才
 * 请求过的那台，不会有新站点因此知道用户存在。
 *
 * 所以这里只认与页面同主机的图标地址——一个 link 标签指到第三方就直接放弃，不去敲它。
 * 搜索结果那一段不走这条路：那些域名我们从没碰过，也没有 HTML 在手，代价完全不同。
 */
async function resolveObservedFavicon(
  core: RuntimeWebFetchObservationCoreResult,
  input: RuntimeWebFetchInput,
): Promise<string | undefined> {
  const capture = core.completedCapture
  if (!input.faviconResolver || !capture || !core.result.ok) {
    return undefined
  }
  let page: URL
  try {
    page = new URL(capture.finalUrl)
  } catch {
    return undefined
  }
  if (page.protocol !== 'https:') {
    return undefined
  }
  const isHtml = (core.result.contentType ?? '').toLowerCase().includes('html')
  const declared = isHtml ? extractHtmlIconHref(capture.response.text) : undefined
  const iconUrl = sameHostIconUrl(declared, page) ?? new URL('/favicon.ico', page).toString()
  try {
    return await input.faviconResolver({
      key: page.hostname,
      url: iconUrl,
      requiredHostname: normalizeHostname(page.hostname),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  } catch {
    return undefined
  }
}

const ICON_LINK_TAG_RE = /<link\b[^>]*>/gi
const ICON_LINK_REL_RE = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ICON_LINK_HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ICON_LINK_SIZES_RE = /\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
/** 图标声明总在 head 里，别为了它扫一遍全文。 */
const ICON_LINK_SCAN_CHARS = 65_536

/** 从已经在手的 HTML 里找图标声明，只处理已获取的文本，零网络。 */
function extractHtmlIconHref(html: string): string | undefined {
  let best: { href: string; score: number } | undefined
  for (const tag of html.slice(0, ICON_LINK_SCAN_CHARS).match(ICON_LINK_TAG_RE) ?? []) {
    const rel = (ICON_LINK_REL_RE.exec(tag)?.slice(1).find(Boolean) ?? '').toLowerCase()
    // 连字符拆开，让 apple-touch-icon 和 shortcut icon 都算数
    if (!/\bicon\b/.test(rel.replace(/-/g, ' '))) {
      continue
    }
    const href = ICON_LINK_HREF_RE.exec(tag)?.slice(1).find(Boolean)
    if (!href) {
      continue
    }
    const pixels = Number.parseInt(ICON_LINK_SIZES_RE.exec(tag)?.slice(1).find(Boolean) ?? '', 10)
    // 越接近目标边长越好；没写 sizes 的给个中间分，免得输给 180px 的 apple-touch-icon
    const score = Number.isFinite(pixels) && pixels > 0
      ? -Math.abs(pixels - RUNTIME_FAVICON_PIXELS)
      : -24
    if (!best || score > best.score) {
      best = { href: href.replace(/&amp;/gi, '&').trim(), score }
    }
  }
  return best?.href
}

function sameHostIconUrl(href: string | undefined, page: URL): string | undefined {
  if (!href) {
    return undefined
  }
  let url: URL
  try {
    url = new URL(href, page)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || normalizeHostname(url.hostname) !== normalizeHostname(page.hostname)) {
    return undefined
  }
  url.hash = ''
  return url.toString()
}

export const runtimeWebFetchManagedAssetPort = Object.freeze({
  createSourceId: createRuntimeWebFetchSourceId,
  isAllowedContentType,
  isBoundedHttpResponse,
  parseAllowedHttpUrl,
  readOptionalString,
  runObservationCore: runWebFetchObservationCore,
})

async function runWebFetchObservationCore(
  input: RuntimeWebFetchInput,
  options: RuntimeWebFetchObservationCoreOptions = {},
): Promise<RuntimeWebFetchObservationCoreResult> {
  const rawUrl = readOptionalString(input.url)
  const purpose = readOptionalString(input.purpose, 240)
  const maxChars = readPositiveInt(input.maxChars, DEFAULT_MAX_CHARS, Number.MAX_SAFE_INTEGER)
  const maxResponseBytes = readPositiveInt(
    input.maxResponseBytes,
    DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES,
    DEFAULT_MAX_WEB_FETCH_RESPONSE_BYTES,
  )
  const timeoutMs = input.timeoutMs === null ? undefined : input.timeoutMs
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_HOST_TIMER_DELAY_MS)) {
    return webFetchCoreResult(blocked('web_fetch_timeout_invalid', 'timeoutMs must be a positive integer within the Host timer range.', rawUrl, purpose))
  }
  if (!rawUrl) {
    return webFetchCoreResult(blocked('web_fetch_url_required', 'web_fetch requires a non-empty url.', undefined, purpose))
  }

  const parsed = parseAllowedHttpUrl(rawUrl)
  if (!(parsed instanceof URL)) {
    return webFetchCoreResult(purpose ? { ...parsed, purpose } : parsed)
  }

  const resolver = input.resolver ?? defaultResolver
  const transport = input.transport ?? (input.fetchImpl ? createInjectedFetchTransport(input.fetchImpl) : strictDirectWebFetchTransport)
  const proxyResolver = input.proxyResolver
  const cancelled = () => webFetchCoreResult(failed('web_fetch_cancelled', 'The web fetch was cancelled.', rawUrl, purpose))
  let currentUrl = parsed
  const originalHost = normalizeHostname(parsed.hostname)
  const visited = new Set<string>()
  for (;;) {
    if (input.signal?.aborted) return cancelled()
    currentUrl.hash = ''
    const requestUrl = currentUrl.toString()
    if (visited.has(requestUrl)) {
      return webFetchCoreResult(blocked('web_fetch_redirect_loop', 'The redirects lead back to a URL already visited.', rawUrl, purpose))
    }
    visited.add(requestUrl)
    const resolvedBlock = await validateResolvedAddresses(currentUrl, resolver)
    if (resolvedBlock) {
      return webFetchCoreResult(purpose ? { ...resolvedBlock, purpose } : resolvedBlock)
    }

    let response: BoundedHttpResponse
    let authentication: RuntimeWebFetchResult['authentication']
    let usedGithubAuthorization = false
    try {
      const githubAuthorization = currentUrl.origin === 'https://api.github.com'
        && normalizeHostname(currentUrl.hostname) === originalHost
        ? await input.githubAuthorizationResolver?.({ url: currentUrl, signal: input.signal, timeoutMs }) : undefined
      input.signal?.throwIfAborted()
      usedGithubAuthorization = Boolean(githubAuthorization)
      if (currentUrl.origin === 'https://api.github.com') authentication = githubAuthorization ? 'github_cli' : 'anonymous'
      response = await transport.fetch({
        ...(input.signal ? { signal: input.signal } : {}),
        currentUrl,
        inputUrl: rawUrl,
        timeoutMs,
        maxResponseBytes,
        resolver,
        purpose,
        ...(githubAuthorization ? { githubAuthorization } : {}),
      })
    } catch (error) {
      if (input.signal?.aborted) return cancelled()
      if (error instanceof WebFetchResultError) {
        return webFetchCoreResult(error.result)
      }
      const failure = classifyRequestFailure(error)
      if (failure.status === 'timeout') {
        return webFetchCoreResult({
          ok: false,
          status: 'timeout',
          reasonCode: failure.reasonCode,
          message: failure.message,
          ...(safeResultUrl(rawUrl) ? { url: safeResultUrl(rawUrl) } : {}),
          ...(safeResultUrl(currentUrl.toString()) ? { finalUrl: safeResultUrl(currentUrl.toString()) } : {}),
          fetchedAt: now(),
          ...(purpose ? { purpose } : {}),
        })
      }
      const proxyDiscovery = await maybeProjectProxyRequired({
        failureReasonCode: failure.reasonCode,
        inputUrl: rawUrl,
        currentUrl,
        purpose,
        proxyResolver,
      })
      if (proxyDiscovery.result) return webFetchCoreResult(proxyDiscovery.result)
      return webFetchCoreResult(failed(
        failure.reasonCode,
        failure.message,
        rawUrl,
        purpose,
        safeProxyDiscoveryDiagnostics(proxyDiscovery.proxyDiscoveryStatus),
      ))
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        return webFetchCoreResult(failed('web_fetch_redirect_missing_location', 'The redirect response did not include a Location header.', rawUrl, purpose))
      }
      let redirected: URL
      try {
        redirected = new URL(location, currentUrl)
      } catch {
        return webFetchCoreResult(failed('web_fetch_redirect_location_invalid', 'The redirect response included an invalid Location URL.', rawUrl, purpose))
      }
      const nextUrlCandidate = parseAllowedHttpUrl(redirected.toString())
      if (!(nextUrlCandidate instanceof URL)) {
        return webFetchCoreResult(purpose ? { ...nextUrlCandidate, purpose } : nextUrlCandidate)
      }
      if (normalizeHostname(nextUrlCandidate.hostname) !== originalHost && usedGithubAuthorization) {
        return webFetchCoreResult(blockedCrossHostRedirect(rawUrl, nextUrlCandidate, purpose))
      }
      currentUrl = nextUrlCandidate
      continue
    }

    const contentType = response.headers.get('content-type')?.trim() ?? ''
    if (!isAllowedContentType(contentType)) {
      return webFetchCoreResult(blocked('web_fetch_content_type_blocked', 'Only text, HTML, Markdown, XML, and JSON responses are allowed.', rawUrl, purpose))
    }

    const extracted = contentToExcerpt({
      body: response.text,
      contentType,
      maxChars,
      url: currentUrl.toString(),
    })
    const truncated = response.truncated || extracted.truncated
    const finalUrl = currentUrl.toString()
    const displayUrl = safeResultUrl(rawUrl)
    const displayFinalUrl = safeResultUrl(finalUrl)
    const sourceId = createRuntimeWebFetchSourceId(finalUrl)
    const observedAt = now()
    const fetchedAt = response.ok ? (readOptionalString(options.fetchedAt, 80) ?? observedAt) : observedAt
    const { rateLimited, ...httpFacts } = httpResponseFacts(response, observedAt)
    const emptyHtml = response.ok && extracted.format === 'markdown' && !extracted.text.trim()
    const browserReason = emptyHtml ? 'empty_html' : extracted.clientRedirectUrl ? 'client_redirect'
      : extracted.dynamicContent ? 'dynamic_content' : extracted.layoutDependent ? 'layout_dependent'
      : extracted.unlabeledGraphics ? 'unlabeled_graphics' : undefined
    const clientRedirectUrl = extracted.clientRedirectUrl ? safeResultUrl(extracted.clientRedirectUrl) : undefined
    const result: RuntimeWebFetchResult = {
      ok: response.ok && !emptyHtml,
      status: response.ok && !emptyHtml ? 'completed' : 'failed',
      ...(!response.ok ? {
        reasonCode: rateLimited ? 'web_fetch_rate_limited' : 'web_fetch_http_error',
        message: rateLimited ? `HTTP ${response.status}: API rate limit reached. Wait for the reported reset or use another admitted read source; do not repeat unchanged requests.` : `HTTP ${response.status}`,
        retryable: rateLimited || response.status === 408 || response.status >= 500,
      } : emptyHtml ? {
        reasonCode: 'web_fetch_no_readable_content', retryable: false,
        message: 'HTTP retrieval succeeded, but this HTML contains no readable body. Use the admitted browser tool to render or follow client navigation; inspect sourceFetch when needed. Empty extraction does not establish that the page has no content.',
      } : {}),
      ...(authentication ? { authentication } : {}),
      ...httpFacts,
      ...(browserReason && displayUrl ? { browserRecovery: {
        reason: browserReason, url: displayUrl, ...(clientRedirectUrl ? { clientRedirectUrl } : {}),
        ...(extracted.recoverySignals ? { signals: extracted.recoverySignals } : {}),
      } } : {}),
      sourceId,
      ...(displayUrl ? { url: displayUrl } : {}),
      ...(displayFinalUrl ? { finalUrl: displayFinalUrl } : {}),
      ...(extracted.title ? { title: extracted.title } : {}),
      statusCode: response.status,
      ...(contentType ? { contentType } : {}),
      bytes: response.bytes,
      fetchedAt,
      ...(displayFinalUrl ? { observation: createWebObservation({ source: 'http_response', representation: extracted.format === 'markdown' ? 'extracted_html' : 'response_body',
        url: displayFinalUrl, capturedAt: fetchedAt }) } : {}),
      excerpt: extracted.excerpt,
      format: extracted.format,
      truncated,
      ...(purpose ? { purpose } : {}),
      policy: {
        status: 'allowed',
        safeSummary: 'Public http/https URL fetched with Web Observation policy.',
      },
    }
    return webFetchCoreResult(result, response.ok ? { response, finalUrl, sourceId, fetchedAt, extractedText: extracted.text } : undefined)
  }

}
