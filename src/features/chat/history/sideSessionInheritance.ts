// SPDX-License-Identifier: MPL-2.0
import { RENDERER_MESSAGE_PAGE_SIZE, type RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import type { MainSessionTranscriptCoverage } from './sideSessionTranscript'
import { loadRendererMessagePageCoalesced } from '@/features/sessions/sessionMessagePageRequests'
import { useWorkbenchStore } from '@/store'
import { insertComposerReference } from '../composer/composerInsertion'

type Translator = (key: TranslationKey, params?: TranslationParams) => string
type InheritanceTarget = { parentSessionId: string; sideSessionId: string; t: Translator }
const backgroundInheritance = new Map<string, AbortController>()

function inheritedHistoryChange(sessionId: string, revision: number | undefined): MainSessionTranscriptCoverage['reason'] {
  const state = useWorkbenchStore.getState()
  if (state.currentSessionId !== sessionId) return 'session_changed'
  const history = state.messageHistoryBySession[sessionId]
  if (!history) return 'unavailable'
  if (revision !== undefined && history.historyRevision !== revision) return 'history_changed'
}

/**
 * 开一条侧边会话时，把主会话的经过一并带过去，省掉「我先跟你说一下前因后果」。
 *
 * 落点是侧边输入器的草稿：看得见、可展开、可删掉，跟着第一句话一起发出去，
 * 因此走的仍是既有那条被 Main 校验的引用通道，不新增一份 provider 历史权威。
 */
export async function inheritMainSessionContext(input: InheritanceTarget & { signal?: AbortSignal }): Promise<number> {
  const { parentSessionId: sessionId, signal } = input
  const { createMainSessionTranscript } = await import('./sideSessionTranscript')
  signal?.throwIfAborted()
  const initial = useWorkbenchStore.getState()
  if (initial.currentSessionId !== sessionId) return 0
  const initialHistory = initial.messageHistoryBySession[sessionId]
  const transcript = createMainSessionTranscript(input.t)
  transcript.addOlderMessages(initial.messages)

  const workbench = window.workbench
  const initialRevision = initialHistory?.historyRevision
  let revision = initialRevision
  let cursor = initialHistory?.oldestMessageId ?? initial.messages[0]?.id
  let sequence = initialHistory?.firstHistorySequence
  let hasMore = initialHistory?.hasMore ?? false
  let reason = inheritedHistoryChange(sessionId, initialRevision)
  // Share in-flight reads with the conversation, but project older pages for the
  // reference immediately so they never expand the visible conversation window.
  while (hasMore && !reason) {
    if (!workbench?.loadMessagePage || !cursor) { reason = 'unavailable'; break }
    let page: RendererMessagePage
    try {
      page = await loadRendererMessagePageCoalesced(workbench, {
        sessionId,
        beforeMessageId: cursor,
        limit: RENDERER_MESSAGE_PAGE_SIZE,
        // Transcript activity only uses tool identity, target and status.
        ...(typeof workbench.readToolResultText === 'function' ? { deferLargeToolResults: true } : {}),
      })
    } catch {
      reason = inheritedHistoryChange(sessionId, initialRevision) ?? 'unavailable'
      break
    }
    signal?.throwIfAborted()
    reason = inheritedHistoryChange(sessionId, initialRevision)
    if (reason) break
    if (revision !== undefined && page.historyRevision !== revision) { reason = 'history_changed'; break }
    const next = page.messages[0]?.id
    if ((page.hasMore && !next) || next === cursor || (
      sequence != null && page.lastHistorySequence != null && page.lastHistorySequence >= sequence
    )) { reason = 'no_progress'; break }
    transcript.addOlderMessages(page.messages)
    revision ??= page.historyRevision
    sequence = page.firstHistorySequence
    cursor = next
    hasMore = page.hasMore
  }

  signal?.throwIfAborted()
  const result = transcript.build({ sessionId, complete: !hasMore && !reason, revision, reason })
  if (!result) return 0
  insertComposerReference({ kind: 'quote', quote: result.quote }, { scope: 'side', sessionId: input.sideSessionId })
  return result.messageCount
}

export function cancelSideSessionInheritance(sideSessionId: string): void {
  backgroundInheritance.get(sideSessionId)?.abort()
}

/** Parent history is optional. Keep the new side composer usable while pages load. */
export function startSideSessionInheritance(input: InheritanceTarget): void {
  cancelSideSessionInheritance(input.sideSessionId)
  const mayInherit = (state: ReturnType<typeof useWorkbenchStore.getState>) =>
    state.currentSessionId === input.parentSessionId
    && state.workbenchPanel.sessionId === input.sideSessionId
    && !state.sessions.some(session => session.id === input.sideSessionId && session.messageCount > 0)
  if (!mayInherit(useWorkbenchStore.getState())) return
  const controller = new AbortController()
  backgroundInheritance.set(input.sideSessionId, controller)
  const unsubscribe = useWorkbenchStore.subscribe(state => {
    if (!mayInherit(state)) controller.abort()
  })
  const release = () => {
    unsubscribe()
    if (backgroundInheritance.get(input.sideSessionId) === controller) backgroundInheritance.delete(input.sideSessionId)
  }
  controller.signal.addEventListener('abort', release, { once: true })
  void inheritMainSessionContext({ ...input, signal: controller.signal }).catch(error => {
    if (!controller.signal.aborted) console.warn('[Side session] Parent history inheritance unavailable:', error)
  }).finally(release)
}
