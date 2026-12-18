// SPDX-License-Identifier: MPL-2.0
import { ProtocolError, SdkError, SdkErrorCode, UnsupportedProtocolVersionError } from '@modelcontextprotocol/client'
import type { McpDiagnostic } from '@shared/extensions/mcp'

export class McpOperationError extends Error {
  constructor(readonly diagnostic: McpDiagnostic, cause?: unknown) {
    super(diagnostic.message, { cause })
  }
}

/** A discarded oversized line ended at a known frame boundary. */
export class McpStdioFrameDroppedError extends Error {
  constructor() { super('mcp_stdio_protocol_limit_exceeded') }
}

export function redactMcpDiagnosticText(raw: string): string {
  return raw
    .replace(/(Bearer\s+)[^\s,;"]+/giu, '$1[redacted]')
    .replace(/([?&](?:access_token|refresh_token|code|client_secret|id_token|api_key|token)=)[^&\s"]+/giu, '$1[redacted]')
    .replace(/("(?:access_token|refresh_token|client_secret|api_key|authorization|cookie)"\s*:\s*")[^"]*(")/giu, '$1[redacted]$2')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu, '[redacted]')
}

/** Public failures retain correlation and codes, never arbitrary error.data or credentials. */
export function describeMcpFailure(error: unknown, dispatched = false): McpDiagnostic {
  if (error instanceof McpOperationError) return error.diagnostic
  const message = redactMcpDiagnosticText(error instanceof Error ? error.message : String(error))
  const completion = dispatched ? 'unknown' : 'not-started'
  if (
    error instanceof UnsupportedProtocolVersionError
    || (error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed && /did not offer pinned protocol version/iu.test(message))
    || /did not offer pinned protocol version|supports protocol versions|protocol version is not supported|mcp_protocol_|unsupported.*version/iu.test(message)
  ) {
    return { kind: 'unsupported-version', message, completion: 'rejected' }
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult) return { kind: 'protocol', message, completion }
  if (error instanceof ProtocolError) return { kind: error.code === -32022 ? 'unsupported-version' : 'protocol', message,
    protocolCode: error.code, completion: [-32600, -32601, -32602, -32020, -32021, -32022].includes(error.code) ? 'rejected' : completion }
  const httpStatus = /mcp_remote_http_(\d+)/u.exec(message)?.[1]
  if (httpStatus === '401' || httpStatus === '403') return { kind: httpStatus === '401' ? 'needs-auth' : 'forbidden', message, httpStatus: Number(httpStatus), completion: 'rejected' }
  if (httpStatus) return { kind: 'transport', message, httpStatus: Number(httpStatus), completion }
  if (/protocol version is not supported|mcp_protocol_|unsupported.*version|did not offer pinned protocol version/iu.test(message)) return { kind: 'unsupported-version', message, completion: 'not-started' }
  if (/input_required_unsupported/u.test(message)) return { kind: 'unsupported-interaction', message, completion }
  if (/mcp_stdio_invalid_message|mcp_stdio_protocol_limit_exceeded|mcp_client_response_disallowed|mcp_response_id_mismatch/u.test(message)) return { kind: 'protocol', message, completion }
  if (/timed out/iu.test(message)) return { kind: 'timeout', message, completion }
  if (/abort|cancelled/iu.test(message)) return { kind: 'cancelled', message, completion }
  if (/forbidden|rejected|invalid|unsupported|authority_changed|disabled/u.test(message)) return { kind: 'host', message, completion }
  return { kind: 'transport', message, completion }
}
