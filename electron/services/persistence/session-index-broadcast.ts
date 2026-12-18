// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow } from 'electron'
import type { SessionIndexUpdatePayload } from '@shared/chat/workbenchMessageProtocol'

import { listRendererSessionIndexByIds } from './session-index-read-model'
import { emitProtocolMessage } from '../../main/protocol-message-emitter'

export function broadcastRendererSessionIndexUpdate(input: Readonly<{
  source: string
  reason: string
  changedSessionIds: readonly string[]
}>): void {
  const changedSessionIds = [...new Set(
    input.changedSessionIds
      .map((sessionId) => sessionId.trim())
      .filter(Boolean),
  )]
  if (changedSessionIds.length === 0) return

  let payload: SessionIndexUpdatePayload
  try {
    payload = {
      type: 'session_index_update',
      reason: input.reason,
      sessions: listRendererSessionIndexByIds(changedSessionIds),
      changedSessionIds,
      messagesChanged: false,
      timestamp: Date.now(),
    }
  } catch (error) {
    console.warn(`[${input.source}] Failed to build session index update:`, error)
    return
  }

  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      emitProtocolMessage(win, payload, payload.timestamp)
    } catch (error) {
      console.warn(`[${input.source}] Failed to broadcast session index update:`, error)
    }
  }
}
