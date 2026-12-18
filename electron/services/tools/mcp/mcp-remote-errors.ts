// SPDX-License-Identifier: MPL-2.0
import { McpOperationError } from './mcp-diagnostics'
import type { McpDiagnostic } from '@shared/extensions/mcp'

/** Host transport evidence, never inferred from a server's error message. */
export class McpRemoteError extends McpOperationError {
  constructor(diagnostic: McpDiagnostic, readonly recovery: 'transient' | 'response-interrupted' | 'session-expired' | 'none', cause?: unknown) {
    super(diagnostic, cause)
  }
}

export function remoteFailure(error: unknown): McpRemoteError | undefined {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof McpRemoteError) return error
    seen.add(error)
    // SDK negotiation wraps transport failures in SdkError.data.cause.
    const data: unknown = 'data' in error ? error.data : undefined
    error = error.cause ?? (data && typeof data === 'object' && 'cause' in data ? data.cause : undefined)
  }
  return undefined
}

const notSentRequests = new WeakSet<object>()
// Failures while resolving or opening a connection. ECONNRESET is absent: it
// also follows delivery, so only the Host port's TLS evidence can place it.
const CONNECT_PHASE_CODES = ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT']
const CONNECT_PHASE_NET_ERRORS = /net::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_REFUSED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_PROTOCOL_ERROR|CERT_)/iu

/** Records that no request byte left the Host (DNS, destination policy, TCP or TLS setup). */
export function markMcpRequestNotSent<T>(error: T): T {
  if (error && typeof error === 'object') notSentRequests.add(error)
  return error
}

/** True only with evidence that the request never reached the server; anything else may have been delivered. */
export function mcpRequestNotSent(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (notSentRequests.has(error)) return true
    const code: unknown = 'code' in error ? error.code : undefined
    const syscall: unknown = 'syscall' in error ? error.syscall : undefined
    if ((typeof code === 'string' && CONNECT_PHASE_CODES.includes(code)) || syscall === 'connect' || syscall === 'getaddrinfo' || CONNECT_PHASE_NET_ERRORS.test(error.message)) return true
    seen.add(error)
    const data: unknown = 'data' in error ? error.data : undefined
    error = error.cause ?? (data && typeof data === 'object' && 'cause' in data ? data.cause : undefined)
  }
  return false
}

const TRANSIENT_CHROMIUM_NET_ERRORS = /\bnet::(ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_REFUSED|TIMED_OUT|NETWORK_CHANGED|HTTP2_PROTOCOL_ERROR|EMPTY_RESPONSE|SOCKET_NOT_CONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED))\b/iu

export function remoteNetworkFailure(error: unknown, method?: string): Error {
  if (!(error instanceof Error) || error instanceof McpOperationError) return error instanceof Error ? error : new Error(String(error))
  let source: unknown = error
  const seen = new Set<unknown>()
  while (source instanceof Error && !seen.has(source)) {
    seen.add(source)
    const code: unknown = 'code' in source ? source.code : undefined
    if (typeof code === 'string' && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ENETRESET', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) {
      return new McpRemoteError({ kind: 'transport', message: `mcp_remote_network_${code}`,
        completion: method === 'tools/call' && !mcpRequestNotSent(error) ? 'unknown' : 'not-started' }, 'transient', error)
    }
    const netMatch = TRANSIENT_CHROMIUM_NET_ERRORS.exec(source.message)
    if (netMatch) {
      return new McpRemoteError({ kind: 'transport', message: `mcp_remote_network_${netMatch[1]!.toUpperCase()}`,
        completion: method === 'tools/call' && !mcpRequestNotSent(error) ? 'unknown' : 'not-started' }, 'transient', error)
    }
    source = source.cause
  }
  return error
}

/** Host policy for safe discovery reads; MCP does not prescribe this status set. */
export function remoteHttpFailure(status: number, method?: string): McpRemoteError {
  return new McpRemoteError({
    kind: status === 401 ? 'needs-auth' : status === 403 ? 'forbidden' : 'transport',
    message: `mcp_remote_http_${status}`, httpStatus: status,
    completion: status === 401 || status === 403 ? 'rejected' : method === 'tools/call' ? 'unknown' : 'not-started',
  }, [408, 429, 500, 502, 503, 504].includes(status) ? 'transient' : 'none')
}
