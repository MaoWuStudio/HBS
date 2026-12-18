// SPDX-License-Identifier: MPL-2.0
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { randomUUID } from 'node:crypto'
import { resolveMcpAssetEnvironment } from '../../assets/mcp-asset-credentials'
import { assessMcpServerAssetEligibility } from '@shared/assets/mcpStdioLaunch'
import {
  resolveMcpStartupTimeoutMs,
  type McpDiscoveredItem,
  type McpServerAdvertisedCapabilities,
  type McpServerLifecycleResult,
  type McpServerRuntimeLogEntry,
  type McpServerRuntimeSnapshot,
  type McpServerRuntimeStatus,
  type McpToolCallResult,
} from '@shared/extensions/mcp'
import {
  callMcpTool,
  normalizeAdvertisedCapabilities,
  normalizeProtocolVersion,
  normalizeServerInfo,
  normalizeServerInstructions,
  requestOptionalList,
  resolveCwd,
  spawnMcpServerProcess,
  terminateMcpProcessAndWait,
  terminateProcess,
} from './mcp-server-inspector'
import type { HostMcpClient } from './mcp-client'
import { connectStdioMcpClient } from './mcp-stdio-transport'
import { resolveMcpProtocolPolicy } from './mcp-protocol-policy'
import { invalidateMcpDiscoveryInspectionCache } from './mcp-discovery-inspection-cache'
import type { McpStdioProcess } from './mcp-process-containment'
import type { HostMcpAssetProvenance } from './mcp-process-definition-authority'
import { callSessionMcpTool, closeAllSessionMcpConnections, closeMcpServerSessionConnections, type McpToolSession } from './mcp-session-connections'
import { resolveHostMcpToolTimeoutMs } from './mcp-tool-timeout-preferences'

type ManagedMcpServer = {
  asset: McpServerAsset
  manifestPath?: string
  runtimeInstanceId: string
  fingerprint: string
  workspacePath?: string | null
  status: McpServerRuntimeStatus
  proc?: McpStdioProcess
  client?: HostMcpClient
  pid?: number
  startedAt?: string
  stoppedAt?: string
  lastHealthCheckAt?: string
  restartCount: number
  protocolVersion?: string
  instructions?: string
  serverInfo?: McpServerRuntimeSnapshot['serverInfo']
  advertisedCapabilities?: McpServerAdvertisedCapabilities
  discoveredTools: McpDiscoveredItem[]
  discoveredResources: McpDiscoveredItem[]
  discoveredPrompts: McpDiscoveredItem[]
  logs: McpServerRuntimeLogEntry[]
  error?: string
  exitCode?: number | null
  signal?: string | null
  startPromise?: Promise<McpServerLifecycleResult>
  startAbortController?: AbortController
  protocolFailure?: string
}

export type McpServerRuntimeSnapshotListener = (snapshot: McpServerRuntimeSnapshot) => void

type CapabilityDiscoverySummary = {
  errors: string[]
  toolErrors: string[]
  requestedTools: boolean
  requestedResources: boolean
  requestedPrompts: boolean
  toolsCount: number
  resourcesCount: number
  promptsCount: number
  failure?: string
}

const runtimes = new Map<string, ManagedMcpServer>()
const runtimeSnapshotListeners = new Set<McpServerRuntimeSnapshotListener>()
const MAX_LOG_ENTRIES = 50
export const MCP_TERMINAL_RUNTIME_MAX_ENTRIES = 256
export const MCP_TERMINAL_RUNTIME_TTL_MS = 60 * 60 * 1000

function isEvictableTerminalRuntime(runtime: ManagedMcpServer) {
  return (
    runtime.status === 'stopped'
    || runtime.status === 'failed'
    || runtime.status === 'unhealthy'
    || runtime.status === 'unsupported'
    || runtime.status === 'not_configured'
  ) && !runtime.proc && !runtime.client && !runtime.startPromise
}

function pruneTerminalRuntimes(nowMs = Date.now()) {
  const terminal: Array<[string, ManagedMcpServer, number]> = []
  for (const [serverId, runtime] of runtimes) {
    if (!isEvictableTerminalRuntime(runtime)) continue
    const stoppedAtMs = runtime.stoppedAt ? Date.parse(runtime.stoppedAt) : 0
    if (Number.isFinite(stoppedAtMs) && stoppedAtMs + MCP_TERMINAL_RUNTIME_TTL_MS <= nowMs) {
      if (runtimes.get(serverId) === runtime) runtimes.delete(serverId)
      continue
    }
    terminal.push([serverId, runtime, Number.isFinite(stoppedAtMs) ? stoppedAtMs : 0])
  }
  terminal.sort((left, right) => left[2] - right[2])
  for (const [serverId, runtime] of terminal.slice(
    0,
    Math.max(0, terminal.length - MCP_TERMINAL_RUNTIME_MAX_ENTRIES),
  )) {
    if (runtimes.get(serverId) === runtime) runtimes.delete(serverId)
  }
}

function now() {
  return new Date().toISOString()
}

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function appendLog(runtime: ManagedMcpServer, stream: McpServerRuntimeLogEntry['stream'], message: string) {
  const trimmed = message.replace(/\r/g, '').trimEnd()
  if (!trimmed) {
    return
  }
  const omissionNote = stream === 'stderr' && trimmed.length > 4000 ? '\n[stderr preview truncated; earlier text omitted]' : ''
  let previewStart = Math.max(0, trimmed.length - (4000 - omissionNote.length))
  if (previewStart > 0 && trimmed.charCodeAt(previewStart) >= 0xDC00 && trimmed.charCodeAt(previewStart) <= 0xDFFF
      && trimmed.charCodeAt(previewStart - 1) >= 0xD800 && trimmed.charCodeAt(previewStart - 1) <= 0xDBFF) previewStart++
  runtime.logs.push({
    id: uid('mcp-log'),
    timestamp: now(),
    stream,
    message: trimmed.slice(previewStart) + omissionNote,
  })
  if (runtime.logs.length > MAX_LOG_ENTRIES) {
    runtime.logs.splice(0, runtime.logs.length - MAX_LOG_ENTRIES)
  }
  emitRuntimeSnapshot(runtime)
}

function appendStderr(runtime: ManagedMcpServer, chunk: string) {
  if (chunk) appendLog(runtime, 'stderr', chunk)
}

function recordProtocolFailure(runtime: ManagedMcpServer, error: Error) {
  runtime.protocolFailure = error.message
  runtime.status = 'failed'
  runtime.error = error.message
  invalidateMcpDiscoveryInspectionCache(runtime.asset.id)
  appendLog(runtime, 'system', error.message)
}

export function createMcpServerRuntimeFingerprint(asset: McpServerAsset, workspacePath?: string | null) {
  // Operation timeout policy can change without replacing the live process.
  return JSON.stringify({
    id: asset.id,
    transport: asset.transport,
    protocolPolicy: resolveMcpProtocolPolicy(asset),
    command: asset.command?.trim() ?? '',
    args: asset.args ?? [],
    launch: asset.launch ?? null,
    cwd: asset.cwd ?? '',
    env: Object.fromEntries(Object.entries(resolveMcpAssetEnvironment(asset)).sort(([left], [right]) => left.localeCompare(right))),
    workspacePath: workspacePath ?? null,
  })
}

function createRuntime(
  asset: McpServerAsset,
  workspacePath: string | null | undefined,
  previous?: ManagedMcpServer,
): ManagedMcpServer {
  return {
    asset,
    runtimeInstanceId: randomUUID(),
    fingerprint: createMcpServerRuntimeFingerprint(asset, workspacePath),
    workspacePath,
    status: 'stopped',
    restartCount: previous?.restartCount ?? 0,
    advertisedCapabilities: previous?.advertisedCapabilities,
    instructions: previous?.instructions,
    discoveredTools: previous?.discoveredTools ?? [],
    discoveredResources: previous?.discoveredResources ?? [],
    discoveredPrompts: previous?.discoveredPrompts ?? [],
    logs: previous?.logs ?? [],
    stoppedAt: previous?.stoppedAt,
  }
}

function createStaticRuntime(
  asset: McpServerAsset,
  status: Extract<McpServerRuntimeStatus, 'unsupported' | 'not_configured'>,
  error: string,
  workspacePath?: string | null,
) {
  invalidateMcpDiscoveryInspectionCache(asset.id)
  const runtime = createRuntime(asset, workspacePath, runtimes.get(asset.id))
  runtime.status = status
  runtime.error = error
  runtime.stoppedAt = now()
  appendLog(runtime, 'system', error)
  runtimes.set(asset.id, runtime)
  pruneTerminalRuntimes()
  return runtime
}

function snapshot(runtime: ManagedMcpServer): McpServerRuntimeSnapshot {
  const startedAtMs = runtime.startedAt ? Date.parse(runtime.startedAt) : NaN
  const durationMs = Number.isFinite(startedAtMs)
    ? Math.max(0, Date.now() - startedAtMs)
    : undefined

  let resolvedCwd: string | undefined
  try {
    resolvedCwd = resolveCwd(runtime.asset, runtime.workspacePath)
  } catch {
    resolvedCwd = runtime.asset.cwd?.trim() || runtime.workspacePath?.trim() || undefined
  }

  return {
    serverId: runtime.asset.id,
    runtimeInstanceId: runtime.runtimeInstanceId,
    status: runtime.status,
    ok: runtime.status === 'running',
    ...(runtime.pid ? { pid: runtime.pid } : {}),
    ...(runtime.asset.command ? { command: runtime.asset.command } : {}),
    ...(runtime.asset.args ? { args: runtime.asset.args } : {}),
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    ...(runtime.startedAt ? { startedAt: runtime.startedAt } : {}),
    ...(runtime.stoppedAt ? { stoppedAt: runtime.stoppedAt } : {}),
    ...(runtime.lastHealthCheckAt ? { lastHealthCheckAt: runtime.lastHealthCheckAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    restartCount: runtime.restartCount,
    ...(runtime.protocolVersion ? { protocolVersion: runtime.protocolVersion } : {}),
    ...(runtime.instructions !== undefined ? { instructions: runtime.instructions } : {}),
    ...(runtime.serverInfo ? { serverInfo: runtime.serverInfo } : {}),
    ...(runtime.advertisedCapabilities ? { advertisedCapabilities: runtime.advertisedCapabilities } : {}),
    discoveredTools: runtime.discoveredTools,
    discoveredResources: runtime.discoveredResources,
    discoveredPrompts: runtime.discoveredPrompts,
    logs: [...runtime.logs],
    ...(runtime.error ? { error: runtime.error } : {}),
    ...(runtime.exitCode !== undefined ? { exitCode: runtime.exitCode } : {}),
    ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
  }
}

function emitRuntimeSnapshot(runtime: ManagedMcpServer) {
  if (runtimeSnapshotListeners.size === 0) {
    return
  }

  const nextSnapshot = snapshot(runtime)
  for (const listener of runtimeSnapshotListeners) {
    try {
      listener(nextSnapshot)
    } catch (error) {
      console.warn('[MCP Lifecycle] runtime snapshot listener failed:', error)
    }
  }
}

export function subscribeMcpServerRuntimeSnapshots(listener: McpServerRuntimeSnapshotListener) {
  runtimeSnapshotListeners.add(listener)
  return () => {
    runtimeSnapshotListeners.delete(listener)
  }
}

function result(runtime: ManagedMcpServer, error?: string, okOverride?: boolean): McpServerLifecycleResult {
  return {
    serverId: runtime.asset.id,
    ok: okOverride ?? (runtime.status === 'running' && !error),
    status: runtime.status,
    snapshot: snapshot(runtime),
    ...(error ? { error } : {}),
  }
}

function createCapabilityDiscoveryFailure(summary: Omit<CapabilityDiscoverySummary, 'failure'>) {
  const rpcErrors = summary.toolErrors.filter(
    (message) => !message.startsWith('tools/list incomplete: invalid item '),
  )
  if (!summary.requestedTools || rpcErrors.length === 0 || summary.toolsCount > 0) {
    return undefined
  }

  return `MCP capability discovery failed: ${rpcErrors.join('; ')}`
}

async function discoverRuntimeCapabilities(runtime: ManagedMcpServer, timeoutMs: number): Promise<CapabilityDiscoverySummary> {
  if (!runtime.client) {
    throw new Error('MCP runtime client is not available')
  }

  const toolErrors: string[] = []
  const shouldRequestTools = true
  const shouldRequestResources = false
  const shouldRequestPrompts = false
  const tools = await requestOptionalList(runtime.client, 'tools/list', 'tools', toolErrors, timeoutMs)
  const resources: McpDiscoveredItem[] = []
  const prompts: McpDiscoveredItem[] = []
  const errors = [...toolErrors]
  runtime.discoveredTools = tools
  runtime.discoveredResources = resources
  runtime.discoveredPrompts = prompts
  runtime.lastHealthCheckAt = now()
  appendLog(
    runtime,
    'system',
    `Capability discovery completed: tools=${tools.length}, resources=on-demand, prompts=on-demand.`,
  )
  if (errors.length > 0) {
    appendLog(runtime, 'system', `Capability discovery warnings: ${errors.join('; ')}`)
  }
  appendLog(runtime, 'system', `Capability discovery timeout budget: ${timeoutMs}ms.`)

  const summary = {
    errors,
    toolErrors,
    requestedTools: shouldRequestTools,
    requestedResources: shouldRequestResources,
    requestedPrompts: shouldRequestPrompts,
    toolsCount: tools.length,
    resourcesCount: resources.length,
    promptsCount: prompts.length,
  }
  const failure = createCapabilityDiscoveryFailure(summary)
  if (failure) {
    appendLog(runtime, 'system', failure)
  }
  return {
    ...summary,
    ...(failure ? { failure } : {}),
  }
}

function attachProcessHandlers(runtime: ManagedMcpServer, proc: McpStdioProcess) {
  proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    invalidateMcpDiscoveryInspectionCache(runtime.asset.id)
    runtime.exitCode = code
    runtime.signal = signal
    runtime.pid = undefined
    runtime.proc = undefined
    runtime.client = undefined
    runtime.stoppedAt = now()
    if (runtime.status === 'stopping' || runtime.status === 'stopped') {
      runtime.status = 'stopped'
      appendLog(runtime, 'system', `MCP server stopped${code !== null ? ` with exit code ${code}` : ''}.`)
      pruneTerminalRuntimes()
      return
    }

    if (runtime.protocolFailure) {
      runtime.status = 'failed'
      runtime.error = runtime.protocolFailure
      appendLog(runtime, 'system', `MCP server stopped after protocol failure: ${runtime.protocolFailure}`)
      return
    }

    runtime.status = 'failed'
    runtime.error = code === 0 && !signal
      ? 'MCP server exited.'
      : `MCP server exited unexpectedly${code !== null ? ` with code ${code}` : ''}${signal ? ` (${signal})` : ''}.`
    appendLog(runtime, 'system', runtime.error)
    pruneTerminalRuntimes()
  })

  proc.on('error', (error: Error) => {
    invalidateMcpDiscoveryInspectionCache(runtime.asset.id)
    if (runtime.protocolFailure || runtime.status === 'stopping' || runtime.status === 'stopped') return
    runtime.status = 'failed'
    runtime.error = error.message
    runtime.stoppedAt = now()
    appendLog(runtime, 'system', error.message)
  })
}

async function stopRuntime(runtime: ManagedMcpServer, reason = 'MCP server stop requested.') {
  invalidateMcpDiscoveryInspectionCache(runtime.asset.id)
  runtime.status = 'stopping'
  runtime.error = undefined
  appendLog(runtime, 'system', reason)
  runtime.startAbortController?.abort()
  await runtime.client?.close(new Error(reason))
  // A pending spawn can still yield a process handle after stop was requested.
  // Settle startup first so the Host terminates that exact late handle too.
  if (runtime.startPromise) await runtime.startPromise
  const proc = runtime.proc
  if (proc) {
    try {
      await terminateMcpProcessAndWait(proc, 2_000)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'mcp_process_tree_termination_unconfirmed'
      runtime.status = 'failed'
      runtime.error = message
      appendLog(runtime, 'system', message)
      emitRuntimeSnapshot(runtime)
      throw error
    }
  }
  runtime.status = 'stopped'
  runtime.pid = undefined
  runtime.proc = undefined
  runtime.client = undefined
  runtime.stoppedAt = now()
  emitRuntimeSnapshot(runtime)
  pruneTerminalRuntimes()
}

export async function startMcpServer(asset: McpServerAsset, options?: {
  workspacePath?: string | null
  discoverCapabilities?: boolean
  timeoutMs?: number
  hostAssetProvenance?: HostMcpAssetProvenance | null
}): Promise<McpServerLifecycleResult> {
  const workspacePath = options?.workspacePath ?? null
  const startupTimeoutMs = resolveMcpStartupTimeoutMs(asset, options?.timeoutMs)
  const toolTimeoutMs = resolveHostMcpToolTimeoutMs(asset, options?.timeoutMs, options?.hostAssetProvenance?.manifestPath)
  const eligibility = assessMcpServerAssetEligibility(asset)
  if (!eligibility.runnable) {
    const runtime = createStaticRuntime(
      asset,
      eligibility.reasonCode === 'mcp_transport_unsupported' ? 'unsupported' : 'not_configured',
      eligibility.reasonCode,
      workspacePath,
    )
    return result(runtime, runtime.error)
  }
  const fingerprint = createMcpServerRuntimeFingerprint(asset, workspacePath)
  const existing = runtimes.get(asset.id)
  if (existing?.startPromise) {
    if (existing.fingerprint !== fingerprint) {
      return result(existing, 'mcp_runtime_identity_conflict', false)
    }
    // Timeout budgets are mutable operation policy, not process identity. Keep
    // the latest policy for requests made after the in-flight startup settles.
    existing.asset = asset
    return await existing.startPromise
  }
  if (
    existing
    && existing.fingerprint !== fingerprint
    && (existing.status === 'running' || existing.status === 'starting' || existing.status === 'stopping')
  ) {
    return result(existing, 'mcp_runtime_identity_conflict', false)
  }
  if (existing?.status === 'running' && existing.fingerprint === fingerprint) {
    existing.asset = asset
    const shouldDiscoverExisting = options?.discoverCapabilities !== false
      && Boolean(existing.client)
      && (!existing.lastHealthCheckAt || existing.discoveredTools.length === 0 || (existing.client?.catalogExpiresAt ?? Infinity) <= Date.now())
    if (shouldDiscoverExisting) {
      const discovery = await discoverRuntimeCapabilities(existing, toolTimeoutMs)
      if (discovery.failure) {
        existing.status = 'unhealthy'
        existing.error = discovery.failure
        emitRuntimeSnapshot(existing)
        return result(existing, discovery.failure)
      }
      existing.error = undefined
    }
    return result(existing)
  }
  if (existing?.proc) {
    await stopRuntime(existing, 'MCP server configuration changed; restarting runtime.')
  }

  const runtime = createRuntime(asset, workspacePath, existing)
  runtime.manifestPath = options?.hostAssetProvenance?.manifestPath
  const startAbortController = new AbortController()
  runtime.startAbortController = startAbortController
  invalidateMcpDiscoveryInspectionCache(asset.id)
  runtime.status = 'starting'
  runtime.startedAt = now()
  runtime.stoppedAt = undefined
  runtime.error = undefined
  runtime.exitCode = undefined
  runtime.signal = undefined
  runtimes.set(asset.id, runtime)
  emitRuntimeSnapshot(runtime)

  runtime.startPromise = (async () => {
    try {
      const { proc, info: initializeResult } = await connectStdioMcpClient((signal, timeoutMs) => spawnMcpServerProcess(asset, workspacePath, {
        hostAssetProvenance: options?.hostAssetProvenance,
        timeoutMs,
        signal,
      }), {
        clientName: 'HongBaoShu MCP Lifecycle',
        protocolPolicy: resolveMcpProtocolPolicy(asset),
        onStarted: (proc, client) => {
          runtime.proc = proc; runtime.client = client; runtime.pid = proc.pid
          appendLog(runtime, 'system', `MCP server process started${proc.pid ? ` (pid ${proc.pid})` : ''}.`)
        },
        onListChanged: () => {
          if (runtimes.get(asset.id) !== runtime || runtime.status !== 'running') return
          invalidateMcpDiscoveryInspectionCache(asset.id)
          runtime.lastHealthCheckAt = undefined
          runtime.discoveredTools = []
          emitRuntimeSnapshot(runtime)
        },
        onStderr: (chunk) => appendStderr(runtime, chunk),
        onProtocolFailure: (error) => recordProtocolFailure(runtime, error),
      }, startupTimeoutMs, startAbortController.signal)
      attachProcessHandlers(runtime, proc)
      if (startAbortController.signal.aborted) throw new Error('mcp_server_start_cancelled')
      runtime.protocolVersion = normalizeProtocolVersion(initializeResult)
      runtime.instructions = normalizeServerInstructions(initializeResult)
      runtime.serverInfo = normalizeServerInfo(initializeResult)
      runtime.advertisedCapabilities = normalizeAdvertisedCapabilities(initializeResult)
      runtime.status = 'running'
      appendLog(runtime, 'system', 'MCP server initialized.')

      if (options?.discoverCapabilities !== false) {
        const discovery = await discoverRuntimeCapabilities(runtime, toolTimeoutMs)
        if (startAbortController.signal.aborted) throw new Error('mcp_server_start_cancelled')
        if (discovery.failure) {
          runtime.status = 'unhealthy'
          runtime.error = discovery.failure
          emitRuntimeSnapshot(runtime)
          return result(runtime, discovery.failure)
        }
      }
      runtime.error = undefined
      return result(runtime)
    } catch (error) {
      if (startAbortController.signal.aborted) return result(runtime, 'mcp_server_start_cancelled', false)
      const message = error instanceof Error ? error.message : String(error)
      runtime.status = 'failed'
      runtime.error = message
      runtime.stoppedAt = now()
      appendLog(runtime, 'system', message)
      if (runtime.proc) terminateProcess(runtime.proc)
      return result(runtime, message)
    } finally {
      runtime.startPromise = undefined
      runtime.startAbortController = undefined
      pruneTerminalRuntimes()
    }
  })()

  return await runtime.startPromise
}

/** Retire precisely the deleted/changed definition, including GUI-started persistent processes. */
export async function retireMcpServerDefinition(serverId: string, manifestPath: string): Promise<void> {
  invalidateMcpDiscoveryInspectionCache(serverId)
  const runtime = runtimes.get(serverId)
  await Promise.all([
    closeMcpServerSessionConnections(serverId, manifestPath),
    ...(runtime?.manifestPath === manifestPath && runtime.status !== 'stopped' ? [stopRuntime(runtime)] : []),
  ])
}

export async function stopMcpServer(serverId: string, options?: {
  expectedFingerprint?: string
  expectedRuntimeInstanceId?: string
  expectedWorkspacePath?: string | null
}): Promise<McpServerLifecycleResult> {
  invalidateMcpDiscoveryInspectionCache(serverId)
  const runtime = runtimes.get(serverId)
  if (!runtime) {
    if (!options?.expectedRuntimeInstanceId) await closeMcpServerSessionConnections(serverId)
    const placeholder = createRuntime({
      id: serverId,
      kind: 'mcp-server',
      schemaVersion: 1,
      version: '0.1.0',
      name: serverId,
      source: 'local',
      scope: 'session',
      enabled: false,
      transport: 'stdio',
    }, null)
    placeholder.status = 'stopped'
    return options?.expectedRuntimeInstanceId
      ? result(placeholder, 'mcp_runtime_identity_conflict', false)
      : result(placeholder, undefined, true)
  }

  const hasActiveProcess = Boolean(runtime.proc || runtime.startPromise)
  if (options?.expectedRuntimeInstanceId && runtime.runtimeInstanceId !== options.expectedRuntimeInstanceId) {
    return result(runtime, 'mcp_runtime_identity_conflict', false)
  }
  if (hasActiveProcess && options?.expectedFingerprint && runtime.fingerprint !== options.expectedFingerprint) {
    return result(runtime, 'mcp_runtime_identity_conflict', false)
  }
  if (
    (hasActiveProcess || Boolean(options?.expectedRuntimeInstanceId))
    && Object.prototype.hasOwnProperty.call(options ?? {}, 'expectedWorkspacePath')
    && (runtime.workspacePath ?? null) !== (options?.expectedWorkspacePath ?? null)
  ) {
    return result(runtime, 'mcp_runtime_identity_conflict', false)
  }

  if (runtime.status !== 'stopped') {
    await stopRuntime(runtime)
  }
  if (!options?.expectedRuntimeInstanceId) await closeMcpServerSessionConnections(serverId)
  return result(runtime, undefined, true)
}

export async function restartMcpServer(asset: McpServerAsset, options?: {
  workspacePath?: string | null
  discoverCapabilities?: boolean
  timeoutMs?: number
  hostAssetProvenance?: HostMcpAssetProvenance | null
}): Promise<McpServerLifecycleResult> {
  const existing = runtimes.get(asset.id)
  const fingerprint = createMcpServerRuntimeFingerprint(asset, options?.workspacePath ?? null)
  if (
    existing
    && (existing.workspacePath ?? null) !== (options?.workspacePath ?? null)
    && (existing.status === 'running' || existing.status === 'starting' || existing.status === 'stopping' || Boolean(existing.proc))
  ) return result(existing, 'mcp_runtime_identity_conflict', false)
  if (existing?.startPromise) {
    return result(existing, existing.fingerprint === fingerprint
      ? 'mcp_runtime_restart_while_starting'
      : 'mcp_runtime_identity_conflict', false)
  }
  const nextRestartCount = (existing?.restartCount ?? 0) + 1
  await closeMcpServerSessionConnections(asset.id)
  if (existing?.proc || existing?.status === 'running' || existing?.status === 'starting' || existing?.status === 'unhealthy') {
    await stopRuntime(existing, 'MCP server restart requested.')
  }
  const started = await startMcpServer(asset, options)
  const runtime = runtimes.get(asset.id)
  if (runtime) {
    runtime.restartCount = nextRestartCount
    return result(runtime, started.error)
  }
  return started
}

export async function healthCheckMcpServer(serverId: string, options?: {
  timeoutMs?: number
  expectedFingerprint?: string
  currentAsset?: McpServerAsset
}): Promise<McpServerLifecycleResult> {
  invalidateMcpDiscoveryInspectionCache(serverId)
  const runtime = runtimes.get(serverId)
  if (!runtime) {
    return await stopMcpServer(serverId)
  }
  if (options?.expectedFingerprint && runtime.fingerprint !== options.expectedFingerprint) {
    return result(runtime, 'mcp_runtime_identity_conflict', false)
  }
  if (options?.currentAsset) {
    const currentFingerprint = createMcpServerRuntimeFingerprint(
      options.currentAsset,
      runtime.workspacePath,
    )
    if (runtime.fingerprint !== currentFingerprint) {
      return result(runtime, 'mcp_runtime_identity_conflict', false)
    }
    runtime.asset = options.currentAsset
  }
  if ((runtime.status !== 'running' && runtime.status !== 'unhealthy') || !runtime.client) {
    return result(runtime, runtime.error ?? `MCP server is ${runtime.status}.`)
  }

  try {
    const discovery = await discoverRuntimeCapabilities(
      runtime,
      resolveHostMcpToolTimeoutMs(runtime.asset, options?.timeoutMs, runtime.manifestPath),
    )
    if (discovery.failure) {
      runtime.status = 'unhealthy'
      runtime.error = discovery.failure
      appendLog(runtime, 'system', `MCP server health check failed: ${discovery.failure}`)
      return result(runtime, discovery.failure)
    }
    runtime.status = 'running'
    runtime.error = undefined
    appendLog(runtime, 'system', 'MCP server health check passed.')
    return result(runtime)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    runtime.status = 'unhealthy'
    runtime.error = message
    appendLog(runtime, 'system', message)
    return result(runtime, message)
  }
}

export async function callManagedMcpTool(
  asset: McpServerAsset,
  toolName: string,
  args?: Record<string, unknown>,
  options?: {
    resourceMethod?: import('@shared/tools/mcpResourceTools').McpResourceMethod
    session?: Readonly<McpToolSession>
    turnId?: string
    callId?: string
    rootSessionId?: string
    taskId?: string
    executionId?: string
    workspacePath?: string | null
    timeoutMs?: number
    toolTimeoutPreferencePath?: string
    discoverCapabilities?: boolean
    hostAssetProvenance?: HostMcpAssetProvenance | null
    requestMeta?: Readonly<Record<string, unknown>>
    signal?: AbortSignal
    fetchPort?: typeof fetch
  },
): Promise<McpToolCallResult> {
  if (options?.session) return await callSessionMcpTool(asset, toolName, args, { ...options, session: options.session })
  if (options?.resourceMethod) throw new Error('mcp_resource_session_required')
  return await callMcpTool(asset, toolName, args, {
    workspacePath: options?.workspacePath,
    timeoutMs: options?.timeoutMs,
    hostAssetProvenance: options?.hostAssetProvenance,
    requestMeta: options?.requestMeta,
    signal: options?.signal,
    fetchPort: options?.fetchPort,
  })
}

export function getMcpServerRuntime(serverId: string): McpServerRuntimeSnapshot {
  pruneTerminalRuntimes()
  const runtime = runtimes.get(serverId)
  if (runtime) {
    return snapshot(runtime)
  }
  return snapshot(createRuntime({
    id: serverId,
    kind: 'mcp-server',
    schemaVersion: 1,
    version: '0.1.0',
    name: serverId,
    source: 'local',
    scope: 'session',
    enabled: false,
    transport: 'stdio',
  }, null))
}

export function listMcpServerRuntimes(): McpServerRuntimeSnapshot[] {
  pruneTerminalRuntimes()
  return [...runtimes.values()].map(snapshot)
}

export function connectedManagedMcpServers() {
  return [...runtimes.values()].filter(runtime => runtime.status === 'running')
    .map(({ asset, workspacePath, manifestPath }) => ({ serverId: asset.id, workspacePath, manifestPath }))
}

export async function stopAllMcpServers() {
  invalidateMcpDiscoveryInspectionCache()
  const closing = await Promise.allSettled([
    closeAllSessionMcpConnections(),
    ...[...runtimes.values()].map(runtime => stopRuntime(runtime, 'Application shutdown requested.')),
  ])
  const failures = closing.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(entry => entry.reason), 'MCP shutdown did not complete')
  for (const [serverId, runtime] of runtimes) {
    if (isEvictableTerminalRuntime(runtime) && runtimes.get(serverId) === runtime) {
      runtimes.delete(serverId)
    }
  }
}
