// SPDX-License-Identifier: MPL-2.0
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { MessageHistoryPageState } from '@/app/workbenchStoreTypes'
import { useWorkbenchStore } from '@/store'

interface SessionMessageSnapshot {
  readonly messages: readonly ChatMessage[]
  readonly history: MessageHistoryPageState | undefined
}
const EMPTY: SessionMessageSnapshot = { messages: [], history: undefined }
const subscribe = (listener: () => void) => useWorkbenchStore.subscribe(listener)
const idleSubscribe = () => () => {}
const emptySnapshot = () => EMPTY

/** Parking a view preserves its displayed history, while the Store continues
 * receiving execution facts. Revealing it reads the latest snapshot directly. */
export function useSessionMessageSnapshot(sessionId: string | null, visible: boolean, supplied?: readonly ChatMessage[]): SessionMessageSnapshot {
  const displayed = useRef<{ sessionId: string | null; snapshot: SessionMessageSnapshot } | undefined>(undefined)
  const read = useMemo(() => {
    let cached = EMPTY
    return () => {
      const state = useWorkbenchStore.getState()
      const messages = supplied ?? (sessionId === state.currentSessionId ? state.messages : sessionId ? state.messagesBySession[sessionId] ?? EMPTY.messages : EMPTY.messages)
      const history = sessionId ? state.messageHistoryBySession[sessionId] : undefined
      if (cached.messages !== messages || cached.history !== history) cached = { messages, history }
      return cached
    }
  }, [sessionId, supplied])
  const retained = displayed.current?.sessionId === sessionId ? displayed.current.snapshot : EMPTY
  const readRetained = useCallback(() => retained, [retained])
  const snapshot = useSyncExternalStore(visible ? subscribe : idleSubscribe, visible ? read : readRetained, emptySnapshot)
  useLayoutEffect(() => { displayed.current = { sessionId, snapshot } }, [sessionId, snapshot])
  return snapshot
}
