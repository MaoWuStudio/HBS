// SPDX-License-Identifier: MPL-2.0
import { getCapabilityBroker } from '../../ai/capability-broker'
import { stopBrowserSessionAutomation } from '../../browser/browser-workbench-service'
import { invalidateSessionRuntimeAssetInventoryForSession } from '../../harness/agents/agent-runtime-assembly'
import {
  registerMainSessionRuntimeAuthorityRevoker,
  type MainSessionRuntimeAuthorityRevocationReason,
} from '../../persistence/session-runtime-authority-lifecycle'
import {
  cancelAllPendingMainHbsSessionEnvironmentWaiters,
  cancelPendingMainHbsSessionEnvironmentWaiters,
} from '../../tools/permissions/environment-attachment-store'
import {
  cancelHbsPermissionRequestHooksForSession,
  shutdownHbsPermissionRequestHookRuntime,
} from '../../tools/permissions/permission-request-hook-runtime'
import {
  clearAllMainHbsSessionWorkspaceRootSelections,
  clearMainHbsSessionWorkspaceRootSelection,
} from '../../tools/permissions/session-workspace-root-selection'
import { closeSessionMcpConnections } from '../../tools/mcp/mcp-session-connections'
import { clearAllRuntimeWebFetchSnapshots, clearRuntimeWebFetchSnapshotsForSession } from '../../tools/web-fetch/runtime-web-fetch-snapshots'
import { clearAllWorkspaceSearchSnapshots, revokeWorkspaceSearchSnapshots } from '../../tools/workspace-files/workspace-search-snapshots'
import { cleanupAbandonedGrepInputs, finishGrepInputDirectoryCleanup } from '../../tools/workspace-files/structured-search-input-directory'
import { clearRuntimeCommandUnifiedExecSessionsForSession } from '../../tools/runtime-command/runtime-command-unified-exec-session'
import { clearAttachmentDocumentCacheForSession, initializeAttachmentDocumentCache, shutdownAttachmentDocumentCache } from '../../harness/context/attachment-document-cache'

let unregisterRuntimeCacheLifecycle: (() => void) | undefined
let grepStartupCleanup: Promise<void> | undefined

function retiresSessionWorkspaceBinding(reason: MainSessionRuntimeAuthorityRevocationReason): boolean {
  return reason === 'session_deleted'
    || reason === 'sessions_deleted'
    || reason === 'session_trashed'
    || reason === 'provisional_session_aborted'
    || reason === 'chat_session_cleared'
    || reason === 'session_history_dev_reset'
    || reason === 'worktree_removed'
}

export function revokeSessionRuntimeCaches(
  sessionId: string,
  reason: MainSessionRuntimeAuthorityRevocationReason,
  archivedTurnIds?: readonly string[],
): void {
  revokeWorkspaceSearchSnapshots(sessionId, reason, archivedTurnIds)
  void clearAttachmentDocumentCacheForSession(sessionId).catch(error => console.error('[Attachment document cache] Session cleanup failed:', error))
  void closeSessionMcpConnections(sessionId).catch(error => console.error('[MCP session] Session cleanup failed:', error))
  void stopBrowserSessionAutomation(sessionId).catch(error => console.error('[Browser session] Session cleanup failed:', error))
  invalidateSessionRuntimeAssetInventoryForSession(sessionId)
  getCapabilityBroker().clearSession(sessionId)
  cancelPendingMainHbsSessionEnvironmentWaiters(sessionId)
  cancelHbsPermissionRequestHooksForSession(sessionId)
  if (retiresSessionWorkspaceBinding(reason)) {
    clearMainHbsSessionWorkspaceRootSelection(sessionId)
    if (reason !== 'worktree_removed') {
      clearRuntimeWebFetchSnapshotsForSession(sessionId)
      clearRuntimeCommandUnifiedExecSessionsForSession(sessionId)
    }
  }
}

export function initializeSessionRuntimeCacheLifecycle(): void {
  if (unregisterRuntimeCacheLifecycle) return
  grepStartupCleanup = cleanupAbandonedGrepInputs().catch(() => console.error('[Grep] Abandoned input directory cleanup failed.'))
  initializeAttachmentDocumentCache()
  unregisterRuntimeCacheLifecycle = registerMainSessionRuntimeAuthorityRevoker((revocation) => {
    revokeSessionRuntimeCaches(revocation.sessionId, revocation.reason, revocation.archivedTurnIds)
  })
}

export async function shutdownSessionRuntimeCacheLifecycle(): Promise<void> {
  unregisterRuntimeCacheLifecycle?.()
  unregisterRuntimeCacheLifecycle = undefined
  clearAllRuntimeWebFetchSnapshots()
  const searchCleanup = clearAllWorkspaceSearchSnapshots()
  shutdownSessionPermissionRuntimeState()
  await Promise.all([searchCleanup, grepStartupCleanup, finishGrepInputDirectoryCleanup(), shutdownAttachmentDocumentCache()])
}

export function shutdownSessionPermissionRuntimeState(
  run: (label: string, cleanup: () => void) => void = (_label, cleanup) => cleanup(),
): void {
  run('permission hook shutdown', shutdownHbsPermissionRequestHookRuntime)
  run('environment waiter cancellation', cancelAllPendingMainHbsSessionEnvironmentWaiters)
  run('workspace binding retirement', clearAllMainHbsSessionWorkspaceRootSelections)
}
