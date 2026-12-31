// SPDX-License-Identifier: MPL-2.0
import { useWorkbenchStore } from '@/store'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'
import { mergeAuthoritativeSessionHistoryPageMessages } from './sessionRecoveryProjection'

const MAX_AUTHORITATIVE_HISTORY_GAP_BRIDGE = 256

const inFlightSessionSyncs = new Map<string, Promise<void>>()
const queuedSessionSyncs = new Set<string>()

async function performSyncAuthoritativeSessionHistory(sessionId: string): Promise<void> {
  if (!sessionId || typeof window === 'undefined') return
  if (typeof window.workbench?.loadMessagePage === 'function') {
    const page = await window.workbench.loadMessagePage({ sessionId })
    const initial = useWorkbenchStore.getState()
    const existing = initial.currentSessionId === sessionId ? initial.messages : initial.messagesBySession[sessionId] ?? []
    const last = existing.reduce((seq, row) => row.isComplete ? Math.max(seq, row.historySequence ?? 0) : seq, 0)
    let range = page
    let gap = (page.firstHistorySequence ?? 0) - last - 1
    // Use the Host's stable message cursor, and validate sequence continuity on every hop.
    while (last && gap > 0 && gap <= MAX_AUTHORITATIVE_HISTORY_GAP_BRIDGE && range.hasMore && range.messages[0]) {
      const older = await window.workbench.loadMessagePage({ sessionId, beforeMessageId: range.messages[0].id })
        .catch(() => undefined)
      if (!older?.firstHistorySequence || !older.messages.length || older.historyRevision !== page.historyRevision
        || older.lastHistorySequence !== (range.firstHistorySequence ?? 0) - 1
        || older.firstHistorySequence + older.messages.length - 1 !== older.lastHistorySequence
        || older.messages.some((row, i) => row.historySequence !== older.firstHistorySequence! + i)) break
      range = { ...page, messages: [...older.messages, ...range.messages], firstHistorySequence: older.firstHistorySequence, hasMore: older.hasMore }
      gap = older.firstHistorySequence - last - 1
    }
    const latest = useWorkbenchStore.getState()
    const history = latest.messageHistoryBySession[sessionId]
    if ((history?.historyRevision ?? -1) <= page.historyRevision) {
      const current = latest.currentSessionId === sessionId
        ? latest.messages
        : latest.messagesBySession[sessionId] ?? []
      const combined = mergeAuthoritativeSessionHistoryPageMessages(current, range.messages, range)
      const contiguous = combined.every((row, index) => index === 0 ||
        row.historySequence === (combined[index - 1]?.historySequence ?? 0) + 1)
      const authoritative = contiguous && gap <= 0 ? range : page
      const merged = contiguous && gap <= 0 ? combined : [...page.messages]
      const retainedPrefix = history && merged.length > authoritative.messages.length && current[0]?.id === merged[0]?.id
      latest.setMessagesForSession(sessionId, merged, {
        ...workbenchStorePersistence.createMessageHistoryPageState(
          merged,
          retainedPrefix ? history.hasMore : authoritative.hasMore,
          authoritative,
        ),
        firstHistorySequence: merged[0]?.historySequence ?? page.firstHistorySequence,
      })
    }
  }
  if (typeof window.workbench?.listSessions === 'function') {
    const sessions = await window.workbench.listSessions()
    useWorkbenchStore.getState().mergeSessionIndex(sessions)
  }
}

export async function syncAuthoritativeSessionHistory(sessionId: string): Promise<void> {
  if (!sessionId || typeof window === 'undefined') return
  const existing = inFlightSessionSyncs.get(sessionId)
  if (existing) {
    queuedSessionSyncs.add(sessionId)
    return existing
  }
  let run: Promise<void> | undefined
  run = (async () => {
    try {
      do {
        queuedSessionSyncs.delete(sessionId)
        await performSyncAuthoritativeSessionHistory(sessionId)
      } while (queuedSessionSyncs.has(sessionId))
    } finally {
      if (inFlightSessionSyncs.get(sessionId) === run) {
        inFlightSessionSyncs.delete(sessionId)
      }
    }
  })()
  inFlightSessionSyncs.set(sessionId, run)
  return run
}
