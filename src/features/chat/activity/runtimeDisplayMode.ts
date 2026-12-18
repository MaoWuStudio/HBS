// SPDX-License-Identifier: MPL-2.0

import { isRecord } from '@/features/chat/message-list/toolCallPresentation'

export type RuntimeDisplayMode = 'debug' | 'product'

export const CHAT_RUNTIME_DISPLAY_STORAGE_KEY = 'hongbaoshu.chat.runtimeDisplayMode'

export function getSessionMetadataRecord(session: unknown): Record<string, unknown> {
  if (!isRecord(session)) {
    return {}
  }
  return isRecord(session.metadata) ? session.metadata : {}
}

export function resolveRuntimeDisplayMode(currentSession: unknown): RuntimeDisplayMode {
  if (typeof window !== 'undefined') {
    const stored = window.localStorage.getItem(CHAT_RUNTIME_DISPLAY_STORAGE_KEY)
    if (stored === 'debug' || stored === 'product') {
      return stored
    }
  }

  if (!currentSession) {
    return 'product'
  }

  const metadata = getSessionMetadataRecord(currentSession)
  if (metadata.chatRuntimeDisplayMode === 'debug' || metadata.debugRuntime === true) {
    return 'debug'
  }
  if (metadata.chatRuntimeDisplayMode === 'product') {
    return 'product'
  }
  return 'product'
}
