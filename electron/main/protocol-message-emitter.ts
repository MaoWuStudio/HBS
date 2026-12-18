// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import type { MessageType } from '@shared/chat/workbenchMessageProtocol'

/**
 * The single Main-to-Renderer transport for legacy protocol messages.
 * The generic constraint keeps extension fields while requiring every emitted
 * message type to be registered in the shared protocol contract.
 */
export function emitProtocolMessage<Message extends Readonly<{ type: MessageType }>>(
  win: BrowserWindow,
  message: Message,
  timestamp = Date.now(),
): void {
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return
  if (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed()) return
  win.webContents.send('bridge:message', {
    ...message,
    timestamp,
  })
}
