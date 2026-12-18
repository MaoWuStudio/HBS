// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  CHAT_HISTORY_REWIND_CHANNELS,
  type BeginSessionHistoryRewindRequest,
  type DeleteSessionHistoryRewindArchiveRequest,
  type SessionHistoryRewindArchivePageRequest,
  type SessionHistoryRewindMutationResult,
  type SessionHistoryRewindResult,
  type UndoSessionHistoryRewindRequest,
} from '@shared/chat/chatHistoryRewind'
import {
  beginSessionHistoryRewind,
  deleteSessionHistoryRewindArchive,
  getSessionHistoryRewindStatus,
  loadSessionHistoryRewindArchivePage,
  undoSessionHistoryRewind,
} from '../../../services/persistence/database/session-history-rewind'
import { SessionHistoryRewindError } from '../../../services/persistence/database/session-history-rewind-state'
import { publishSessionHistoryRewindCommit } from '../../../services/chat/history/publish-rewind-commit'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../../runtime/host-pinned-app-trust'

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SessionHistoryRewindError('invalid_request', 'A session history rewind request must be an object.')
  }
  return value as Record<string, unknown>
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SessionHistoryRewindError('invalid_request', `${field} must be a non-empty identifier.`)
  }
  return value.trim()
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SessionHistoryRewindError('invalid_request', 'expectedHistoryRevision must be a non-negative safe integer.')
  }
  return value
}

function beginRequest(payload: unknown): BeginSessionHistoryRewindRequest {
  const input = record(payload)
  return {
    sessionId: identifier(input.sessionId, 'sessionId'),
    userMessageId: identifier(input.userMessageId, 'userMessageId'),
    requestId: identifier(input.requestId, 'requestId'),
    expectedHistoryRevision: revision(input.expectedHistoryRevision),
  }
}

function undoRequest(payload: unknown): UndoSessionHistoryRewindRequest {
  const input = record(payload)
  return {
    sessionId: identifier(input.sessionId, 'sessionId'),
    rewindId: identifier(input.rewindId, 'rewindId'),
    expectedHistoryRevision: revision(input.expectedHistoryRevision),
  }
}

function archiveRequest(payload: unknown): SessionHistoryRewindArchivePageRequest {
  const input = record(payload)
  return {
    sessionId: identifier(input.sessionId, 'sessionId'),
    rewindId: identifier(input.rewindId, 'rewindId'),
    ...(input.beforeMessageId === undefined ? {} : {
      beforeMessageId: input.beforeMessageId === null ? null : identifier(input.beforeMessageId, 'beforeMessageId'),
    }),
  }
}

function deleteArchiveRequest(payload: unknown): DeleteSessionHistoryRewindArchiveRequest {
  const input = record(payload)
  return { sessionId: identifier(input.sessionId, 'sessionId'), rewindId: identifier(input.rewindId, 'rewindId') }
}

/** Emits a committed history rewrite; edit-and-send commits it from the queue owner rather than an IPC call. */
function failure(cause: unknown): Extract<SessionHistoryRewindResult<never>, { ok: false }> {
  if (cause instanceof SessionHistoryRewindError) {
    return { ok: false, error: { code: cause.code, message: cause.message } }
  }
  console.error('[HistoryRewind] Host operation failed:', cause)
  return { ok: false, error: { code: 'unavailable', message: 'The history operation could not be completed. Existing history has been retained.' } }
}

export function registerSessionHistoryRewindHandlers(
  windowGetter: () => BrowserWindow | null,
  location: HostPinnedAppLocation,
): void {
  const publish = (
    event: IpcMainInvokeEvent,
    source: 'chat_history_rewind' | 'chat_history_rewind_undo',
    value: SessionHistoryRewindMutationResult,
  ) => {
    // Publication is best effort after commit. The returned snapshot still lets
    // the caller reconcile a successful mutation if the event transport closes.
    try {
      assertHostPinnedMainFrame(event, windowGetter, location)
      publishSessionHistoryRewindCommit(windowGetter(), source, value)
    } catch (cause) {
      console.warn('[HistoryRewind] Committed history event could not be published:', cause)
    }
  }
  const register = <T>(channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => T) => {
    ipcMain.handle(channel, (event, payload: unknown): SessionHistoryRewindResult<T> => {
      assertHostPinnedMainFrame(event, windowGetter, location)
      try { return { ok: true, value: operation(event, payload) } }
      catch (cause) { return failure(cause) }
    })
  }

  // The persistence owner holds the session operation lease and the SQLite
  // transaction. IPC neither re-acquires that lease nor reconstructs history.
  register(CHAT_HISTORY_REWIND_CHANNELS.begin, (event, payload) => {
    const value = beginSessionHistoryRewind(beginRequest(payload))
    publish(event, 'chat_history_rewind', value)
    return value
  })
  register(CHAT_HISTORY_REWIND_CHANNELS.undo, (event, payload) => {
    const value = undoSessionHistoryRewind(undoRequest(payload))
    publish(event, 'chat_history_rewind_undo', value)
    return value
  })
  register(CHAT_HISTORY_REWIND_CHANNELS.read, (_event, payload) => (
    getSessionHistoryRewindStatus(identifier(record(payload).sessionId, 'sessionId'))
  ))
  register(CHAT_HISTORY_REWIND_CHANNELS.archivePage, (_event, payload) => (
    loadSessionHistoryRewindArchivePage(archiveRequest(payload))
  ))
  register(CHAT_HISTORY_REWIND_CHANNELS.deleteArchive, (_event, payload) => (
    deleteSessionHistoryRewindArchive(deleteArchiveRequest(payload))
  ))
}
