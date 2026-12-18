// SPDX-License-Identifier: MPL-2.0
import { hasExtensionAgentProfile } from '@shared/extensions/extensionAgentSession'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { isEphemeralConversationSession, isLocalTemporaryConversationSession } from '@/features/chat/context/conversationContext'
import { isLocalToolSession } from './localToolSessionMetadata'
import { isSelectionAiRunSession } from '@/features/selection-ai/selectionAiSessionMetadata'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function getSessionParentSessionId(session: SessionInfo): string | null {
  if (typeof session.parentSessionId === 'string' && session.parentSessionId.trim()) {
    return session.parentSessionId.trim()
  }
  const metadataParentSessionId = session.metadata?.parentSessionId
  return typeof metadataParentSessionId === 'string' && metadataParentSessionId.trim()
    ? metadataParentSessionId.trim()
    : null
}

export function getSessionWorkspacePath(session: SessionInfo): string | null {
  const metadata = isRecord(session.metadata) ? session.metadata : {}
  const metadataWorkContext = isRecord(metadata.workContext) ? metadata.workContext : null
  const workContext = isRecord(session.workContext) ? session.workContext : metadataWorkContext
  const workspaceBinding = isRecord(workContext?.workspaceBinding) ? workContext.workspaceBinding : null
  const projectRef = isRecord(workContext?.projectRef) ? workContext.projectRef : null
  const localToolRun = isRecord(metadata.localToolRun) ? metadata.localToolRun : null
  const localSpace = isRecord(workContext?.localSpace) ? workContext.localSpace : null
  const conversationContext = isRecord(metadata.conversationContext) ? metadata.conversationContext : null
  const conversationWorkspace = isRecord(conversationContext?.workspace) ? conversationContext.workspace : null

  return readString(metadata.preferredWorkspacePath)
    ?? readString(metadata.preferredProjectPath)
    ?? readString(metadata.workspacePath)
    ?? readString(metadata.projectPath)
    ?? readString(conversationWorkspace?.path)
    ?? readString(localToolRun?.workspacePath)
    ?? readString(session.workspacePath)
    ?? readString(workspaceBinding?.rootPath)
    ?? readString(projectRef?.rootPath)
    ?? readString(localSpace?.rootPath)
}

export function normalizeWorkspacePath(path: string | null | undefined): string {
  return path?.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() ?? ''
}

export function sessionBelongsToWorkspace(
  session: SessionInfo,
  workspacePath: string | null | undefined,
  currentSessionId?: string | null,
): boolean {
  const currentWorkspaceKey = normalizeWorkspacePath(workspacePath)
  if (!currentWorkspaceKey) {
    return true
  }
  const sessionWorkspaceKey = normalizeWorkspacePath(getSessionWorkspacePath(session))
  return !sessionWorkspaceKey || sessionWorkspaceKey === currentWorkspaceKey || session.id === currentSessionId
}

export function isInternalAgentSession(session: SessionInfo): boolean {
  if (session.sessionKind && session.sessionKind !== 'conversation') return true
  return hasExtensionAgentProfile(session.metadata) || hasSecretaryProfile(session.metadata)
    || isLocalToolSession(session)
    || isSelectionAiRunSession(session)
    || isEphemeralConversationSession(session)
    || isLocalTemporaryConversationSession(session)
}

export function isUserFacingSession(session: SessionInfo): boolean {
  return !isInternalAgentSession(session)
}

/** Private chat surfaces may present a decision without adding the contact to the engineering index. */
export function supportsConversationDecisions(session: SessionInfo): boolean {
  return session.sessionKind === 'secretary' || isUserFacingSession(session)
}
