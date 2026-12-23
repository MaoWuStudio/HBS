// SPDX-License-Identifier: MPL-2.0
export const PROVISIONAL_SESSION_METADATA_KEY = 'rendererProvisionalSessionV1' as const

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

export interface ProvisionalSessionMetadata {
  readonly schemaVersion: 1
  readonly kind: 'empty_chat_draft'
  readonly ownerToken: string
  readonly createdAt: number
}

export interface AbortProvisionalSessionInput {
  readonly sessionId: string
  readonly ownerToken: string
}

export interface FinalizeDraftSessionInput {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: number
  readonly metadata: Record<string, unknown> | null
}

export type AbortProvisionalSessionResult = Readonly<{
  aborted: boolean
  reason: 'aborted' | 'missing' | 'token_mismatch' | 'adopted'
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function readProvisionalSessionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): ProvisionalSessionMetadata | null {
  const value = metadata?.[PROVISIONAL_SESSION_METADATA_KEY]
  if (!isRecord(value)) return null
  if (
    value.schemaVersion !== 1
    || value.kind !== 'empty_chat_draft'
    || typeof value.ownerToken !== 'string'
    || !value.ownerToken.trim()
    || typeof value.createdAt !== 'number'
    || !Number.isFinite(value.createdAt)
  ) {
    return null
  }
  return {
    schemaVersion: 1,
    kind: 'empty_chat_draft',
    ownerToken: value.ownerToken,
    createdAt: value.createdAt,
  }
}

/** A draft exists only while both the index and any loaded history are empty. */
export function readSessionProvisionalMetadata(
  session:
    | Readonly<{
        messageCount: number
        provisionalDraft?: ProvisionalSessionMetadata
        metadata?: Record<string, unknown> | null
      }>
    | null
    | undefined,
  loadedMessageCount = 0,
): ProvisionalSessionMetadata | null {
  if (!session || session.messageCount !== 0 || loadedMessageCount > 0) return null
  if (session.provisionalDraft) return session.provisionalDraft
  return readProvisionalSessionMetadata(session.metadata)
}

export function stripProvisionalSessionMetadata(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata) return null
  const next = { ...metadata }
  delete next[PROVISIONAL_SESSION_METADATA_KEY]
  return Object.keys(next).length > 0 ? next : null
}
