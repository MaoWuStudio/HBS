// SPDX-License-Identifier: MPL-2.0
import type { RendererSessionHistoryMutationWithSessionResult } from './rendererMessagePage'

export const CHAT_CONTEXT_RESET_CHANNEL = 'chat:context:reset'
export const CHAT_CONTEXT_RESET_METADATA_KEY = 'hbsContextResetV1'

/** A read model of the last explicitly discarded model-input prefix. History remains intact. */
export interface ChatContextReset {
  version: 1
  requestId: string
  checkpointId: string
  boundaryMessageId: string | null
  anchorMessageId: string | null
  boundaryHistorySequence: number
  sourceMessageCount: number
  createdAt: number
}
export interface ChatContextResetRequest {
  sessionId: string
  requestId: string
  expectedHistoryRevision: number
}
export type ChatContextResetResult =
  | { ok: true; value: RendererSessionHistoryMutationWithSessionResult & { contextReset: ChatContextReset | null; changed: boolean } }
  | { ok: false; error: { code: 'invalid_request' | 'not_found' | 'not_editable' | 'busy' | 'conflict' | 'unavailable'; message: string } }

export function readChatContextReset(value: unknown): ChatContextReset | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (item.version !== 1 || typeof item.requestId !== 'string' || !item.requestId.trim()
    || typeof item.checkpointId !== 'string' || !item.checkpointId.trim()
    || (item.boundaryMessageId !== null && (typeof item.boundaryMessageId !== 'string' || !item.boundaryMessageId.trim()))
    || (item.anchorMessageId !== null && (typeof item.anchorMessageId !== 'string' || !item.anchorMessageId.trim()))
    || !['boundaryHistorySequence', 'sourceMessageCount', 'createdAt'].every((key) => typeof item[key] === 'number' && Number.isSafeInteger(item[key]) && Number(item[key]) >= 0)) return null
  return { version: 1, requestId: item.requestId, checkpointId: item.checkpointId, boundaryMessageId: item.boundaryMessageId as string | null,
    anchorMessageId: item.anchorMessageId as string | null,
    boundaryHistorySequence: Number(item.boundaryHistorySequence), sourceMessageCount: Number(item.sourceMessageCount), createdAt: Number(item.createdAt) }
}

/** Keeps visible/exported history intact while reconstructing the current input workset. */
export function projectMessagesAfterContextReset<T extends { historySequence?: number; meta?: Record<string, unknown> }>(messages: readonly T[]): readonly T[] {
  let latest: { reset: ChatContextReset; index: number } | null = null
  messages.forEach((message, index) => {
    const reset = readChatContextReset(message.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY])
    if (reset && (!latest || reset.boundaryHistorySequence >= latest.reset.boundaryHistorySequence)) latest = { reset, index }
  })
  if (!latest) return messages
  const { reset, index: anchorIndex } = latest as { reset: ChatContextReset; index: number }
  return messages.filter((message, index) => Number.isSafeInteger(message.historySequence) ? message.historySequence! > reset.boundaryHistorySequence : index > anchorIndex)
}
