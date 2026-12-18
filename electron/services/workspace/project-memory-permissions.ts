// SPDX-License-Identifier: MPL-2.0
import type { HbsMainWorkspaceBinding } from '../tools/permissions/main-workspace-binding'
import { loadConfig } from '../config/config-store'
import { issueChatHostWorkspaceExecutionContext } from '../chat/dispatch/chat-workspace-execution-context'
import { resolveSessionPermissionProfileSelection } from '../tools/permissions/session-permission-profile-state'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../tools/permissions/trusted-permission-profile-catalog-host'
import { captureHbsSessionSecurityInstanceSnapshot } from '../tools/permissions/session-security-instance'
import { readMainHbsSessionEnvironmentAttachments } from '../tools/permissions/environment-attachment-store'
import { createHbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import { createHbsTurnFilesystemExecutionContext } from '../tools/permissions/turn-filesystem-context'
import { releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'

/** Read-only context assembly; never persists or exports a writable permission state. */
export function createProjectMemoryReadContext(binding: Readonly<HbsMainWorkspaceBinding>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const config = loadConfig()
  const catalog = getHbsTrustedPermissionProfileCatalogHostState()
  if (catalog.status !== 'ready') throw new Error(catalog.unavailableReasonCode)
  const selection = resolveSessionPermissionProfileSelection(binding.sessionId, {
    catalogSnapshot: catalog.snapshot, workspaceBinding: binding,
    defaultModeId: config.newSessionPermissionMode, defaultProfileId: config.newSessionPermissionProfileId,
    defaultApprovalPolicy: config.newSessionApprovalPolicy, defaultApprovalReviewer: config.newSessionApprovalReviewer,
  })
  if (selection.status !== 'ready') throw new Error(selection.reasonCode)
  const security = captureHbsSessionSecurityInstanceSnapshot(binding.sessionId)
  if (security.status !== 'ready') throw new Error(security.reasonCode)
  const attachments = readMainHbsSessionEnvironmentAttachments(binding.sessionId)
  if (attachments.status !== 'ready') throw new Error(attachments.reasonCode)
  const permissions = createHbsTurnPermissionState({
    sessionId: binding.sessionId, turnId: 'project-memory-context-read', workspaceBinding: binding,
    // There is no tool approval round to bind here. Only filesystem read checks
    // are consumed below; the actual profile/environment/session identity stay intact.
    selection: { ...selection.selection, approvalReviewer: 'user', approvalPolicy: 'never', granularApprovalPolicy: undefined },
    sessionSecurityInstance: security.snapshot, catalogSnapshot: catalog.snapshot,
    environmentSelection: attachments.selections[0],
  })
  if (permissions.status !== 'ready') throw new Error(permissions.reasonCode)
  const source = issueChatHostWorkspaceExecutionContext({ binding, folderPath: binding.canonicalPath, accessMode: 'read-only',
    sessionId: binding.sessionId, loadWorkspaces: () => loadConfig(['workspaces']).workspaces ?? [] })
  try {
    const context = createHbsTurnFilesystemExecutionContext({ source, permissionState: permissions.state, write: false, signal })
    return { context, release: () => { releaseMainWorkspaceToolExecutionContext(context); releaseMainWorkspaceToolExecutionContext(source) } }
  } catch (error) { releaseMainWorkspaceToolExecutionContext(source); throw error }
}
