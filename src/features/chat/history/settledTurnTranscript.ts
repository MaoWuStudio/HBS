// SPDX-License-Identifier: MPL-2.0
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { MessageHistoryPageState } from '@/app/workbenchStoreTypes'
import { loadRendererMessagePageCoalesced, type RendererMessagePageLoader } from '@/features/sessions/sessionMessagePageRequests'
import { useWorkbenchStore } from '@/store'

interface LiveTranscript {
  sessionId: string | null
  messages: readonly ChatMessage[]
  history?: MessageHistoryPageState
}

interface SettledTurn {
  sessionId: string
  revision: number
  terminalId: string
  hasOlder: boolean
  /** While reading missing pages, keep the already displayed streaming rows. */
  pending: boolean
  rows: readonly ChatMessage[]
}

export function lastTranscriptUserIndex(messages: readonly ChatMessage[]): number {
  let index = messages.length - 1
  while (index >= 0 && messages[index]!.role !== 'user') index--
  return index
}

/** A terminal receipt carries only the latest page. Join it to the last already
 * displayed durable row of this turn before replacing its streaming projection. */
async function readSettledTurnGap(
  loader: RendererMessagePageLoader,
  sessionId: string,
  revision: number,
  first: ChatMessage,
  anchor: ChatMessage,
  isCurrent: () => boolean,
): Promise<{ rows: ChatMessage[]; hasOlder: boolean } | undefined> {
  const pages: ChatMessage[][] = []
  let before = first
  while (isCurrent()) {
    const page = await loadRendererMessagePageCoalesced(loader, { sessionId, beforeMessageId: before.id, limit: RENDERER_MESSAGE_PAGE_SIZE })
    const oldest = page.messages[0]
    if (!isCurrent() || page.historyRevision !== revision || !oldest || oldest.historySequence === undefined
      || before.historySequence === undefined || oldest.historySequence >= before.historySequence) return
    const index = page.messages.findIndex(row => row.id === anchor.id)
    if (index >= 0) {
      pages.push(page.messages.slice(index))
      return { rows: pages.reverse().flat(), hasOlder: index > 0 || page.hasMore }
    }
    if (!page.hasMore || page.messages.some(row => row.role === 'user')
      || (anchor.historySequence !== undefined && oldest.historySequence <= anchor.historySequence)) return
    pages.push(page.messages)
    before = oldest
  }
}

/** Keep the just-viewed turn attached to its user until the next turn or an
 * explicit history navigation. Only the bounded durable tail lives in the Store. */
export function useSettledTurnTranscript(input: LiveTranscript, loader: RendererMessagePageLoader | undefined, retainedCount: number) {
  const previous = useRef<LiveTranscript | undefined>(undefined)
  const latest = useRef(input)
  latest.current = input
  const generation = useRef(0)
  const [turn, setTurn] = useState<SettledTurn | null>(null)
  const release = useCallback(() => {
    generation.current++
    setTurn(null)
  }, [])
  useLayoutEffect(() => {
    previous.current = undefined
    release()
    return () => { generation.current++ }
  }, [loader, input.sessionId, release])
  useLayoutEffect(() => {
    const prior = previous.current
    previous.current = input
    const { sessionId, messages, history } = input
    const revision = history?.historyRevision
    const terminal = messages.at(-1)
    const live = prior?.messages.at(-1)
    if (!loader || !sessionId || !history || revision === undefined || !prior || prior.sessionId !== sessionId || !live
      || live.role !== 'assistant' || live.historySequence !== undefined
      || terminal?.id !== live.id || terminal.historySequence === undefined) return
    const userIndex = lastTranscriptUserIndex(prior.messages)
    if (userIndex < 0) return
    const user = prior.messages[userIndex]!
    const firstIndex = messages.findIndex(row => history.latestPageStartId
      ? row.id === history.latestPageStartId : row.historySequence === history.firstHistorySequence)
    const first = messages[firstIndex]
    let anchorIndex = prior.messages.length - 2
    while (anchorIndex > userIndex && prior.messages[anchorIndex]!.historySequence === undefined) anchorIndex--
    const anchor = prior.messages[anchorIndex]!
    const missing = (history.hasMore || history.latestPageStartId !== undefined) && first && first.role !== 'user'
      && !messages.slice(firstIndex).some(row => row.id === user.id || row.id === anchor.id)
    const settledUserIndex = lastTranscriptUserIndex(messages)
    if (!missing && (settledUserIndex < 0 || messages.length - settledUserIndex <= retainedCount)) return

    const token = ++generation.current
    const isCurrent = () => generation.current === token && latest.current.sessionId === sessionId
      && latest.current.history?.historyRevision === revision && latest.current.messages.at(-1)?.id === terminal.id
    const view = { sessionId, revision, terminalId: terminal.id }
    const install = (rows: ChatMessage[], hasOlder: boolean) => {
      if (!isCurrent()) return
      const state = useWorkbenchStore.getState()
      const current = state.currentSessionId === sessionId ? state.messages : state.messagesBySession[sessionId]
      const cut = Math.max(0, rows.length - retainedCount)
      const tail = rows.slice(cut)
      const sameTail = current?.length === tail.length && current.every((row, index) => row.id === tail[index]!.id)
      if (state.messageHistoryBySession[sessionId]?.historyRevision !== revision
        || (current !== latest.current.messages && !sameTail)) { setTurn(null); return }
      setTurn(cut ? { ...view, pending: false, rows, hasOlder } : null)
      if (sameTail && current !== latest.current.messages) return
      state.setMessagesForSession(sessionId, tail, { ...history, hasMore: hasOlder || cut > 0, loading: false,
        oldestMessageId: tail[0]!.id, firstHistorySequence: tail[0]!.historySequence ?? null })
    }
    if (!missing) {
      install([...messages], history.hasMore)
      return
    }
    setTurn({ ...view, pending: true, rows: prior.messages, hasOlder: prior.history?.hasMore === true })
    // A merged receipt may have an older user row followed immediately by the
    // last page. Keep the real page cursor usable even if the gap read fails.
    const state = useWorkbenchStore.getState()
    const stored = state.currentSessionId === sessionId ? state.messages : state.messagesBySession[sessionId]
    if (firstIndex > 0 && stored === messages) {
      state.setMessagesForSession(sessionId, messages.slice(firstIndex), { ...history, hasMore: true,
        oldestMessageId: first.id, firstHistorySequence: first.historySequence })
    }
    void readSettledTurnGap(loader, sessionId, revision, first, anchor, isCurrent).then(gap => {
      if (!isCurrent()) return
      const current = latest.current.messages
      const start = current.findIndex(row => row.id === first.id)
      if (!gap || start < 0) { setTurn(null); return }
      const prefix = prior.messages.slice(0, anchorIndex)
      install([...prefix, ...gap.rows, ...current.slice(start)], prefix.length ? prior.history?.hasMore === true : gap.hasOlder)
    }).catch(() => { if (isCurrent()) setTurn(null) })
  }, [input.sessionId, input.messages, input.history, loader, retainedCount])

  const active = turn && loader && turn.sessionId === input.sessionId && turn.revision === input.history?.historyRevision
    && turn.terminalId === input.messages.at(-1)?.id ? turn : null
  useLayoutEffect(() => { if (turn && !active) release() }, [active, release, turn])
  const messages = useMemo(() => {
    if (!active) return input.messages
    if (active.pending) return active.rows
    const latestRows = new Map(input.messages.map(row => [row.id, row]))
    return active.rows.map(row => latestRows.get(row.id) ?? row)
  }, [active, input.messages])
  return { messages, hasOlder: active?.hasOlder, settling: active?.pending === true }
}
