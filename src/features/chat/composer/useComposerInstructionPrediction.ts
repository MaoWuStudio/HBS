// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  InstructionPredictionFeedbackSignal,
  InstructionPredictionTrigger,
} from '@shared/agents/instructionPrediction'
import { matchesShortcut, shortcutBlocked, KEY_DEFAULTS, useWorkbenchCommand, useWorkbenchCommands, type WorkbenchCommandId } from '@/features/commands/workbenchCommands'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { dismissPredictionOnboardingTip } from '@/features/workbench/onboardingCoachmarks'
import { matchPredictionDraft } from '@/components/ui/portable/prediction'
import { useComposerPredictionSession } from './composerPredictionSession'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import { useInstructionPredictionState } from './useInstructionPredictionState'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { hashText } from '@shared/prompts/prompt-envelope/hash'
import type { PredictionUsageEvent } from '@shared/agents/agentUsage'
import type { usePredictionOrigins } from './usePredictionOrigins'
import { applySuggestion, captureSuggestionPosition, insertSuggestion, matchesSuggestionPosition, type SuggestionPosition } from './composerSuggestion'
import { bindPredictionDraft, invalidatePredictionPreviews, observeCandidate, receivePredictionHistory, restoredCandidate, type HistoryTarget } from './predictionHistoryActions'
import type { PredictionBatch } from '@shared/agents/predictionHistory'

function observe(id: string, event: PredictionUsageEvent) {
  void window.workbench?.recordPredictionUsage?.(id, event)?.catch(() => {})
}

function summarizeAssistantTurnForSignal(content: string | undefined): string | null {
  if (!content || !content.trim()) return null
  const normalized = content.replace(/\r\n/g, '\n').trim()
  const tail = normalized.length > 180 ? `…${normalized.slice(-180).trim()}` : normalized
  return tail
}

export function useComposerInstructionPrediction(options: {
  origins: ReturnType<typeof usePredictionOrigins>
  manual:()=>void
  draft: PrototypeComposerDraft
  workspaceId: string | null
  workspacePath: string | null
  slashOn: boolean
  menuOpen: boolean
  blocked: boolean
}) {
  const { draft, workspaceId, workspacePath, slashOn, menuOpen, blocked } = options
  const uiText = usePrototypeText()
  const commands = useWorkbenchCommands()
  const { state, loaded } = useInstructionPredictionState()
  const { origins } = options
  const effective = predictionSettingsForScope(state.settings, workspacePath, draft.sessionId)
  const settings = { ...effective, enabled: effective.chatEnabled }
  const policyRevision = useMemo(() => JSON.stringify(state.settings), [state.settings])
  const anchorRevision = useMemo(() => {
    if (draft.generating) return ''
    const messages = draft.accountingMessages
    const answer = messages.at(-1)
    let user: typeof answer
    if (answer?.role !== 'user') {
      for (let i = messages.length - 2; i >= 0; i--) {
        if (messages[i]?.role === 'user') { user = messages[i]; break }
      }
    }
    return JSON.stringify([user, answer].map(message => message && [
      message.id, message.historySequence, message.timestamp, message.role, hashText(message.content ?? ''),
      message.attachments?.map(file => [file.name, file.storedFile?.sha256, file.imageReadbackDigest]),
      message.segments?.flatMap(segment => segment.type === 'context-compaction' ? [segment.fold.id ?? segment.fold.segmentId] : []),
    ]))
  }, [draft.accountingMessages, draft.generating])
  const materialRevision = useMemo(() => JSON.stringify([
    draft.attachments.map(file => [file.id, file.name, file.size, file.storedFile?.sha256 ?? (file.content && hashText(file.content)), file.annotationIds]),
    draft.quotes.map(quote => [quote.id, quote.sourceMessageId, hashText(quote.text), quote.annotation]),
  ]), [draft.attachments, draft.quotes])
  const composing = useRef(false)

  const [ime, setIme] = useState(false)
  const [history, setHistory] = useState<(HistoryTarget & SuggestionPosition & { revision: number }) | null>(null)
  const acceptingRef = useRef(false)
  const wasGeneratingRef = useRef(draft.generating)
  const sessionId = draft.sessionId
  const hasMessages = draft.accountingMessages.some(message => message.role === 'user' || message.role === 'assistant')
  // The store intentionally supplies an empty history while hidden. Revalidate only after
  // the original surface has resumed; an empty projection is not a new conversation.
  const context = loaded && draft.visible && !draft.hydrating && hasMessages
    ? JSON.stringify([workspaceId, workspacePath, draft.currentModel?.providerId, draft.currentModel?.id,
      draft.currentModel?.modelId, draft.history?.historyRevision, anchorRevision, materialRevision,
      draft.editingMessageId, draft.queueEditId]) : null
  const { slot, active: saved, requestId, sessions } = useComposerPredictionSession(sessionId, draft.draftScope, context, policyRevision)
  const { publish: setActive, cancel: cancelInFlight } = slot
  const loading = !!requestId
  const available = settings.enabled && !draft.generating && context && slot.context === context
  const match = available && saved && !ime && !blocked && !draft.preview && !slashOn
    ? matchPredictionDraft(saved.baseDraft, draft.value, saved.candidates, saved.index, !!saved.continuation)
    : null
  const active = match ? saved : null
  const typed = active ? draft.value.slice(active.baseDraft.length) : ''
  const position = active && typed
    ? { baseDraft: draft.value, start: draft.value.length, end: draft.value.length }
    : active

  const clearPrediction = useCallback((recordDismissal = false) => {
    const current = active
    if (current && recordDismissal) {
      const candidate = current.candidates[current.index] ?? ''
      if (candidate) {
        observe(current.requestId, 'dismissed')
        const candidateId = current.history?.candidateIds[current.index]
        observeCandidate(draft.sessionId, current.history?.anchorId, candidateId, 'dismissed')
        if (slot.feedback?.requestId !== current.requestId) {
          slot.feedback = { requestId: current.requestId, kind: 'dismissed', suggestedText: candidate, candidateId }
        }
      }
    }
    setActive(null)
  }, [active, draft.sessionId, slot, setActive])

  useEffect(() => {
    wasGeneratingRef.current = false
  }, [slot, policyRevision])

  useEffect(() => {
    if (loaded && draft.visible && !draft.hydrating && !hasMessages && slot.context &&
      (draft.history?.loading === false || draft.currentSession?.messageCount === 0)) {
      slot.invalidate()
    } else if (!settings.enabled || draft.generating) {
      cancelInFlight()
      setActive(null)
    }
    setHistory(null)
  }, [slot, cancelInFlight, setActive, context, settings.enabled, draft.generating, loaded, draft.visible,
    draft.hydrating, hasMessages, draft.history?.loading, draft.currentSession?.messageCount])

  useEffect(() => {
    if (active && slot.unshown === active.requestId) {
      slot.unshown = undefined
      observe(active.requestId, 'shown')
      observeCandidate(sessionId, active.history?.anchorId, active.history?.candidateIds[active.index], 'shown')
    }
  }, [slot, active, sessionId])

  useEffect(() => {
    if (blocked || !draft.visible || !draft.sessionId || !settings.historyEnabled || !settings.enabled) {
      setHistory(null)
      return
    }
    return receivePredictionHistory(draft.sessionId, draft.draftScope, target => {
      cancelInFlight()
      if (!target) {
        slot.feedback = null
        setActive(null)
        setHistory(null)
        return
      }
      const element = draft.textareaRef.current
      setHistory({ ...target, ...captureSuggestionPosition(element, element?.value ?? ''), revision: draft.readRevision() })
    })
  }, [blocked, cancelInFlight, draft.visible, draft.sessionId, draft.draftScope, settings.enabled, settings.historyEnabled, setActive, slot])

  useEffect(() => {
    const el = draft.textareaRef.current
    if (!el) return
    const start = () => {
      composing.current = true
      setIme(true)
    }
    const end = () => { composing.current = false; setIme(false) }
    const clearAbandoned = () => {
      if (!composing.current && !el.value && slot.feedback?.kind === 'accepted') slot.feedback = null
    }
    el.addEventListener('input', clearAbandoned)
    el.addEventListener('compositionstart', start)
    el.addEventListener('compositionend', end)
    return () => {
      end()
      el.removeEventListener('input', clearAbandoned)
      el.removeEventListener('compositionstart', start)
      el.removeEventListener('compositionend', end)
    }
  }, [slot, draft.textareaRef, draft.visible, draft.preview])

  useEffect(() => { acceptingRef.current = false }, [saved, draft.value])

  useEffect(() => {
    if (!sessionId || !draft.visible || draft.editingMessageId || draft.queueEditId) return
    return bindPredictionDraft(sessionId, draft.draftScope, () => draft.textareaRef.current?.value ?? '')
  }, [sessionId, draft.draftScope, draft.editingMessageId, draft.queueEditId, draft.visible, draft.textareaRef])
  useEffect(() => {
    if (!loaded || draft.hydrating || !sessionId || !draft.visible || !hasMessages || !settings.historyEnabled
      || !settings.enabled || !window.workbench?.predictionHistory || slot.restored) return
    if (draft.generating || draft.submitting || draft.value || blocked || draft.attachments.length || draft.quotes.length
      || saved || draft.preview || draft.editingMessageId || draft.queueEditId || loading || slashOn || composing.current) {
      slot.restored = true
      return
    }
    const revision = draft.readRevision()
    const generation = ++slot.restoration
    const restore = async () => {
      let before: number | undefined
      do {
        const page = await window.workbench.predictionHistory({ sessionId, query: { before } })
        if (generation !== slot.restoration || composing.current || draft.readRevision() !== revision
          || draft.textareaRef.current?.value !== '' || slot.read().requestId) return
        const batch = page.batches.find(item => item.mode === 'next_turn')
        if (batch) {
          if (batch.restorable) setActive(restoredCandidate(batch))
          break
        }
        before = page.before
      } while (before)
      slot.restored = true
    }
    void restore().catch(() => {})
    return () => { slot.restoration++ }
  }, [saved, setActive, slot, blocked, draft.attachments.length, draft.editingMessageId, draft.generating, draft.hydrating, draft.preview,
    draft.queueEditId, draft.quotes.length, draft.submitting, draft.value, draft.visible, hasMessages, loaded, loading,
    sessionId, settings.enabled, settings.historyEnabled, slashOn, anchorRevision])

  const triggerPrediction = useCallback(async (trigger: InstructionPredictionTrigger, options?: {
    review?: 'deep'
    media?: import('@shared/agents/predictionFacts').ReviewMedia
    directionHint?: string
    excludeCandidates?: readonly string[]
  }) => {
    if (composing.current || typeof window === 'undefined' || typeof window.workbench?.predictInstruction !== 'function') {
      return
    }
    const liveHasMessages = draft.readMessages().some(
      (message) => message.role === 'user' || message.role === 'assistant',
    )
    if (!settings.enabled || !draft.visible || !liveHasMessages || blocked || draft.preview || slashOn || draft.generating) {
      return
    }

    // For partial draft completion, only predict when caret is at the end (or textarea not focused).
    const textarea = draft.textareaRef.current
    const draftText = draft.value
    if (
      draftText.length > 0
      && textarea
      && (textarea.selectionStart !== draftText.length || textarea.selectionEnd !== draftText.length)
    ) {
      if (trigger === 'manual') draft.addToast({ type: 'info', message: uiText('请将光标移到草稿末尾再续写。') })
      return
    }

    cancelInFlight()
    const requestId = `pred-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const position = captureSuggestionPosition(textarea, draftText)
    slot.restored = true
    setActive(null, requestId)

    try {
      const result = await window.workbench.predictInstruction({
        requestId,
        sessionId: draft.sessionId ?? null,
        workspaceId,
        workspacePath,
        draftText,
        trigger,
        ...options,
        ...(draft.currentModel?.modelId && draft.contextBudget?.contextWindowStatus === 'known' && {
          estimate: { model: draft.currentModel.modelId, tokens: draft.contextBudget.estimatedProviderPromptTokens,
            capacity: draft.contextBudget.contextWindowTokens },
        }),
        fallbackModel: draft.currentModel
          ? {
              provider: draft.currentModel.providerId,
              model: draft.currentModel.modelId,
              backendType: draft.currentModel.backendType,
            }
          : null,
      })

      if (slot.read().requestId !== requestId) {
        if (result.status === 'ok') observe(requestId, 'expired')
        return
      }
      if (result.status === 'ok' && result.candidates.length > 0) {
        slot.unshown = requestId
        setActive({
          requestId,
          continuation: trigger === 'manual' && result.mode === 'completion' && Boolean(draftText),
          ...position,
          history: result.history,
          receipt: result.receipt,
          diagnostics: result.diagnostics,
          mode: result.mode,
          candidates: result.candidates,
          index: 0,
        })
        return
      }

      setActive(null)
      if (trigger === 'manual' && slot.foreground) {
        if (result.status === 'error') {
          draft.addToast({ type: 'warning', message: result.message })
        } else if (result.status === 'empty') {
          draft.addToast({ type: 'info', message: uiText('当前上下文暂无明显的下一步预测建议。') })
        }
      }
    } catch (error) {
      if (slot.read().requestId === requestId) {
        setActive(null)
        if (trigger === 'manual' && slot.foreground) {
          draft.addToast({
            type: 'warning',
            message: error instanceof Error ? error.message : uiText('指令预测请求失败。'),
          })
        }
      }
    }
  }, [
    blocked,
    cancelInFlight,
    slot,
    setActive,
    draft,
    settings.enabled,
    slashOn,
    uiText,
    workspaceId,
    workspacePath,
  ])

  // Optional auto-trigger when an assistant turn finishes and composer is empty.
  useEffect(() => {
    const wasGenerating = wasGeneratingRef.current
    wasGeneratingRef.current = draft.generating
    if (
      wasGenerating
      && !draft.generating
      && draft.visible
      && draft.draftScope === 'main'
      && settings.enabled
      && settings.autoTriggerAfterTurn
      && !draft.value.trim()
      && !blocked
      && !slashOn
    ) {
      const lastMessage = draft.readMessages().at(-1)
      if (lastMessage?.role === 'assistant' && lastMessage.isComplete !== false) {
        void triggerPrediction('auto_after_turn')
      }
    }
  }, [
    blocked,
    draft.draftScope,
    draft.generating,
    draft.readMessages,
    draft.value,
    draft.visible,
    settings.autoTriggerAfterTurn,
    settings.enabled,
    slashOn,
    triggerPrediction,
  ])

  const handleManualToggle = useCallback(() => {
    dismissPredictionOnboardingTip()
    if (loading) {
      cancelInFlight()
      return
    }
    if (draft.preview) {
      draft.setPreview(false)
    }
    void triggerPrediction('manual')
  }, [cancelInFlight, draft, loading, triggerPrediction])

  useWorkbenchCommand('composer.predict', () => {
    if (!draft.visible || !hasMessages || blocked || draft.preview || slashOn || menuOpen) return
    options.manual()
  }, draft.visible, draft.textareaRef)

  const accept = useCallback((partial: boolean) => {
    const el = draft.textareaRef.current
    if (!active || !position || !match || !el || !matchesSuggestionPosition(el, position) || composing.current || slashOn || menuOpen
      || blocked || acceptingRef.current || history || slot.read().active !== active) return false
    const candidate = match.suffix
    if (!candidate) return false
    const chunk = partial ? /^\s*(?:[A-Za-z0-9_]+|[\u4e00-\u9fff]{1,4}|[^\sA-Za-z0-9_\u4e00-\u9fff]+)\s*/u.exec(candidate)?.[0] ?? candidate : candidate
    const remaining = candidate.slice(chunk.length)
    const event = remaining ? 'partial' : 'accepted'
    const candidateId = active.history?.candidateIds[active.index]
    observe(active.requestId, event)
    observeCandidate(sessionId, active.history?.anchorId, candidateId, event)
    // Only the inserted suffix belongs to the model. User-typed text can split model ranges.
    const previous = typed ? '' : active.inserted ?? ''
    const inserted = previous + chunk
    const next = insertSuggestion(position, chunk)
    slot.feedback = {
      kind: 'accepted', requestId: active.requestId, anchorId: active.history?.anchorId, candidateId,
      insertionStart: position.start - previous.length, insertedText: inserted,
      partial: Boolean(remaining), suggestedText: active.suggestedText ?? (active.consumedPrefix ?? '') + typed + candidate,
      acceptedDraft: next.value,
    }
    acceptingRef.current = true
    if (remaining) {
      const consumed = typed + chunk
      const indices = match.indices.filter(i => active.candidates[i]!.startsWith(consumed) && active.candidates[i]!.length > consumed.length)
      setActive({
        ...active, inserted, continuation: true, baseDraft: next.value, mode: 'completion', start: next.caret, end: next.caret,
        consumedPrefix: (active.consumedPrefix ?? '') + consumed,
        candidates: indices.map(i => active.candidates[i]!.slice(consumed.length)), index: indices.indexOf(active.index),
        history: active.history ? { ...active.history, candidateIds: indices.map(i => active.history!.candidateIds[i]!) } : undefined,
      })
    } else setActive(null)
    applySuggestion(el, position, chunk, draft.setValue)
    origins.insert(position.baseDraft, position.start, position.end, chunk)
    return true
  }, [active, blocked, draft, history, menuOpen, origins, sessionId, slashOn, typed, position, match, setActive, slot])

  const acceptCandidate = useCallback(() => accept(false), [accept])
  const acceptPartialCandidate = useCallback(() => accept(true), [accept])

  const cycleCandidate = useCallback((delta: 1 | -1) => {
    if (!active || !match || match.indices.length <= 1 || slot.read().active !== active) return
    const { indices } = match
    const index = indices[(indices.indexOf(active.index) + delta + indices.length) % indices.length]!
    observe(active.requestId, 'switched')
    observeCandidate(sessionId, active.history?.anchorId, active.history?.candidateIds[index], 'switched')
    setActive({ ...active, index })
  }, [active, match, slot, setActive, sessionId])

  const onKey = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) {
      return false
    }
    if (slashOn || menuOpen) return false

    const shortcut = commands.binding('composer.predict')
    if (shortcut && matchesShortcut(event.nativeEvent, shortcut)) {
      if (event.repeat || shortcutBlocked(event.nativeEvent) || (Object.keys(KEY_DEFAULTS) as WorkbenchCommandId[]).some(id =>
        id !== 'composer.predict' && matchesShortcut(event.nativeEvent, commands.binding(id)))) return false
      if (!settings.enabled || !hasMessages || blocked || draft.preview) return false
      event.preventDefault()
      options.manual()
      return true
    }

    if (loading && event.key === 'Escape') {
      event.preventDefault()
      cancelInFlight()
      return true
    }

    if (!active || !position || !match) {
      if (
        event.key === 'ArrowDown'
        && !event.shiftKey
        && !event.ctrlKey
        && !event.altKey
        && !event.metaKey
        && draft.value === ''
        && settings.enabled
        && hasMessages
        && !blocked
        && !draft.preview
        && !draft.generating
      ) {
        event.preventDefault()
        handleManualToggle()
        return true
      }
      return false
    }

    const textarea = draft.textareaRef.current
    const caretAtEnd = matchesSuggestionPosition(textarea, position) && !composing.current

    if (event.key === 'Tab' && caretAtEnd && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault()
      return acceptCandidate()
    }

    if (event.key === 'ArrowRight' && caretAtEnd && !event.shiftKey && !event.altKey) {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        return acceptPartialCandidate()
      }
      event.preventDefault()
      return acceptCandidate()
    }

    if (match.indices.length > 1) {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === ']') {
        event.preventDefault()
        cycleCandidate(1)
        return true
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === '[') {
        event.preventDefault()
        cycleCandidate(-1)
        return true
      }
      if (active.baseDraft === '' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          cycleCandidate(1)
          return true
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          cycleCandidate(-1)
          return true
        }
      }
    } else if (
      active.baseDraft === ''
      && event.key === 'ArrowUp'
      && !event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.shiftKey
    ) {
      // Single candidate on empty input: let Up Arrow dismiss ghost text and enter sent-message history.
      clearPrediction(false)
      return false
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      clearPrediction(true)
      return true
    }

    return false
  }, [
    acceptCandidate,
    acceptPartialCandidate,
    active,
    match,
    position,
    blocked,
    cancelInFlight,
    clearPrediction,
    commands,
    cycleCandidate,
    draft.generating,
    draft.preview,
    draft.textareaRef,
    draft.value,
    options.manual,
    handleManualToggle,
    hasMessages,
    loading,
    menuOpen,
    settings.enabled,
    slashOn,
  ])

  const notifyMessageSubmitted = useCallback((info: { sessionId: string; content: string }) => {
    if (info.sessionId !== sessionId) {
      for (const item of sessions.values()) if (item.sessionId === info.sessionId) item.invalidate()
      return
    }
    cancelInFlight()
    setActive(null)
    if (!settings.enabled) {
      slot.feedback = null
      return
    }
    if (typeof window === 'undefined' || typeof window.workbench?.recordInstructionPredictionSignal !== 'function') {
      slot.feedback = null
      return
    }

    const pendingFeedback = slot.feedback
    slot.feedback = null

    let feedback: InstructionPredictionFeedbackSignal | null = null
    if (pendingFeedback) {
      if (pendingFeedback.kind === 'accepted') {
        const exact = info.content.trim() === pendingFeedback.acceptedDraft?.trim() && !pendingFeedback.partial
          && pendingFeedback.insertedText?.trim() === pendingFeedback.suggestedText.trim()
        observeCandidate(info.sessionId, pendingFeedback.anchorId, pendingFeedback.candidateId, 'sent')
        if (!exact) observe(pendingFeedback.requestId, 'edited')
        observe(pendingFeedback.requestId, 'sent')
        feedback = {
          candidateId: pendingFeedback.candidateId,
          insertionStart: pendingFeedback.insertionStart, insertedText: pendingFeedback.insertedText,
          partial: pendingFeedback.partial,
          outcome: exact ? 'accepted_exact' : 'accepted_edited',
          suggestedText: pendingFeedback.suggestedText,
        }
      } else {
        feedback = {
          outcome: 'dismissed',
          suggestedText: pendingFeedback.suggestedText,
        }
      }
    }

    const captured = origins.take(info.content)
    // Native undo/redo or restoring an unsent draft may lose provenance.
    // Unknown text could include dictated corrections, which have a separate opt-in.
    if (!settings.learningEnabled || captured.some(item => item.source === 'voice' || item.source === 'unknown')) return
    const lastAssistant = [...draft.readMessages()].reverse().find((message) => message.role === 'assistant')
    const previousAssistantSummary = summarizeAssistantTurnForSignal(lastAssistant?.content)

    void window.workbench.recordInstructionPredictionSignal({
      sessionId: info.sessionId,
      previousAssistantSummary,
      userMessage: info.content, origins: captured,
      feedback,
    }).catch(() => {})
  }, [slot, sessionId, sessions, cancelInFlight, setActive, draft.readMessages, origins, settings.enabled, settings.learningEnabled])

  const ghostSuffix = match?.suffix ?? ''

  const canPredict = typeof window !== 'undefined' && typeof window.workbench?.predictInstruction === 'function'

  return {
    enabled: settings.enabled,
    environmentRevision: policyRevision,
    hasMessages,
    available: canPredict && settings.enabled && draft.visible,
    showButton: canPredict && settings.enabled && settings.showComposerButton && draft.visible,
    shortcutLabel: commands.binding('composer.predict'),
    loading,
    ghostVisible: Boolean(ghostSuffix),
    receipt: active?.receipt,
    diagnostics: active?.diagnostics,
    triggerReview: (media?: import('@shared/agents/predictionFacts').ReviewMedia) => triggerPrediction('manual', { review: 'deep', media }),
    cancelReview: cancelInFlight,
    reroll: () => triggerPrediction('manual', { directionHint: '换一个思路，尝试不同的下一步。', excludeCandidates: active?.candidates }),
    history: history && sessionId ? { ...history, sessionId } : null,
    closeHistory: () => setHistory(null),
    openHistory: active?.history ? () => setHistory({
      messageId: active.history!.anchorId, ...captureSuggestionPosition(draft.textareaRef.current, draft.value),
      revision: draft.readRevision(),
    }) : undefined,
    historyChanged: () => { if (sessionId) invalidatePredictionPreviews(sessionId) },
    insertHistory: (batch: PredictionBatch, candidateId: string, text: string, preview = false) => {
      const textarea = draft.textareaRef.current
      if (!history || !textarea || !sessionId || blocked || !draft.visible || draft.hydrating || draft.preview || draft.queueEditId
        || history.revision !== draft.commandRevision || history.baseDraft !== draft.value
        || draft.editingMessageId || composing.current || textarea.value !== draft.value || draft.readRevision() !== draft.commandRevision) return false
      const original = batch.candidates.find(row => row.id === candidateId)
      if (!original) return false
      const inserted = draft.value && batch.mode === 'next_turn' ? '\n' + text : text
      const start = draft.value.length
      cancelInFlight()
      if (preview) {
        if (!matchesSuggestionPosition(textarea, history)) return false
        setActive({
          ...captureSuggestionPosition(textarea, draft.value), candidates: [text], index: 0, mode: batch.mode,
          requestId: batch.requestId, history: { anchorId: batch.anchorId, candidateIds: [candidateId], model: batch.model },
          suggestedText: original.text,
        })
        setHistory(null)
        requestAnimationFrame(() => {
          if (!textarea.isConnected || textarea.value !== history.baseDraft || draft.readRevision() !== history.revision) return
          textarea.focus({ preventScroll: true })
          textarea.setSelectionRange(history.start, history.end)
        })
        return true
      }
      setActive(null)
      slot.feedback = {
        requestId: batch.requestId, kind: 'accepted', suggestedText: original.text, anchorId: batch.anchorId,
        candidateId, insertionStart: start, insertedText: inserted, acceptedDraft: draft.value + inserted,
      }
      origins.insert(draft.value, start, start, inserted)
      draft.setValue(draft.value + inserted)
      observeCandidate(sessionId, batch.anchorId, candidateId, 'accepted')
      observe(batch.requestId, 'accepted')
      setHistory(null)
      requestAnimationFrame(() => { if (textarea.isConnected) textarea.focus({ preventScroll: true }) })
      return true
    },
    bookmark: active?.history?.proofs?.[active.index] && sessionId && !active.inserted ? async () => {
      const data = active.history!
      try {
        const result = await window.workbench.predictionHistory({
          sessionId, messageId: data.anchorId,
          bookmark: { requestId: active.requestId, model: data.model, text: active.candidates[active.index]!, proof: data.proofs![active.index]! },
        })
        if (!result.batches.length) throw new Error()
        draft.addToast({ type: 'info', message: uiText('已收藏续写内容') })
      } catch { draft.addToast({ type: 'warning', message: uiText('候选已失效，无法收藏。') }) }
    } : undefined,
    ghostBaseDraft: position?.baseDraft.slice(0, position.start) ?? '',
    ghostTrailing: position?.baseDraft.slice(position.end) ?? '',
    replacing: Boolean(active && active.start !== active.end),
    ghostSuffix,
    candidateIndex: active && match ? match.indices.indexOf(active.index) : 0,
    candidateCount: match?.indices.length ?? 0,
    trigger: handleManualToggle,
    accept: acceptCandidate,
    cycle: cycleCandidate,
    dismiss: () => clearPrediction(true),
    onKey,
    notifyMessageSubmitted,
  }
}

export type ComposerInstructionPredictionController = ReturnType<typeof useComposerInstructionPrediction>
