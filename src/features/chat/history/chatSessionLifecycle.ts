// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import type { NewSessionDraft } from '@/app/workbenchStoreTypes'

const BUILTIN_DRAFT_TITLES = new Set(['', 'New Chat', '新对话'])

/** Derived session metadata; the canonical user turn keeps the full text. */
export function deriveChatSessionTaskDescription(content: string): string {
  let summary = ''
  for (const character of content.trim()) {
    if (summary.length + character.length > 80) break
    summary += character
  }
  return summary
}

export function deriveChatSessionTitle(content: string | undefined): string | null {
  const normalized = (content ?? '').trim()
  if (!normalized) return null
  return normalized.slice(0, 40) + (normalized.length > 40 ? '...' : '')
}

export function isDraftSessionTitle(title: string | undefined, localizedDraftTitle?: string): boolean {
  const normalized = (title ?? '').trim()
  if (localizedDraftTitle && normalized === localizedDraftTitle.trim()) {
    return true
  }
  return BUILTIN_DRAFT_TITLES.has(normalized)
}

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
