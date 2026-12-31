// SPDX-License-Identifier: MPL-2.0
import { publishMcpSessionObservation } from './mcp-session-observer'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { DEFAULT_MCP_TOOL_TIMEOUT_MS, resolveMcpStartupTimeoutMs, type McpServerInspectionResult, type McpToolCallResult } from '@shared/extensions/mcp'
import { resolveMcpAssetEnvironment } from '../../assets/mcp-asset-credentials'
import { assertHostMcpProcessDefinitionBinding, type HostMcpAssetProvenance } from './mcp-process-definition-authority'
import type { HostMcpProcessContainmentDependencies, McpStdioProcess } from './mcp-process-containment'
import { createRemoteMcpJsonRpcClient } from './mcp-remote-json-rpc-client'
import { remoteFailure } from './mcp-remote-errors'
import { normalizeMcpToolCallResult, normalizeServerInfo, prepareMcpToolCall, spawnMcpServerProcess, terminateMcpProcessAndWait } from './mcp-server-inspector'
import { connectStdioMcpClient } from './mcp-stdio-transport'
import { MCP_REISSUED_CALL_MESSAGE, MCP_UNKNOWN_COMPLETION_MESSAGE, type McpClientConnection } from './mcp-client'
import { resolveMcpProtocolPolicy } from './mcp-protocol-policy'
import { describeMcpFailure, McpStdioFrameDroppedError } from './mcp-diagnostics'
import { resolveHostMcpToolTimeoutMs } from './mcp-tool-timeout-preferences'
import { invalidateMcpDiscoveryInspectionCache } from './mcp-discovery-inspection-cache'
import { mcpResourceToolResult } from './mcp-resource-result'
import type { McpResourceMethod } from '@shared/tools/mcpResourceTools'
import { openBrowserWorkspaceFileChannel, type BrowserWorkspaceFileAccess } from '../../browser/browser-workspace-file'

/** Main-owned invocation context. Connection reuse never substitutes for per-call authorization. */
export interface McpToolSession {
  readonly sessionId: string
  readonly identity: string
  readonly isCurrent: () => boolean
  readonly browserWorkspace?: BrowserWorkspaceFileAccess
}

export interface SessionMcpToolOptions {
  resourceMethod?: McpResourceMethod
  turnId?: string
  callId?: string
  rootSessionId?: string
  taskId?: string
  executionId?: string
  session: Readonly<McpToolSession>
  workspacePath?: string | null
  timeoutMs?: number
  toolTimeoutPreferencePath?: string
  hostAssetProvenance?: HostMcpAssetProvenance | null
  requestMeta?: Readonly<Record<string, unknown>>
  signal?: AbortSignal
  fetchPort?: typeof fetch
  processContainment?: HostMcpProcessContainmentDependencies
}

interface Connection {
  id: string
  key: string
  sessionId: string
  serverId: string
  workspacePath?: string | null
  connected?: boolean
  serverInfo?: McpServerInspectionResult['serverInfo']
  manifestPath?: string
  identity: string
  controller: AbortController
  client?: McpClientConnection
  proc?: McpStdioProcess
  startup?: Promise<void>
  startupController?: AbortController
  startupWaiters: number
  startupSettled?: boolean
  closing?: Promise<void>
  callers: Set<Caller>
  session: Readonly<McpToolSession>
  browserFiles?: ReturnType<typeof openBrowserWorkspaceFileChannel>
}

// A connection can be shared across documents, but a wire send (including
// HTTP recovery) must always recheck the authority of its own invocation.
interface Caller {
  connectionId: string
  session: Readonly<McpToolSession>
  signal?: AbortSignal
}
const requestOwner = new AsyncLocalStorage<Caller>()

function hasLiveCaller(connection: Connection, except?: Caller): boolean {
  for (const caller of connection.callers) {
    if (caller !== except && !caller.signal?.aborted && caller.session.isCurrent()) return true
  }
  return false
}

const connections = new Map<string, Connection>()
const connectionChanges = new EventEmitter()

export function subscribeSessionMcpConnectionChanges(listener: (sessionId: string) => void) {
  const notify = (sessionId: string) => {
    try { listener(sessionId) } catch (error) { console.warn('[MCP] Could not publish connection status.', error) }
  }
  connectionChanges.on('changed', notify)
  return () => { connectionChanges.off('changed', notify) }
}

export function connectedSessionMcpServers(sessionId: string) {
  return [...connections.values()].filter(connection => connection.sessionId === sessionId && connection.connected && !connection.controller.signal.aborted)
    .map(({ serverId, workspacePath, manifestPath }) => ({ serverId, workspacePath, manifestPath }))
}

export function getObservedSessionMcpServerInfo(serverId: string): McpServerInspectionResult['serverInfo'] {
  let observed: McpServerInspectionResult['serverInfo']
  for (const connection of connections.values()) {
    if (connection.serverId !== serverId || !connection.connected || connection.controller.signal.aborted) continue
    if (connection.serverInfo) observed = connection.serverInfo
  }
  return observed
}

function connectionIdentity(asset: McpServerAsset, options: SessionMcpToolOptions): string {
  return createHash('sha256').update(JSON.stringify({
    session: options.session.identity,
    workspace: options.workspacePath ?? null,
    process: options.hostAssetProvenance?.processDefinitionDigest ?? null,
    transport: asset.transport,
    ...(asset.transport === 'http' && {
      source: asset.source,
      scope: options.hostAssetProvenance?.scope,
      ...(asset.source === 'official' && {
        manifest: options.hostAssetProvenance?.manifestPath,
        content: options.hostAssetProvenance?.contentHash,
      }),
    }),
    protocolPolicy: resolveMcpProtocolPolicy(asset),
    command: asset.command,
    args: asset.args,
    cwd: asset.cwd,
    launch: asset.launch,
    env: Object.entries(resolveMcpAssetEnvironment(asset)).sort(([a], [b]) => a.localeCompare(b)),
    url: asset.url ?? asset.metadata?.url,
    headers: asset.http_headers ?? asset.httpHeaders,
    bearer: asset.bearer_token_env_var ?? asset.bearerTokenEnvVar,
    authentication: asset.authentication,
  })).digest('hex')
}

function assertCurrent(options: Pick<SessionMcpToolOptions, 'session' | 'signal'>, connection?: Connection): void {
  if (options.signal?.aborted || connection?.controller.signal.aborted) throw new Error('MCP request aborted')
  if (!options.session.isCurrent()) throw new Error('mcp_session_authority_changed')
}

function assertConnectionCurrent(connection: Connection): void {
  if (connection.controller.signal.aborted) throw new Error('MCP request aborted')
  const caller = requestOwner.getStore()
  if (caller?.connectionId === connection.id) return assertCurrent(caller)
  // Negotiation belongs to the connection, not to the last startup waiter.
  const valid = connection.startupSettled ? connection.session.isCurrent() : hasLiveCaller(connection)
  if (!valid) throw new Error('mcp_session_authority_changed')
}

function closeConnection(connection: Connection): Promise<void> {
  if (connection.closing) return connection.closing
  connection.controller.abort()
  if (connection.connected) connectionChanges.emit('changed', connection.sessionId)
  connection.startupController?.abort()
  connection.closing = (async () => {
    // A cancelled launch can still return its exact process handle.
    await connection.startup?.catch(() => undefined)
    try {
      await connection.client?.close()
    } finally {
      if (connection.proc) {
        const proc = connection.proc
        await terminateMcpProcessAndWait(proc)
      }
    }
    if (connections.get(connection.key) === connection) connections.delete(connection.key)
    publishMcpSessionObservation({ sessionId: connection.sessionId, serverId: connection.serverId, connectionId: connection.id, phase: 'closed', toolName: '', at: Date.now() })
  })()
  return connection.closing
}

async function startConnection(connection: Connection, asset: McpServerAsset, options: SessionMcpToolOptions, startupSignal: AbortSignal): Promise<void> {
  const signal = AbortSignal.any([connection.controller.signal, startupSignal])
  if (asset.transport === 'stdio') {
    const { proc } = await connectStdioMcpClient((launchSignal, timeoutMs) => spawnMcpServerProcess(asset, options.workspacePath, {
      hostAssetProvenance: options.hostAssetProvenance,
      timeoutMs,
      signal: launchSignal,
    }, options.processContainment), {
      clientName: 'HongBaoShu Runtime', protocolPolicy: resolveMcpProtocolPolicy(asset),
      assertCurrent: () => assertConnectionCurrent(connection),
      onStarted: (proc, client) => { connection.proc = proc; connection.client = client },
      onListChanged: () => invalidateMcpDiscoveryInspectionCache(asset.id),
    }, resolveMcpStartupTimeoutMs(asset, options.timeoutMs), signal)
    proc.once('close', () => {
      connection.controller.abort()
      void closeConnection(connection).catch(error => console.error('[MCP session] Process cleanup failed:', error))
    })
  } else {
    connection.client = createRemoteMcpJsonRpcClient(asset, { fetchPort: options.fetchPort, hostAssetProvenance: options.hostAssetProvenance, clientName: 'HongBaoShu Runtime',
      assertCurrent: () => assertConnectionCurrent(connection),
      onListChanged: () => invalidateMcpDiscoveryInspectionCache(asset.id) })
  }
  assertConnectionCurrent(connection)
  const initializeResult = await connection.client!.connect(resolveMcpStartupTimeoutMs(asset, options.timeoutMs), signal)
  assertConnectionCurrent(connection)
  connection.serverInfo = normalizeServerInfo(initializeResult)
  connection.connected = true
  connectionChanges.emit('changed', connection.sessionId)
}

async function ensureConnected(
  connection: Connection,
  asset: McpServerAsset,
  options: SessionMcpToolOptions,
): Promise<void> {
  if (!connection.startup) {
    const startupController = new AbortController()
    connection.startupController = startupController
    connection.startupSettled = false
    connection.startup = startConnection(connection, asset, options, startupController.signal).finally(() => {
      connection.startupSettled = true
    })
  }
  connection.startupWaiters += 1
  try {
    const callerSignal = options.signal
    if (!callerSignal) {
      await connection.startup!
    } else {
      if (callerSignal.aborted) throw new Error('MCP request aborted')
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          callerSignal.removeEventListener('abort', onAbort)
          reject(new Error('MCP request aborted'))
        }
        callerSignal.addEventListener('abort', onAbort, { once: true })
        connection.startup!.then(
          () => { callerSignal.removeEventListener('abort', onAbort); resolve() },
          (error: unknown) => { callerSignal.removeEventListener('abort', onAbort); reject(error) },
        )
        if (callerSignal.aborted) onAbort()
      })
    }
  } finally {
    connection.startupWaiters -= 1
    if (!connection.startupSettled && connection.startupWaiters === 0) {
      connection.startupController?.abort()
    }
  }
}

/** Single-flight connection startup with concurrent JSON-RPC multiplexing across calls. */
export async function callSessionMcpTool(
  asset: McpServerAsset,
  toolName: string,
  args: Record<string, unknown> | undefined,
  options: SessionMcpToolOptions,
): Promise<McpToolCallResult> {
  const started = Date.now()
  const base = { serverId: asset.id, toolName, startedAt: new Date(started).toISOString() }
  let connection: Connection | undefined
  let caller: Caller | undefined
  let stage: 'startup' | 'initialize' | 'tool' = 'startup'
  let dispatched = false
  try {
    assertCurrent(options)
    if (!asset.enabled) throw new Error('mcp_asset_disabled')
    if (!toolName) throw new Error('MCP tool name is empty')
    if (!['stdio', 'http'].includes(asset.transport)) throw new Error('mcp_transport_unsupported')
    if (asset.transport === 'stdio') {
      assertHostMcpProcessDefinitionBinding({
        asset, workspacePath: options.workspacePath,
        expectedDigest: options.hostAssetProvenance?.processDefinitionDigest,
        sessionId: options.hostAssetProvenance?.processEnvironmentSessionId,
      })
    }
    const key = JSON.stringify([options.session.sessionId, asset.id])
    const identity = connectionIdentity(asset, options)
    while (true) {
      const previous = connections.get(key)
      if (!previous || (!previous.closing && !previous.controller.signal.aborted && previous.identity === identity)) break
      await closeConnection(previous)
      assertCurrent(options)
    }
    connection = connections.get(key)
    if (!connection) {
      connection = {
        id: randomUUID(),
        key,
        sessionId: options.session.sessionId,
        serverId: asset.id,
        workspacePath: options.workspacePath,
        manifestPath: options.hostAssetProvenance?.manifestPath,
        identity,
        controller: new AbortController(),
        startupWaiters: 0,
        callers: new Set(),
        session: options.session,
      }
      connections.set(key, connection)
    }
    assertCurrent(options, connection)
    const connectionId = connection.id
    connection.session = options.session
    caller = { connectionId, session: options.session, signal: options.signal }
    connection.callers.add(caller)
    stage = 'initialize'
    await ensureConnected(connection, asset, options)
    assertCurrent(options, connection)
    // Retain the connection and its current Host startup budget; connect is idempotent.
    await connection.client!.connect(resolveMcpStartupTimeoutMs(asset, options.timeoutMs))
    // Files/configuration may have changed while connecting or during an earlier call.
    if (asset.transport === 'stdio') {
      assertHostMcpProcessDefinitionBinding({ asset, workspacePath: options.workspacePath,
        expectedDigest: options.hostAssetProvenance?.processDefinitionDigest,
        sessionId: options.hostAssetProvenance?.processEnvironmentSessionId })
    }
    const toolTimeoutMs = resolveHostMcpToolTimeoutMs(asset, options.timeoutMs, options.toolTimeoutPreferencePath ?? options.hostAssetProvenance?.manifestPath)
    const client = connection.client!
    if (!options.resourceMethod) await requestOwner.run(caller, prepareMcpToolCall, client, toolTimeoutMs, options.signal)
    assertCurrent(options, connection)
    stage = 'tool'
    const signal = AbortSignal.any([connection.controller.signal, ...(options.signal ? [options.signal] : [])])
    let reissued = 0
    const opensLocalPage = (toolName === 'browser_navigate' || toolName === 'browser_tabs' && args?.action === 'new')
      && typeof args?.url === 'string' && URL.canParse(args.url) && new URL(args.url).protocol === 'file:'
    const transfersFiles = (toolName === 'browser_file_upload' || toolName === 'browser_drop') && Array.isArray(args?.paths) && args.paths.length > 0
    if (options.session.browserWorkspace && !connection.browserFiles && (opensLocalPage || transfersFiles)) {
      const owner = connection
      connection.browserFiles = openBrowserWorkspaceFileChannel(() => {
        assertConnectionCurrent(owner)
        return owner.session.browserWorkspace
      }, connection.controller.signal).catch(error => { owner.browserFiles = undefined; throw error })
    }
    const browserFiles = options.session.browserWorkspace && connection.browserFiles ? await connection.browserFiles : undefined
    if (browserFiles) assertCurrent(options, connection)
    dispatched = true
    publishMcpSessionObservation({ sessionId: options.session.sessionId, serverId: asset.id, connectionId: connection.id, turnId: options.turnId, callId: options.callId, rootSessionId: options.rootSessionId, taskId: options.taskId, executionId: options.executionId, toolName, phase: 'started', at: Date.now() })
    const raw = await requestOwner.run(caller, () => client.request(options.resourceMethod ?? 'tools/call', {
      ...(options.resourceMethod ? args ?? {} : { name: toolName, arguments: args ?? {} }),
      _meta: { ...options.requestMeta, ...(browserFiles ? { 'hbs.browser.workspaceFiles': { ...browserFiles, workspaceRoot: options.session.browserWorkspace?.context.workspaceRoot } } : {}), 'com.hongbaoshu/session': { sessionId: options.session.sessionId, connectionId, turnId: options.turnId, callId: options.callId } },
    }, toolTimeoutMs, signal, { onReissue: () => { reissued += 1 } }))
    assertCurrent(options, connection)
    const result = normalizeMcpToolCallResult(options.resourceMethod ? mcpResourceToolResult(options.resourceMethod, raw) : raw)
    const isError = result.isError === true
    publishMcpSessionObservation({ sessionId: options.session.sessionId, serverId: asset.id, connectionId: connection.id, turnId: options.turnId, callId: options.callId, rootSessionId: options.rootSessionId, taskId: options.taskId, executionId: options.executionId, toolName, phase: isError ? 'failed' : 'completed', at: Date.now(), result })
    return { ...base, ok: !isError, status: isError ? 'tool_call_failed' : 'ok', durationMs: Date.now() - started,
      result, ...(Array.isArray(result.content) ? { content: result.content } : {}),
      ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
      ...(isError ? { diagnostic: { kind: 'tool' as const, message: 'MCP tool returned isError=true', completion: 'completed' as const } } : {}),
      errors: isError ? ['MCP tool returned isError=true'] : [],
      ...(reissued ? { reissued, warnings: [MCP_REISSUED_CALL_MESSAGE] } : {}) }
  } catch (error) {
    const diagnostic = describeMcpFailure(error, dispatched)
    const errors = [diagnostic.message]
    const otherActiveCalls = connection && !connection.controller.signal.aborted && hasLiveCaller(connection, caller)
    // A JSON-RPC error or a lost modern HTTP response belongs to its request.
    // Connection-wide framing and negotiation failures still retire the connection.
    const requestFailure = diagnostic.kind === 'unsupported-interaction' || diagnostic.kind === 'timeout'
      || remoteFailure(error)?.recovery === 'response-interrupted'
      || diagnostic.kind === 'protocol' && (diagnostic.protocolCode !== undefined || diagnostic.completion === 'completed')
    const callerEnded = diagnostic.kind === 'cancelled'
      || (diagnostic.kind === 'host' && diagnostic.message === 'mcp_session_authority_changed')
    const isolatedFailure = error instanceof McpStdioFrameDroppedError || (stage === 'tool' && requestFailure)
    // Only a still-authorized caller can keep a connection alive. In particular,
    // a retiring document has lost its own rights even when its peer is valid.
    const retainConnection = (otherActiveCalls && (!dispatched || callerEnded || isolatedFailure))
      || (isolatedFailure && !connection?.controller.signal.aborted && !options.signal?.aborted && options.session.isCurrent())
    if (connection && stage !== 'startup' && !retainConnection) {
      try { await closeConnection(connection) } catch (failure) { errors.push(String(failure)) }
    }
    if (dispatched) publishMcpSessionObservation({ sessionId: options.session.sessionId, serverId: asset.id, connectionId: connection?.id, turnId: options.turnId, callId: options.callId, rootSessionId: options.rootSessionId, taskId: options.taskId, executionId: options.executionId, toolName, phase: 'failed', at: Date.now(), error: errors.join('; ') })
    if (diagnostic.completion === 'unknown') errors.push(MCP_UNKNOWN_COMPLETION_MESSAGE)
    return { ...base, ok: false, status: errors[0].includes('timed out') ? 'timeout'
      : stage === 'startup' || stage === 'initialize' && !connection?.client ? 'startup_failed'
        : stage === 'initialize' ? 'initialize_failed' : 'tool_call_failed',
      durationMs: Date.now() - started, errors, diagnostic }
  } finally {
    if (connection && caller) {
      connection.callers.delete(caller)
      const next = connection.callers.values().next().value
      if (next && connection.session === caller.session) connection.session = next.session
    }
  }
}

/** User-facing extension operations reuse an exact live connection; they never launch or revive one. */
export async function requestExistingMcpSessionExtension(input: {
  sessionId: string; serverId: string; connectionId: string; method: string; params: Record<string, unknown>
  assertCurrent: () => void; signal?: AbortSignal
}): Promise<unknown> {
  input.assertCurrent(); input.signal?.throwIfAborted()
  const connection = connections.get(JSON.stringify([input.sessionId, input.serverId]))
  if (!connection || connection.id !== input.connectionId || connection.closing || connection.controller.signal.aborted || !connection.client) throw new Error('mcp_session_connection_unavailable')
  const signal = AbortSignal.any([connection.controller.signal, ...(input.signal ? [input.signal] : [])])
  if (input.method === 'tools/call') {
    await prepareMcpToolCall(connection.client, DEFAULT_MCP_TOOL_TIMEOUT_MS, signal)
    input.assertCurrent()
  }
  const result = await connection.client.request(input.method, input.params, undefined, signal, { privateDiagnostics: true })
  input.assertCurrent()
  if (connections.get(connection.key) !== connection || connection.controller.signal.aborted) throw new Error('mcp_session_connection_unavailable')
  return result
}

/** Immediately revokes admission and aborts in-flight calls; returned cleanup retains exact process handles. */
export async function closeSessionMcpConnections(sessionId: string): Promise<void> {
  await Promise.all([...connections.values()].filter(connection => connection.sessionId === sessionId).map(closeConnection))
}

export async function closeMcpServerSessionConnections(serverId: string, manifestPath?: string): Promise<void> {
  await Promise.all([...connections.values()].filter(connection => connection.serverId === serverId && (manifestPath === undefined || connection.manifestPath === manifestPath)).map(closeConnection))
}

export async function closeAllSessionMcpConnections(): Promise<void> {
  await Promise.all([...connections.values()].map(closeConnection))
}
