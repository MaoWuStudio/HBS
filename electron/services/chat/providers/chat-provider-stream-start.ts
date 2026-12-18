// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'

import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import { emitProtocolMessage } from '../dispatch/chat-dispatch-support'

/** Emits at most once, and only after dispatch has yielded its first chunk. */
export function createNativeProviderStreamStartEmitter(input: Readonly<{
  win: BrowserWindow | null
  params: DispatchChatParams
  responseRoutingMeta: Readonly<Record<string, unknown>>
}>) {
  let emitted = false
  return () => {
    if (
      emitted
      || !input.win
      || input.params.emitResponses === false
      || input.params.backendType !== 'native_agent'
      || input.params.continuation?.messageId
    ) return false
    emitted = true
    emitProtocolMessage(input.win, {
      type: 'stream_start',
      sessionId: input.params.sessionId,
      ...input.responseRoutingMeta,
      provider: input.params.apiProvider,
    })
    return true
  }
}
