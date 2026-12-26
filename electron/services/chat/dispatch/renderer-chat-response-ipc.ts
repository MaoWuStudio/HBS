// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import { diagnosticKey, statusFromCode } from '../../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../../harness/runtime-events/diagnostic-journal'
import { createHbsHarnessCoreTurnId } from '../../harness/sessions/harness-turn-id'

import {
  CHAT_RESPONSE_CHANNEL,
  type RendererChatResponseEvent,
} from '@shared/chat/chatTurnCommand'

/** Single typed Main-process exit for the interactive chat response stream. */
export function emitRendererChatResponse(
  win: BrowserWindow,
  event: RendererChatResponseEvent,
): void {
  if (event.type === 'error' && !/_(?:cancelled|aborted)$/u.test(event.code)) {
    const messageId = event.messageId ?? event.continuationMessageId
    recordDiagnostic({ kind: 'chat_error', state: 'failed', code: event.recoveryPolicy?.kind ?? event.code,
      httpStatus: statusFromCode(event.code), session: diagnosticKey(event.sessionId),
      turn: messageId?.trim() ? diagnosticKey(event.sessionId, createHbsHarnessCoreTurnId(messageId)) : undefined })
  }
  win.webContents.send(CHAT_RESPONSE_CHANNEL, event)
}
