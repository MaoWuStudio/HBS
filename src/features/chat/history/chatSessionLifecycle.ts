// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { deriveChatSessionTaskDescription, deriveChatSessionTitle, isDraftSessionTitle, readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import type { NewSessionDraft } from '@/app/workbenchStoreTypes'

export { deriveChatSessionTaskDescription, deriveChatSessionTitle, isDraftSessionTitle }

export function isEmptyDraftSession(
  session: SessionInfo,
  messages: ChatMessage[] | readonly ChatMessage[] | undefined,
  localizedDraftTitle?: string,
): boolean {
  return session.messageCount === 0
    && (messages?.length ?? 0) === 0
    && isDraftSessionTitle(session.title, localizedDraftTitle)
}

export function isUnfinalizedProvisionalDraftSession(
  session: SessionInfo,
  localizedDraftTitle?: string,
): boolean {
  return session.messageCount === 0
    && Boolean(readSessionProvisionalMetadata(session))
    && isDraftSessionTitle(session.title, localizedDraftTitle)
}

export function createSessionDraftFromFirstUserMessage(input: {
  content: string
  fallbackTitle: string
  backendType?: SessionInfo['backendType']
  model?: string
  metadata?: Record<string, unknown> | null
}): NewSessionDraft {
  const title = deriveChatSessionTitle(input.content) ?? input.fallbackTitle

  return {
    title,
    status: 'active',
    backendType: input.backendType,
    model: input.model,
    taskDescription: deriveChatSessionTaskDescription(input.content),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  }
}
