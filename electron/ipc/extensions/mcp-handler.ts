// SPDX-License-Identifier: MPL-2.0
import {
  BrowserWindow,
  ipcMain,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  isValidMcpOperationTimeoutMs,
  type McpServerRuntimeSnapshot,
} from '@shared/extensions/mcp'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerConfiguration,
  resolveHostMcpServerAsset,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
} from '../../services/harness/mcp/mcp-host-asset-registry'
import {
  connectedManagedMcpServers,
  createMcpServerRuntimeFingerprint,
  getMcpServerRuntime,
  healthCheckMcpServer,
  listMcpServerRuntimes,
  restartMcpServer,
  startMcpServer,
  stopMcpServer,
  subscribeMcpServerRuntimeSnapshots,
} from '../../services/tools/mcp/mcp-server-lifecycle'
import { connectedSessionMcpServers, subscribeSessionMcpConnectionChanges } from '../../services/tools/mcp/mcp-session-connections'
import path from 'node:path'
import { inspectMcpServer } from '../../services/tools/mcp/mcp-server-inspector'
import {
  listHostMcpTrustedRuntimeProjections,
} from '../../services/tools/mcp/mcp-trusted-runtime-authority'
import { loadConfig } from '../../services/config/config-store'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'
import { resolveMainOwnedRegisteredWorkspace } from '../../services/workspace/files/workspace-filesystem-authority-composition'
import { composerMcpHandler } from './composer-mcp-handler'
import { McpRuntimeBroadcastCoalescer } from './mcp-runtime-broadcast-coalescer'
import { registerHeadlessBrowserHandlers } from '../browser/headless-browser-handler'

let unsubscribeRuntimeSnapshotBroadcast: (() => void) | null = null
let releaseConnectionUpdates: (() => void) | undefined
const MCP_RUNTIME_BROADCAST_INTERVAL_MS = 750
const runtimeSnapshotBroadcasts = new McpRuntimeBroadcastCoalescer()
let runtimeSnapshotBroadcastTimer: ReturnType<typeof setTimeout> | null = null

function flushRuntimeSnapshotBroadcasts() {
  runtimeSnapshotBroadcastTimer = null
  const snapshots = runtimeSnapshotBroadcasts.drain()
  if (snapshots.length === 0) return
  for (const window of BrowserWindow.getAllWindows()) {
    if (
      (typeof window.isDestroyed === 'function' && window.isDestroyed())
      || (typeof window.webContents.isDestroyed === 'function' && window.webContents.isDestroyed())
    ) continue
    for (const snapshot of snapshots) {
      window.webContents.send('mcp:runtime-updated', snapshot)
    }
  }
}

function queueRuntimeSnapshotBroadcast(snapshot: McpServerRuntimeSnapshot) {
  runtimeSnapshotBroadcasts.queue(snapshot)
  if (runtimeSnapshotBroadcastTimer) return
  runtimeSnapshotBroadcastTimer = setTimeout(
    flushRuntimeSnapshotBroadcasts,
    MCP_RUNTIME_BROADCAST_INTERVAL_MS,
  )
  runtimeSnapshotBroadcastTimer.unref?.()
}

const MCP_RUNTIME_LIST_CACHE_TTL_MS = 750
let mcpRuntimeListCache: {
  expiresAtMs: number
  result: ReturnType<typeof listMcpServerRuntimes>
} | null = null

function clearMcpRuntimeListCache() {
  mcpRuntimeListCache = null
}

function getCachedMcpServerRuntimes() {
  const now = Date.now()
  if (mcpRuntimeListCache && mcpRuntimeListCache.expiresAtMs > now) {
    return mcpRuntimeListCache.result
  }
  const result = listMcpServerRuntimes()
  mcpRuntimeListCache = {
    expiresAtMs: now + MCP_RUNTIME_LIST_CACHE_TTL_MS,
    result,
  }
  return result
}

async function runMcpRuntimeMutation<T>(work: () => Promise<T>): Promise<T> {
  clearMcpRuntimeListCache()
  try {
    return await work()
  } finally {
    clearMcpRuntimeListCache()
  }
}

function normalizeWorkspacePath(value?: string | null): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeServerId(value: unknown): string {
  const serverId = typeof value === 'string' ? value.trim() : ''
  if (!serverId || serverId.length > 256 || /[\u0000-\u001f\u007f]/u.test(serverId)) {
    throw new Error('serverId is required')
  }
  return serverId
}

function normalizeMcpTimeout(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!isValidMcpOperationTimeoutMs(value)) {
    throw new Error('mcp timeoutMs is invalid')
  }
  return value
}

function resolveRegisteredWorkspacePath(value?: string | null): string | null {
  const workspacePath = normalizeWorkspacePath(value)
  if (!workspacePath) return null
  try {
    return resolveMainOwnedRegisteredWorkspace({
      loadWorkspaces: () => loadConfig().workspaces ?? [],
    }, {
      folderPath: workspacePath,
    }).path
  } catch {
    throw new Error('mcp_workspace_not_registered_or_identity_unavailable')
  }
}

function resolveHostBinding(payload: { serverId?: string; workspacePath?: string | null } | undefined) {
  return resolveHostMcpServerAsset({
    serverId: normalizeServerId(payload?.serverId),
    workspacePath: resolveRegisteredWorkspacePath(payload?.workspacePath),
  })
}

function assertWorkspaceMcpProcessSandboxAvailable(
  binding: ReturnType<typeof resolveHostMcpServerToolBinding>,
) {
  if (
    binding.scope === 'workspace'
    && binding.asset.transport !== 'http'
  ) {
    // Workspace-owned process assets are untrusted code. Until their launch is
    // bound to the active native permission profile, Host-process containment
    // alone is not a security boundary.
    throw new Error('mcp_workspace_process_sandbox_unavailable')
  }
}

export function registerMcpHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
) {
  registerHeadlessBrowserHandlers(windowGetter, hostPinnedAppLocation)
  const notifyConnections = (sessionId?: string) => {
    const win = windowGetter()
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('mcp:connected-changed', sessionId)
  }
  releaseConnectionUpdates ??= subscribeSessionMcpConnectionChanges(notifyConnections)
  const running = new Set(connectedManagedMcpServers().map(item => item.serverId))
  const assertTrusted = (event: IpcMainInvokeEvent) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
  }
  unsubscribeRuntimeSnapshotBroadcast ??= subscribeMcpServerRuntimeSnapshots((snapshot) => {
    if (running.has(snapshot.serverId) !== (snapshot.status === 'running')) {
      if (snapshot.status === 'running') running.add(snapshot.serverId)
      else running.delete(snapshot.serverId)
      notifyConnections()
    }
    clearMcpRuntimeListCache()
    queueRuntimeSnapshotBroadcast(snapshot)
  })

  ipcMain.handle('mcp:connected-count', (event, payload: unknown) => {
    assertTrusted(event)
    if (!payload || typeof payload !== 'object' || !('sessionId' in payload) || typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) {
      throw new Error('mcp_session_id_required')
    }
    const workspace = 'workspacePath' in payload ? payload.workspacePath : undefined
    if (workspace != null && typeof workspace !== 'string') throw new Error('mcp_workspace_path_invalid')
    const manual = connectedManagedMcpServers().filter(item => !item.workspacePath || (workspace && path.relative(item.workspacePath, workspace) === ''))
    const ids = new Set<string>()
    for (const item of [...manual, ...connectedSessionMcpServers(payload.sessionId)]) {
      // Resolve only the Host-held launch workspace. A changed or uninstalled binding cannot contribute a stale connection.
      try {
        const current = resolveHostMcpServerConfiguration(item)
        if (current.asset.enabled && (!item.manifestPath || item.manifestPath === current.manifestPath)) ids.add(item.serverId)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'mcp_host_asset_not_found') throw error
      }
    }
    return ids.size
  })

  ipcMain.handle('mcp:composer', composerMcpHandler(assertTrusted))

  ipcMain.handle('mcp:inspect-server', async (event, payload?: {
    serverId?: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
  }) => {
    assertTrusted(event)
    const binding = resolveHostMcpServerToolBinding({ serverId: normalizeServerId(payload?.serverId), workspacePath: resolveRegisteredWorkspacePath(payload?.workspacePath) })
    assertWorkspaceMcpProcessSandboxAvailable(binding)
    const result = await inspectMcpServer(binding.asset, {
      workspacePath: binding.workspacePath,
      discoverCapabilities: payload?.discoverCapabilities,
      assertCurrent: () => { if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('mcp_asset_authority_changed') },
      hostAssetProvenance: createHostMcpAssetProvenance(binding),
    })
    if (!revalidateHostMcpServerToolBinding(binding)) throw new Error('mcp_asset_authority_changed')
    return result
  })

  ipcMain.handle('mcp:start-server', async (event, payload?: {
    serverId?: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
    timeoutMs?: number
  }) => {
    assertTrusted(event)
    const binding = resolveHostBinding(payload)
    assertWorkspaceMcpProcessSandboxAvailable(binding)
    return await runMcpRuntimeMutation(() => startMcpServer(binding.asset, {
        workspacePath: binding.workspacePath,
        discoverCapabilities: payload?.discoverCapabilities,
        timeoutMs: normalizeMcpTimeout(payload?.timeoutMs),
        hostAssetProvenance: createHostMcpAssetProvenance(binding),
      }))
  })

  ipcMain.handle('mcp:stop-server', async (event, payload?: {
    serverId?: string
    workspacePath?: string | null
    runtimeInstanceId?: string
  }) => {
    assertTrusted(event)
    if (payload?.runtimeInstanceId !== undefined) {
      if (typeof payload.runtimeInstanceId !== 'string' || !payload.runtimeInstanceId) {
        throw new Error('mcp_runtime_instance_id_invalid')
      }
      const serverId = normalizeServerId(payload.serverId)
      const workspacePath = resolveRegisteredWorkspacePath(payload.workspacePath)
      // The Host owns the existing process handle. Stopping it must not depend
      // on whether the next configuration (or its new credential) can launch.
      return await runMcpRuntimeMutation(() => stopMcpServer(serverId, {
        expectedRuntimeInstanceId: payload.runtimeInstanceId,
        expectedWorkspacePath: workspacePath,
      }))
    }
    const binding = resolveHostMcpServerToolBinding({ serverId: normalizeServerId(payload?.serverId), workspacePath: resolveRegisteredWorkspacePath(payload?.workspacePath) })
    return await runMcpRuntimeMutation(() => stopMcpServer(binding.asset.id, {
      expectedFingerprint: createMcpServerRuntimeFingerprint(binding.asset, binding.workspacePath),
      expectedWorkspacePath: binding.workspacePath,
    }))
  })

  ipcMain.handle('mcp:restart-server', async (event, payload?: {
    serverId?: string
    workspacePath?: string | null
    discoverCapabilities?: boolean
    timeoutMs?: number
  }) => {
    assertTrusted(event)
    const binding = resolveHostBinding(payload)
    assertWorkspaceMcpProcessSandboxAvailable(binding)
    return await runMcpRuntimeMutation(() => restartMcpServer(binding.asset, {
      workspacePath: binding.workspacePath,
      discoverCapabilities: payload?.discoverCapabilities,
      timeoutMs: normalizeMcpTimeout(payload?.timeoutMs),
      hostAssetProvenance: createHostMcpAssetProvenance(binding),
    }))
  })

  ipcMain.handle('mcp:health-check-server', async (event, payload?: {
    serverId?: string
    workspacePath?: string | null
    timeoutMs?: number
  }) => {
    assertTrusted(event)
    const binding = resolveHostBinding(payload)
    return await runMcpRuntimeMutation(() => healthCheckMcpServer(binding.asset.id, {
      timeoutMs: normalizeMcpTimeout(payload?.timeoutMs),
      expectedFingerprint: createMcpServerRuntimeFingerprint(binding.asset, binding.workspacePath),
      currentAsset: binding.asset,
    }))
  })

  ipcMain.handle('mcp:get-server-runtime', (event, payload?: {
    serverId?: string
  }) => {
    assertTrusted(event)
    const serverId = typeof payload?.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) {
      throw new Error('serverId is required')
    }
    return getMcpServerRuntime(serverId)
  })

  ipcMain.handle('mcp:list-server-runtimes', (event) => {
    assertTrusted(event)
    return getCachedMcpServerRuntimes()
  })

  ipcMain.handle('mcp:list-trusted-runtimes', (event) => {
    assertTrusted(event)
    return listHostMcpTrustedRuntimeProjections()
  })
}
