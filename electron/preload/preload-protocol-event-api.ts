// SPDX-License-Identifier: MPL-2.0
import type { IpcRenderer } from 'electron'

import {
  CHAT_RESPONSE_CHANNEL,
  parseRendererChatResponseEvent,
  type RendererChatResponseEvent,
} from '@shared/chat/chatTurnCommand'
import {
  parseConfigAckPayload,
  parseProtocolMessageEnvelope,
  type ConfigAckPayload,
  type ProtocolMessage,
} from '@shared/chat/workbenchMessageProtocol'

interface PreloadProtocolEventApiDependencies {
  readonly ipcRenderer: Pick<IpcRenderer, 'on' | 'removeListener'>
  readonly clearCachedInvokes: (channel: string) => void
  readonly protocolMessageChannel: string
}

/**
 * Owns the validated Main-to-Renderer event boundary. The root preload keeps
 * the sole contextBridge exposure while this factory keeps event admission,
 * cache invalidation, and listener cleanup together.
 */
export function createPreloadProtocolEventApi({
  ipcRenderer,
  clearCachedInvokes,
  protocolMessageChannel,
}: PreloadProtocolEventApiDependencies) {
  return {
    onChatResponse: (callback: (data: RendererChatResponseEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, rawEvent: unknown) => {
        const event = parseRendererChatResponseEvent(rawEvent)
        if (event) callback(event)
      }
      ipcRenderer.on(CHAT_RESPONSE_CHANNEL, handler)
      return () => ipcRenderer.removeListener(CHAT_RESPONSE_CHANNEL, handler)
    },

    onConfigAck: (callback: (data: ConfigAckPayload) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, rawData: unknown) => {
        const data = parseConfigAckPayload(rawData)
        if (data) callback(data)
      }
      ipcRenderer.on('config:ack', handler)
      return () => ipcRenderer.removeListener('config:ack', handler)
    },

    onProtocolMessage: (callback: (data: ProtocolMessage) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, rawData: unknown) => {
        const data = parseProtocolMessageEnvelope(rawData)
        if (!data) return
        invalidateProtocolMessageCaches(data, clearCachedInvokes)
        callback(data)
      }
      ipcRenderer.on(protocolMessageChannel, handler)
      return () => ipcRenderer.removeListener(protocolMessageChannel, handler)
    },
  }
}

function invalidateProtocolMessageCaches(
  data: ProtocolMessage,
  clearCachedInvokes: (channel: string) => void,
): void {
  if (data.type === 'runtime_task_notification') {
    clearCachedInvokes('runtime-task-notifications:list')
  }
  if (data.type === 'runtime_command_task_update') {
    clearCachedInvokes('runtime-command-tasks:list')
  }
  if (data.type === 'provider_neutral_command_task_update') {
    clearCachedInvokes('provider-neutral-command-tasks:list')
  }
  if (data.type === 'runtime_checkpoint_update') {
    clearCachedInvokes('chat:runtime-context-ledger')
  }
  if (data.type === 'session_index_update') {
    clearCachedInvokes('runtime-todos:get')
    clearCachedInvokes('runtime-quality-gate:get')
  }
}
