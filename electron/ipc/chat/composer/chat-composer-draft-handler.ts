// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { CHAT_COMPOSER_DRAFT_ACTIVE_SESSIONS_CHANNEL, CHAT_COMPOSER_DRAFT_CHANNEL, parseComposerDraftRequest, type ComposerDraftResult } from '@shared/chat/chatComposerDraft'
import { getDb, getMessagesByIds } from '../../../services/persistence/database/app-database'
import { ChatComposerDraftStore } from '../../../services/persistence/database/chat-composer-draft-store'
import { ChatTurnControlStore } from '../../../services/persistence/database/chat-turn-control-store'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../../runtime/host-pinned-app-trust'
import { notifySessionComposerDraftChanged } from '../../../services/chat/dispatch/session-inbox-wake-arbiter'

export function registerChatComposerDraftHandler(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation): void {
  const queue = new ChatTurnControlStore(getDb)
  const store = new ChatComposerDraftStore(
    getDb,
    (sessionId, requestId, messageId) => {
      // Failed receipt inspection is an unknown submission, never proof that
      // the editable draft can be cleared or a reason to discard its contents.
      try {
        const document = queue.read(sessionId)
        return document.queue.some(item => item.id === requestId && item.send.userTurn.messageId === messageId)
          || document.receipts.some(receipt => receipt.id === requestId && receipt.messageId === messageId && receipt.status === 'accepted')
          || getMessagesByIds(sessionId, [messageId]).some(message => message.role === 'user')
      } catch { return false }
    },
    (sessionId, messageId) => {
      try {
        const db = getDb()
        if (!db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) return undefined
        if (getMessagesByIds(sessionId, [messageId]).some(message => message.role === 'user')) {
          return { existsInMessages: true }
        }
        let committedReplacementText: string | null = null
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_history_rewinds'").get()) {
          const rewind = db.prepare(
            "SELECT committed_message_id FROM session_history_rewinds WHERE session_id = ? AND boundary_message_id = ? AND status = 'committed' ORDER BY committed_at DESC LIMIT 1",
          ).get(sessionId, messageId) as { committed_message_id: string | null } | undefined
          if (rewind?.committed_message_id) {
            const committed = getMessagesByIds(sessionId, [rewind.committed_message_id]).find(message => message.role === 'user')
            committedReplacementText = committed?.content ?? null
          }
        }
        return { existsInMessages: false, committedReplacementText }
      } catch {
        return undefined
      }
    },
  )
  ipcMain.handle(CHAT_COMPOSER_DRAFT_ACTIVE_SESSIONS_CHANNEL, (event): string[] => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    try { return store.listActiveSessionIds() } catch { return [] }
  })
  ipcMain.handle(CHAT_COMPOSER_DRAFT_CHANNEL, (event, raw: unknown): ComposerDraftResult => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const request = parseComposerDraftRequest(raw)
    if (!request) return { ok: false, error: 'composer_draft_invalid_request' }
    try {
      const outcome = store.request(request)
      if (
        outcome.ok
        && (request.type === 'write' || request.type === 'bind')
        && request.key.sessionId
      ) {
        notifySessionComposerDraftChanged(request.key.sessionId)
      }
      return outcome
    }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'composer_draft_unavailable' } }
  })
}
