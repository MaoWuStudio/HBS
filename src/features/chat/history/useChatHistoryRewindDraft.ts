// SPDX-License-Identifier: MPL-2.0
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { SessionHistoryRewindStatus, SessionHistoryRewindDraft } from '@shared/chat/chatHistoryRewind'
import type { PendingAttachment } from '@/app/workbenchStoreTypes'
import type { ChatReferenceSource } from '@shared/chat/chatReferenceSource'
import type { ChatUserTurnDraftAnnotation } from '@shared/chat/chatUserTurnDraft'
import type { ChatAttachment } from '@shared/chat/workbenchMessageProtocol'

export type ComposerQuote = {
  id: string
  sourceMessageId?: string
  media?: import('@shared/chat/chatAttachmentSource').ChatMediaLocation
  sourceRole: 'user' | 'assistant' | 'system'
  sourceLabel?: string
  text: string
  isSelection?: boolean
  createdAt: number
  source?: ChatReferenceSource
  annotation?: ChatUserTurnDraftAnnotation
  /** Last source snapshot distinguishes a newly added file from a file removed from this draft. */
  sourceAnnotationAttachments?: readonly ChatAttachment[]
}

export interface ChatComposerDraft {
  text: string
  quotes: ComposerQuote[]
  expandedQuotes: Record<string, boolean>
  attachments: PendingAttachment[]
}

interface RewindDraftBuffer {
  rewindId: string
  phase: 'pending' | 'committed'
  before: ChatComposerDraft
  saved: ChatComposerDraft
  current: ChatComposerDraft
}

// Unsent UI drafts survive unmounts; main and side composers keep independent buffers.
const draftBuffers = {
  main: { rewindDrafts: new Map<string, RewindDraftBuffer>(), ordinaryDrafts: new Map<string | null, ChatComposerDraft>() },
  side: { rewindDrafts: new Map<string, RewindDraftBuffer>(), ordinaryDrafts: new Map<string | null, ChatComposerDraft>() },
}
const emptyDraft = (): ChatComposerDraft => ({ text: '', quotes: [], expandedQuotes: {}, attachments: [] })
const hasDraft = (draft: ChatComposerDraft) => Boolean(draft.text || draft.quotes.length || draft.attachments.length)

function appendDraft(current: ChatComposerDraft, saved: ChatComposerDraft): ChatComposerDraft {
  if (current === saved) return current
  return {
    text: [current.text, saved.text].filter(Boolean).join('\n\n'),
    quotes: [...current.quotes, ...saved.quotes],
    expandedQuotes: { ...current.expandedQuotes, ...saved.expandedQuotes },
    attachments: [...current.attachments, ...saved.attachments],
  }
}

function restoreMessageDraft(draft: SessionHistoryRewindDraft): ChatComposerDraft {
  return {
    text: draft.content,
    quotes: (draft.quotes ?? []).map((quote) => ({
      id: crypto.randomUUID(),
      sourceMessageId: quote.sourceMessageId,
      ...(quote.media ? { media: quote.media } : {}),
      sourceRole: quote.sourceRole,
      sourceLabel: quote.sourceLabel,
      source: quote.source,
      text: quote.text,
      ...(quote.annotation ? { annotation: quote.annotation } : {}),
      isSelection: quote.scope === 'selection',
      createdAt: Date.now(),
    })),
    expandedQuotes: {},
    attachments: draft.attachments.map((attachment) => ({
      id: crypto.randomUUID(),
      type: attachment.type,
      name: attachment.name,
      content: attachment.content,
      ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
      source: attachment.source,
      ...(attachment.annotationIds ? { annotationIds: attachment.annotationIds } : {}),
      mimeType: attachment.mimeType ?? '',
      size: attachment.storedFile?.byteLength ?? (attachment.content
        ? Math.max(0, Math.floor(attachment.content.length * 3 / 4) - (attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0))
        : 0),
    })),
  }
}

/** A Host rewind binds to the corresponding composer's draft, without changing the main selection. */
export function useChatHistoryRewindDraft({ enabled, sessionId, status, draft, applyDraft, draftScope = 'main', displacedDraft }: {
  enabled: boolean
  sessionId: string | null
  status: SessionHistoryRewindStatus | undefined
  draft: ChatComposerDraft
  applyDraft: (draft: ChatComposerDraft) => void
  draftScope?: 'main' | 'side'
  /**
   * The unsent draft an in-progress message edit displaced in that session
   * (null: it was empty; undefined: no edit). Leaving the session keeps that
   * draft instead of the edited message's contents.
   */
  displacedDraft?: (sessionId: string | null) => ChatComposerDraft | null | undefined
}) {
  const { rewindDrafts, ordinaryDrafts } = draftBuffers[draftScope]
  const snapshot = useRef(draft)
  const scope = useRef<{ sessionId: string | null; rewindId: string | null }>({ sessionId, rewindId: null })
  const mounted = useRef(false)
  const [, refresh] = useState(0)

  useLayoutEffect(() => {
    if (!enabled) return
    const previous = scope.current
    const switched = previous.sessionId !== sessionId
    let baseline = snapshot.current
    if (!mounted.current) {
      mounted.current = true
      const savedRewind = sessionId ? rewindDrafts.get(sessionId) : undefined
      const savedOrdinary = ordinaryDrafts.get(sessionId)
      if (status === undefined && savedRewind?.phase === 'pending') {
        // Host status may still be loading after remount. Restore only the UI
        // draft; no undo action or history state is inferred from this cache.
        baseline = savedRewind.current
        applyDraft(baseline)
        scope.current = { sessionId, rewindId: savedRewind.rewindId }
      } else if (savedOrdinary) { baseline = savedOrdinary; applyDraft(baseline) }
    }
    if (switched) {
      const displaced = displacedDraft?.(previous.sessionId)
      const leaving = displaced === undefined ? snapshot.current : displaced ?? emptyDraft()
      const previousBuffer = previous.sessionId ? rewindDrafts.get(previous.sessionId) : undefined
      if (previous.rewindId && previousBuffer) {
        previousBuffer.current = snapshot.current
        ordinaryDrafts.set(previous.sessionId, previousBuffer.before)
      } else if (draftScope === 'side' || rewindDrafts.size > 0 || ordinaryDrafts.has(previous.sessionId)) {
        ordinaryDrafts.set(previous.sessionId, leaving)
      }
      if (draftScope === 'side' || previous.rewindId || ordinaryDrafts.has(previous.sessionId) || ordinaryDrafts.has(sessionId)) {
        baseline = ordinaryDrafts.get(sessionId) ?? emptyDraft()
        applyDraft(baseline)
      } else if (displaced !== undefined) {
        // The carried-over draft is the one the edit displaced, never the edited message.
        baseline = leaving
        applyDraft(baseline)
      }
      scope.current = { sessionId, rewindId: null }
    }

    const pending = status?.pending
    const buffer = sessionId ? rewindDrafts.get(sessionId) : undefined
    if (sessionId && pending) {
      const samePending = buffer?.rewindId === pending.rewindId
      const before = buffer?.phase === 'pending'
        ? buffer.before
        : buffer ? appendDraft(baseline, buffer.saved) : baseline
      const nextBuffer: RewindDraftBuffer = samePending ? buffer : {
        rewindId: pending.rewindId,
        phase: 'pending',
        // Expanding an existing rewind retains the draft from before the first edit.
        before,
        saved: buffer?.phase === 'pending' ? buffer.saved : before,
        current: restoreMessageDraft(pending.draft),
      }
      rewindDrafts.set(sessionId, nextBuffer)
      if (scope.current.rewindId !== pending.rewindId || switched) applyDraft(nextBuffer.current)
      scope.current = { sessionId, rewindId: pending.rewindId }
    } else if (sessionId && buffer && status) {
      const committed = status.markers.some((marker) => marker.rewindId === buffer.rewindId && marker.status === 'committed')
      if (committed) buffer.phase = 'committed'
      else if (buffer.phase === 'pending') {
        // Only an explicit Host status that removed this pending marker proves undo.
        applyDraft(buffer.before)
        ordinaryDrafts.set(sessionId, buffer.before)
        rewindDrafts.delete(sessionId)
      }
      scope.current = { sessionId, rewindId: null }
    }
  }, [applyDraft, displacedDraft, draftScope, enabled, ordinaryDrafts, rewindDrafts, sessionId, status])

  useLayoutEffect(() => {
    snapshot.current = draft
    if (!enabled || scope.current.sessionId !== sessionId) return
    const buffer = sessionId ? rewindDrafts.get(sessionId) : undefined
    if (buffer && scope.current.rewindId === buffer.rewindId) buffer.current = draft
  })

  useLayoutEffect(() => () => {
    if (!enabled) return
    const currentScope = scope.current
    const buffer = currentScope.sessionId ? rewindDrafts.get(currentScope.sessionId) : undefined
    if (buffer && currentScope.rewindId === buffer.rewindId) buffer.current = snapshot.current
    else ordinaryDrafts.set(currentScope.sessionId, snapshot.current)
    mounted.current = false
  }, [enabled, ordinaryDrafts, rewindDrafts])

  const insertSavedDraft = useCallback(() => {
    if (!sessionId) return
    const buffer = rewindDrafts.get(sessionId)
    if (!buffer || !hasDraft(buffer.saved)) return
    const current = snapshot.current
    const saved = buffer.saved
    applyDraft(appendDraft(current, saved))
    // Inserting a saved draft consumes only that insertion offer. Undo still
    // restores the immutable snapshot from before the first rewind.
    buffer.saved = emptyDraft()
    refresh((value) => value + 1)
  }, [applyDraft, rewindDrafts, sessionId])

  const saved = enabled && sessionId ? rewindDrafts.get(sessionId)?.saved : undefined
  return { hasSavedDraft: Boolean(saved && hasDraft(saved)), insertSavedDraft }
}
