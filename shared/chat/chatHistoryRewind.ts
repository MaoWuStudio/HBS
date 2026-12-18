// SPDX-License-Identifier: MPL-2.0
import type { ChatUserTurnDraftQuote } from './chatUserTurnDraft'
import type { RendererHistoryAttachment, RendererMessagePage, RendererSessionHistoryMutationWithSessionResult } from './rendererMessagePage'

export const CHAT_HISTORY_REWIND_CHANNELS = {
  begin: 'session:history-rewind:begin',
  undo: 'session:history-rewind:undo',
  read: 'session:history-rewind:read',
  archivePage: 'session:history-rewind:archive-page',
  deleteArchive: 'session:history-rewind:delete-archive',
} as const

export interface SessionHistoryRewindDraft {
  readonly messageId: string
  readonly content: string
  readonly attachments: readonly RendererHistoryAttachment[]
  /** Absent on older messages whose structured references were not persisted. */
  readonly quotes?: readonly ChatUserTurnDraftQuote[]
}

export interface SessionHistoryRewindMarker {
  readonly rewindId: string
  readonly userMessageId: string
  readonly prefixAnchorMessageId: string | null
  readonly archivedTurnCount: number
  readonly createdAt: number
  readonly status: 'pending' | 'committed'
  readonly committedMessageId?: string
}

export interface PendingSessionHistoryRewind extends SessionHistoryRewindMarker {
  readonly status: 'pending'
  readonly requestId: string
  readonly draft: SessionHistoryRewindDraft
}

export interface SessionHistoryRewindStatus {
  readonly pending: PendingSessionHistoryRewind | null
  readonly markers: readonly SessionHistoryRewindMarker[]
}

export interface BeginSessionHistoryRewindRequest {
  readonly sessionId: string
  readonly userMessageId: string
  readonly requestId: string
  readonly expectedHistoryRevision: number
}

export interface UndoSessionHistoryRewindRequest {
  readonly sessionId: string
  readonly rewindId: string
  readonly expectedHistoryRevision: number
}

export type SessionHistoryRewindErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'not_editable'
  | 'busy'
  | 'conflict'
  | 'unavailable'

export type SessionHistoryRewindResult<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{ ok: false; error: Readonly<{ code: SessionHistoryRewindErrorCode; message: string }> }>

export interface SessionHistoryRewindReadResult {
  readonly sessionId: string
  readonly historyRevision: number
  readonly rewindStatus: SessionHistoryRewindStatus
}

export interface SessionHistoryRewindMutationResult extends RendererSessionHistoryMutationWithSessionResult {
  readonly rewindStatus: SessionHistoryRewindStatus
}

export interface SessionHistoryRewindArchivePageRequest {
  readonly sessionId: string
  readonly rewindId: string
  readonly beforeMessageId?: string | null
}

export interface SessionHistoryRewindArchivePage {
  readonly sessionId: string
  readonly rewindId: string
  readonly messagePage: RendererMessagePage
}

/** Deletes one replaced ("before edit") version; the current history is not touched. */
export interface DeleteSessionHistoryRewindArchiveRequest {
  readonly sessionId: string
  readonly rewindId: string
}

export interface SessionHistoryRewindApi {
  beginSessionHistoryRewind(input: BeginSessionHistoryRewindRequest): Promise<SessionHistoryRewindResult<SessionHistoryRewindMutationResult>>
  undoSessionHistoryRewind(input: UndoSessionHistoryRewindRequest): Promise<SessionHistoryRewindResult<SessionHistoryRewindMutationResult>>
  getSessionHistoryRewindStatus(input: Readonly<{ sessionId: string }>): Promise<SessionHistoryRewindResult<SessionHistoryRewindReadResult>>
  loadSessionHistoryRewindArchivePage(input: SessionHistoryRewindArchivePageRequest): Promise<SessionHistoryRewindResult<SessionHistoryRewindArchivePage>>
  deleteSessionHistoryRewindArchive(input: DeleteSessionHistoryRewindArchiveRequest): Promise<SessionHistoryRewindResult<SessionHistoryRewindReadResult>>
}
