// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from './workbenchMessageProtocol'
import { readSessionExtensionAssistantApp } from '../extensions/extensionAssistantApp'
import { readSessionProvisionalMetadata } from './provisionalSessionLifecycle'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function projectSessionIndexNavigationFields(
  metadata: Record<string, unknown> | null | undefined,
  messageCount = 0,
): Pick<SessionInfo, 'sessionKind' | 'workspacePath' | 'workspaceCollectionId' | 'extensionAssistantApp' | 'pinned' | 'provisionalDraft'> {
  const conversationContext = isRecord(metadata?.conversationContext)
    ? metadata.conversationContext
    : null
  const lifecycle = isRecord(conversationContext?.lifecycle)
    ? conversationContext.lifecycle
    : null
  const sessionKind: SessionInfo['sessionKind'] = isRecord(metadata?.selectionAiRun)
    ? 'selection_ai'
    : metadata?.localToolSession === true || isRecord(metadata?.localToolRun)
      ? 'local_tool'
      : lifecycle?.kind === 'ephemeral'
        ? 'ephemeral'
        : conversationContext?.interactionKind === 'local-temporary'
          || conversationContext?.channel === 'document.selection'
          || conversationContext?.channel === 'plan.selection'
          ? 'local_temporary'
          : 'conversation'

  const workContext = isRecord(metadata?.workContext) ? metadata.workContext : null
  const workspaceBinding = isRecord(workContext?.workspaceBinding)
    ? workContext.workspaceBinding
    : null
  const projectRef = isRecord(workContext?.projectRef) ? workContext.projectRef : null
  const localSpace = isRecord(workContext?.localSpace) ? workContext.localSpace : null
  const conversationWorkspace = isRecord(conversationContext?.workspace)
    ? conversationContext.workspace
    : null
  const localToolRun = isRecord(metadata?.localToolRun) ? metadata.localToolRun : null
  const workspacePath = nonEmptyString(metadata?.preferredWorkspacePath)
    ?? nonEmptyString(metadata?.preferredProjectPath)
    ?? nonEmptyString(metadata?.workspacePath)
    ?? nonEmptyString(metadata?.projectPath)
    ?? nonEmptyString(conversationWorkspace?.path)
    ?? nonEmptyString(localToolRun?.workspacePath)
    ?? nonEmptyString(workspaceBinding?.rootPath)
    ?? nonEmptyString(projectRef?.rootPath)
    ?? nonEmptyString(localSpace?.rootPath)
  const provisionalDraft = readSessionProvisionalMetadata({ metadata, messageCount })
  const extensionAssistantApp = readSessionExtensionAssistantApp(metadata)

  return {
    sessionKind,
    ...(nonEmptyString(metadata?.preferredWorkspaceCollectionId)
      ? { workspaceCollectionId: nonEmptyString(metadata?.preferredWorkspaceCollectionId) } : {}),
    ...(extensionAssistantApp ? { extensionAssistantApp } : {}),
    ...(typeof metadata?.pinned === 'boolean' ? { pinned: metadata.pinned } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(provisionalDraft ? { provisionalDraft } : {}),
  }
}

/**
 * Drops fields whose complete value is owned by the selected-session hydration
 * path. The remaining object is sufficient for navigation, grouping and search.
 */
export function compactRendererSessionIndexEntry(session: SessionInfo): SessionInfo {
  const {
    metadata: _metadata,
    agentConfig: _agentConfig,
    provisionalDraft: _provisionalDraft,
    ...compact
  } = session
  const projected = session.metadata !== undefined
    ? projectSessionIndexNavigationFields(session.metadata, session.messageCount)
    : undefined
  const nextProvisional = readSessionProvisionalMetadata(session)
  return {
    ...compact,
    ...(projected ?? {}),
    ...(nextProvisional ? { provisionalDraft: nextProvisional } : {}),
    ...(session.sessionKind === 'agent_task' || session.sessionKind === 'secretary' ? { sessionKind: session.sessionKind } : {}),
  }
}
