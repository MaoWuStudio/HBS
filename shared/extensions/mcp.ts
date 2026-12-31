// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '../assets/assetContracts'
import { isValidHostTimerDelayMs as isValidMcpOperationTimeoutMs } from '../runtime/hostTimerDelay'

export { isValidMcpOperationTimeoutMs }
export { MIN_HOST_TIMER_DELAY_MS as MIN_MCP_OPERATION_TIMEOUT_MS } from '../runtime/hostTimerDelay'

/** SDK 2.3.1 DEFAULT_REQUEST_TIMEOUT_MSEC; shared code stays process-neutral. */
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 60_000
export const DEFAULT_MCP_TOOL_TIMEOUT_MS = 60_000

/** Preferred modern wire revision; clients also negotiate the SDK's supported legacy revisions. */
export const MCP_PROTOCOL_VERSION = '2026-07-28' as const
export type McpProtocolPolicy = 'auto' | typeof MCP_PROTOCOL_VERSION

export interface McpDiagnostic {
  kind: 'unsupported-version' | 'needs-auth' | 'forbidden' | 'protocol' | 'tool' | 'host' | 'transport' | 'timeout' | 'cancelled' | 'unsupported-interaction'
  message: string
  completion: 'not-started' | 'rejected' | 'completed' | 'unknown'
  protocolCode?: number
  httpStatus?: number
  requestId?: string | number
}

export const MCP_UNKNOWN_COMPLETION_MESSAGE = 'MCP call completion is unknown; the operation may already have taken effect. Please inspect the current state before repeating an action.'
export const MCP_REISSUED_CALL_MESSAGE = 'The Host retried this call after a response stream interruption. It may have run more than once. Check the current state before repeating an action.'
export type McpDiagnosticState = Pick<McpDiagnostic, 'kind' | 'completion'>

export function isTrustedMcpSource(asset: Readonly<Pick<McpServerAsset, 'source'>>): boolean {
  return asset.source === 'local' || asset.source === 'official'
}

/** Safe display/model state only; server messages and metadata are not projected. */
export function readMcpDiagnosticState(value: unknown): McpDiagnosticState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.kind !== 'string' || typeof record.completion !== 'string'
    || !['unsupported-version', 'needs-auth', 'forbidden', 'protocol', 'tool', 'host', 'transport', 'timeout', 'cancelled', 'unsupported-interaction'].includes(record.kind)
    || !['not-started', 'rejected', 'completed', 'unknown'].includes(record.completion)) return undefined
  return { kind: record.kind as McpDiagnostic['kind'], completion: record.completion as McpDiagnostic['completion'] }
}

function resolveMcpOperationTimeoutMs(
  value: number | undefined,
  fallback: number,
  errorCode: string,
) {
  if (value === undefined) return fallback
  if (!isValidMcpOperationTimeoutMs(value)) throw new Error(errorCode)
  return value
}

export function resolveMcpStartupTimeoutMs(
  asset: Pick<McpServerAsset, 'startupTimeoutMs'>,
  override?: number,
) {
  return resolveMcpOperationTimeoutMs(
    override ?? asset.startupTimeoutMs,
    DEFAULT_MCP_STARTUP_TIMEOUT_MS,
    'mcp_startup_timeout_invalid',
  )
}

export function resolveMcpToolTimeoutMs(
  asset: Pick<McpServerAsset, 'toolTimeoutMs'>,
  override?: number,
) {
  return resolveMcpOperationTimeoutMs(
    override ?? asset.toolTimeoutMs,
    DEFAULT_MCP_TOOL_TIMEOUT_MS,
    'mcp_tool_timeout_invalid',
  )
}

export interface McpDiscoveredItem {
  /** Preserve protocol/vendor fields; only the known fields grant behavior. */
  [key: string]: unknown
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  annotations?: {
    [key: string]: unknown
    readOnlyHint?: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint?: boolean
  }
}

export interface McpServerAdvertisedCapabilities {
  tools?: boolean
  resources?: boolean
  prompts?: boolean
}

export interface McpServerInspectionResult {
  serverId: string
  ok: boolean
  status:
    | 'ok'
    | 'unsupported'
    | 'not_configured'
    | 'startup_failed'
    | 'initialize_failed'
    | 'capability_failed'
    | 'timeout'
  startedAt: string
  durationMs: number
  protocolVersion?: string
  /** Exact initialize-result instructions supplied by the MCP server. */
  instructions?: string
  serverInfo?: {
    name?: string
    version?: string
  }
  advertisedCapabilities?: McpServerAdvertisedCapabilities
  tools: McpDiscoveredItem[]
  resources: McpDiscoveredItem[]
  prompts: McpDiscoveredItem[]
  errors: string[]
  diagnostic?: McpDiagnostic
  /** Earliest catalog expiry across fetched pages, in epoch milliseconds. */
  catalogExpiresAt?: number
  stderr?: string
  stdout?: string
}

export type { McpTrustedRuntimeProjection } from '../contracts/mcpAvailability'

export interface McpServerInspectionMetadata {
  checkedAt: string
  ok: boolean
  status: McpServerInspectionResult['status']
  durationMs: number
  protocolVersion?: string
  /** Exact initialize-result instructions supplied by the MCP server. */
  instructions?: string
  serverInfo?: McpServerInspectionResult['serverInfo']
  advertisedCapabilities?: McpServerAdvertisedCapabilities
  discoveredTools: McpDiscoveredItem[]
  discoveredResources: McpDiscoveredItem[]
  discoveredPrompts: McpDiscoveredItem[]
  errors: string[]
  lastError?: string
  stderr?: string
}

export interface McpToolCallResult {
  serverId: string
  toolName: string
  ok: boolean
  status:
    | 'ok'
    | 'unsupported'
    | 'not_configured'
    | 'startup_failed'
    | 'initialize_failed'
    | 'tool_call_failed'
    | 'timeout'
  startedAt: string
  durationMs: number
  result?: unknown
  content?: unknown[]
  isError?: boolean
  errors: string[]
  /** Times a broken modern response was re-issued before this response arrived. */
  reissued?: number
  /** Model-visible cautions about a call that returned a response; errors stay for failures. */
  warnings?: string[]
  diagnostic?: McpDiagnostic
  stderr?: string
  stdout?: string
}

export type McpServerRuntimeStatus =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'failed'
  | 'unhealthy'
  | 'unsupported'
  | 'not_configured'

export type McpServerRuntimeLogStream = 'stdout' | 'stderr' | 'system'

export interface McpServerRuntimeLogEntry {
  id: string
  timestamp: string
  stream: McpServerRuntimeLogStream
  message: string
}

export interface McpServerRuntimeSnapshot {
  serverId: string
  /** Opaque identity of the exact process instance retained by the Host. */
  runtimeInstanceId?: string
  status: McpServerRuntimeStatus
  ok: boolean
  pid?: number
  command?: string
  args?: string[]
  cwd?: string
  startedAt?: string
  stoppedAt?: string
  lastHealthCheckAt?: string
  durationMs?: number
  restartCount: number
  protocolVersion?: string
  /** Exact initialize-result instructions supplied by the MCP server. */
  instructions?: string
  serverInfo?: McpServerInspectionResult['serverInfo']
  advertisedCapabilities?: McpServerAdvertisedCapabilities
  discoveredTools: McpDiscoveredItem[]
  discoveredResources: McpDiscoveredItem[]
  discoveredPrompts: McpDiscoveredItem[]
  logs: McpServerRuntimeLogEntry[]
  error?: string
  exitCode?: number | null
  signal?: string | null
}

export type McpServerRuntimeUpdate = McpServerRuntimeSnapshot | (
  Omit<
    McpServerRuntimeSnapshot,
    'instructions' | 'discoveredTools' | 'discoveredResources' | 'discoveredPrompts'
  >
  & { capabilitiesOmitted: true }
)

export interface McpServerLifecycleResult {
  serverId: string
  ok: boolean
  status: McpServerRuntimeStatus
  snapshot: McpServerRuntimeSnapshot
  error?: string
}
