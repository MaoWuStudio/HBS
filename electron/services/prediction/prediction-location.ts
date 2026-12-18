// SPDX-License-Identifier: MPL-2.0
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import { readWorkspaceSlotSelection } from '@shared/workspace/workspaceCollections'
import { loadConfig } from '../config/config-store'
import { resolveWorkspaceScene } from '../harness/agents/workspace-session-profile'
import { createRuntimeWorkspaceAssetLease } from '../harness/agents/runtime-asset-inventory'
import type { DbSession } from '../persistence/database/app-database'
import { predictionWorkspaceKey } from '@shared/agents/predictionPolicy'
import { resolveCurrentMainProvisionedSessionWorktreeBinding } from '../tools/permissions/session-workspace-root-selection'
import { resolveMainOwnedRegisteredWorkspace } from '../workspace/files/workspace-filesystem-authority-composition'
import { predictionLearningScope } from './instruction-prediction-store'

export function boundProfileScope(kind: 'global' | 'workspace' | 'session', workspacePath?: string | null,
  sessionId?: string | null) {
  if (kind !== 'workspace' || !workspacePath) return predictionLearningScope(kind, workspacePath, sessionId)
  const tree = sessionId && resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
  if (tree && tree.roots.length === 1 && predictionWorkspaceKey(tree.canonicalPath) === predictionWorkspaceKey(workspacePath)) {
    return predictionLearningScope('workspace', tree.canonicalPath) + ':' + tree.workspaceId
  }
  const workspace = resolveMainOwnedRegisteredWorkspace({ loadWorkspaces: () => loadConfig(['workspaces']).workspaces ?? [] },
    { folderPath: workspacePath })
  if (workspace.sessionId && workspace.sessionId !== sessionId) throw new Error('工作树归属已变化，请重新打开对应会话。')
  return predictionLearningScope('workspace', workspace.path) + ':' + workspace.id
}

/** An explicit privacy exclusion also blocks learning through the independent signal store. */
export function predictionPersistenceAllowed(metadata?: Record<string, unknown> | null) {
  const navigation = projectSessionIndexNavigationFields(metadata)
  return navigation.sessionKind === 'conversation' && !navigation.provisionalDraft
    && !isTransientWorkspacePath(navigation.workspacePath)
    && !metadata?.private && !metadata?.privacyMode && !metadata?.temporary && !metadata?.incognito
    && !metadata?.historyDisabled && metadata?.historyEnabled !== false && metadata?.predictionHistory !== false
}

/** A logical scope for preferences, learning and usage. Files still require a current host workspace lease.
 * Only a trusted settings request without a session may choose its own workspace.
 */
export function predictionLocation(row: DbSession | null, fallback?: string | null): {
  allowed: boolean
  workspacePath: string | null
} {
  const metadata = row?.metadata
  const navigation = projectSessionIndexNavigationFields(metadata, row?.messageCount)
  if (metadata && (metadata.trashKind || metadata.trashedAt != null || metadata.archivedAt != null
    || Object.hasOwn(metadata, AGENT_TASK_METADATA_KEY) || metadata.secretaryBackground || metadata.extensionBackground
    || hasSecretaryProfile(metadata) || hasExtensionAgentProfile(metadata)
    || metadata.sessionProfile === 'extension-agent' || typeof metadata.sessionProfile === 'string' && metadata.sessionProfile.startsWith('secretary-')
    || navigation.sessionKind !== 'conversation' || navigation.provisionalDraft)) {
    return { allowed: false, workspacePath: null }
  }
  const selected = row ? navigation.workspacePath : fallback?.trim()
  const workspacePath = metadata?.workspaceContext === 'disabled' || !selected || isTransientWorkspacePath(selected)
    ? null : selected
  if (metadata && (metadata.workspaceSlot !== undefined || metadata.extensionAssistantApp !== undefined)) {
    const scene = resolveWorkspaceScene(loadConfig(['appearance', 'workspaces', 'workspaceCollections']),
      metadata, workspacePath, undefined, () => {})
    // A re-installed package can provide future defaults, not the old installation's raw history.
    const slot = readWorkspaceSlotSelection(metadata.workspaceSlot)
    if (!scene || metadata.extensionAssistantApp !== undefined && scene.source.extensionId !== navigation.extensionAssistantApp?.extensionId
      || metadata.workspaceSlot !== undefined && (!slot || slot.slotId !== scene.source.slotId || slot.extensionId !== scene.source.extensionId)) {
      return { allowed: false, workspacePath: null }
    }
  }
  return { allowed: true, workspacePath }
}

/** Match the runtime assembly's registration and worktree check. Never substitute the active folder. */
export async function readPredictionWorkspaceSummary(workspacePath: string | null, sessionId: string | null, signal: AbortSignal,
  read: (workspacePath: string | null, signal: AbortSignal) => Promise<string>) {
  signal.throwIfAborted()
  if (!workspacePath) return read(null, signal)
  signal.throwIfAborted()
  let lease: ReturnType<typeof createRuntimeWorkspaceAssetLease>
  try { lease = createRuntimeWorkspaceAssetLease(workspacePath, sessionId) }
  catch { return '' }
  try {
    if (!lease.authority.isCurrent()) return ''
    const summary = await read(lease.executionContext.workspaceRoot ?? lease.workspace.path, signal)
    signal.throwIfAborted()
    if (!lease.authority.isCurrent()) throw new Error('prediction_stale')
    return summary
  } finally { lease.release() }
}
