// SPDX-License-Identifier: MPL-2.0
import { voiceRouteExecution } from '@shared/contracts/sessionVoiceRoutes'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import { isLocalTemporaryConversationSession } from '../context/conversationContext'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { reviewDictation } from '@/features/voice/dictationReview'
import { useVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import { useWorkbenchCommand, useWorkbenchHoldCommand } from '@/features/commands/workbenchCommands'
import type { PrototypeComposerDraft } from './prototypeComposerDraft'
import type { createPredictionOrigins } from './usePredictionOrigins'
import { startDictationCapture } from './dictationCapture'
import { applySuggestion, captureSuggestionPosition, insertSuggestion, matchesSuggestionPosition, type SuggestionPosition } from './composerSuggestion'

const DOUBLE_TAP_MS = 360

interface Recording extends SuggestionPosition {
  id: string
  revision: number
  controller: AbortController
  capture?: ReturnType<typeof startDictationCapture>
  stopping?: boolean
  direct?: boolean
}

interface Candidate {
  job: Recording
  original: string
  reviewed?: string
  useOriginal?: boolean
  incomplete?: boolean
}

// A visible escape survives draft persistence, queue replay and the host's own /skill parser.
function insertion(job: Recording, text: string) {
  const before = job.baseDraft.slice(0, job.start)
  const after = job.baseDraft.slice(job.end)
  const content = text.trim()
  if (!before.trim() && /^[/／]/u.test(content)) return '\\' + content
  const left = /[a-z0-9]$/iu.test(before) && /^[a-z0-9]/iu.test(content)
  const right = /^[a-z0-9]/iu.test(after) && /[a-z0-9]$/iu.test(content)
  return (left ? ' ' : '') + content + (right ? ' ' : '')
}

export function useComposerDictation(
  draft: PrototypeComposerDraft,
  workspacePath: string | null,
  origins: ReturnType<typeof createPredictionOrigins>,
  blocked: boolean,
  onMic?: () => void,
) {
  const voice = useVoicePersonalPreferences()
  const uiText = usePrototypeText()
  const [micState, setMicState] = useState<'idle' | 'recording' | 'transcribing'>('idle')
  const [levels, setLevels] = useState<number[]>([])
  const [candidate, setCandidate] = useState<Candidate | null>(null)
  const jobRef = useRef<Recording | null>(null)
  const direct = useRef<{ text: string; revision: number } | null>(null)
  const hold = useRef({ time: 0, latched: false })
  const composing = useRef(false)
  const metadata = draft.currentSession?.metadata
  const privateInput = isLocalTemporaryConversationSession(draft.currentSession) || isTransientWorkspacePath(workspacePath)
    || !!(metadata?.private || metadata?.privacyMode || metadata?.temporary || metadata?.incognito
      || metadata?.historyDisabled || metadata?.historyEnabled === false)
  const profile = draft.preset.profile
  const lead = draft.orchestrator.enabled ? draft.orchestrator.effectiveOrchestratorSlot : null
  const provider = sessionModalityChannel(metadata, lead?.provider ?? draft.currentModel?.providerId, profile?.apiProvider)
  const automatic = (slot: 'live' | 'stt') => provider && voice.automaticByChannel
    ? voice.automaticByChannel[provider]?.[slot] === true : voice.automaticAvailability?.[slot] !== false
  const execution = voiceRouteExecution(metadata, 'stt') ?? metadata?.speechToTextExecution ?? profile?.speechToTextExecution ?? voice.speechExecution ?? 'auto'
  const liveExecution = voiceRouteExecution(metadata, 'live') ?? metadata?.liveVoiceExecution ?? profile?.liveVoiceExecution ?? voice.liveExecution ?? 'auto'
  const liveAllowed = liveExecution !== 'off' && (liveExecution !== 'auto' || automatic('live'))
  const enabled = !!onMic || micState !== 'idle' || (execution !== 'off'
    && (execution !== 'auto' || automatic('stt'))
    && typeof window !== 'undefined' && typeof window.workbench?.transcribeSpeech === 'function')
  const unavailable = blocked || !draft.visible || draft.preview || !!draft.leading || draft.sending
  const scope = draft.draftScope
  const sessionId = draft.sessionId
  const lastMessage = draft.accountingMessages.at(-1)
  const dismiss = useCallback(() => {
    const job = jobRef.current
    if (!job) return
    jobRef.current = null
    job.controller.abort()
    job.capture?.cancel()
    setCandidate(null)
    setMicState('idle')
    setLevels([])
  }, [])

  // Scope changes cancel acquisition, pending commits, stable-segment work and final cleanup alike.
  useLayoutEffect(() => () => {
    direct.current = null
    composing.current = false
    dismiss()
  }, [dismiss, scope, sessionId, workspacePath, privateInput, lastMessage?.id, lastMessage?.historySequence, provider,
    draft.currentModel?.modelId, draft.editingMessageId, draft.queueEditId, draft.attachments, draft.quotes, unavailable])

  const valid = useCallback((job: Recording) => jobRef.current === job && !composing.current
    && draft.readRevision() === job.revision && matchesSuggestionPosition(draft.textareaRef.current, job), [draft])
  useLayoutEffect(() => {
    const el = draft.textareaRef.current
    if (!el) return
    const check = () => {
      const job = jobRef.current
      if (job && !valid(job)) dismiss()
    }
    const start = () => { composing.current = true; dismiss() }
    const end = () => { composing.current = false }
    check()
    el.addEventListener('selectionchange', check)
    el.addEventListener('input', dismiss)
    el.addEventListener('compositionstart', start)
    el.addEventListener('compositionend', end)
    return () => {
      el.removeEventListener('selectionchange', check)
      el.removeEventListener('input', dismiss)
      el.removeEventListener('compositionstart', start)
      el.removeEventListener('compositionend', end)
    }
  }, [valid, dismiss, draft.textareaRef])

  // Consume exactly once on the very next commit. Never wait for a future nonempty draft.
  useLayoutEffect(() => {
    const pending = direct.current
    if (!pending) return
    direct.current = null
    if (!unavailable && pending.text === draft.value && pending.revision === draft.readRevision()
      && !draft.editingReplacement && !draft.queueEditId && !draft.leading) void draft.send(pending.text)
  })

  function adopt(job: Recording, text: string, send: boolean) {
    const el = draft.textareaRef.current
    if (!el || !text || !valid(job)) return false
    const { value } = insertSuggestion(job, text)
    if (/^\s*[/／]/u.test(value)) {
      draft.addToast({ type: 'warning', message: uiText('请先移除开头的命令，再插入听写。') })
      return false
    }
    dismiss()
    applySuggestion(el, job, text, draft.setValue)
    origins.insert(job.baseDraft, job.start, job.end, text, 'voice')
    if (send) direct.current = { text: value, revision: draft.readRevision() }
    return true
  }

  function start() {
    if (onMic) return onMic()
    const el = draft.textareaRef.current
    if (draft.leading) {
      draft.addToast({ type: 'info', message: uiText('请先关闭命令，再开始听写。') })
      return
    }
    if (!el || unavailable || composing.current || draft.value !== el.value) return
    if (/^\s*[/／]/u.test(draft.value)) {
      draft.addToast({ type: 'info', message: uiText('请先关闭命令，再开始听写。') })
      return
    }
    dismiss()
    const job: Recording = {
      ...captureSuggestionPosition(el, draft.value), id: crypto.randomUUID(),
      revision: draft.readRevision(), controller: new AbortController(),
    }
    jobRef.current = job
    setMicState('recording')
    setLevels([])
    el.focus({ preventScroll: true })
    const target = {
      sessionId, workspacePath, recordingId: job.id,
      ...(!sessionId && draft.currentModel?.providerId && draft.currentModel.modelId ? {
        fallbackModel: { provider: draft.currentModel.providerId, model: draft.currentModel.modelId, backendType: 'native_agent' },
      } : {}),
    }
    let last = 0
    job.capture = startDictationCapture({
      sessionId, workspacePath, privateInput,
      apiProvider: provider,
      onLevel(rms) {
        const now = Date.now()
        if (now - last < 45) return
        last = now
        setLevels(prev => [...(prev.length ? prev.slice(1) : Array.from({ length: 27 }, () => 0)), rms])
      },
      onPreview(text) {
        if (valid(job)) setCandidate(text ? { job, original: insertion(job, text) } : null)
      },
      async onStable(text, signal) {
        if (!valid(job)) return
        const result = await reviewDictation({ ...target, text, signal, phase: 'stable' })
        return result.status === 'reviewed' ? result.text : undefined
      },
      onFailure(error) {
        if (jobRef.current !== job) return
        dismiss()
        draft.addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      },
      onResult(result) {
        if (jobRef.current !== job) return
        if (!valid(job) || result.status === 'cancelled') return dismiss()
        if (!result.text.trim()) {
          dismiss()
          draft.addToast({ type: result.reason ? 'warning' : 'info',
            message: result.reason || uiText('未识别到清晰语音内容。') })
          return
        }
        job.capture = undefined
        setMicState('idle')
        setLevels([])
        const original = insertion(job, result.text)
        const incomplete = result.status !== 'complete'
        if (job.direct && !incomplete && !draft.editingReplacement && !draft.queueEditId && adopt(job, original, true)) return
        setCandidate({ job, original, incomplete })
        if (!document.activeElement || document.activeElement === document.body || document.activeElement === el) {
          el.focus({ preventScroll: true })
        }
        if (incomplete || job.direct || privateInput) return
        void reviewDictation({ ...target, text: result.text, signal: job.controller.signal, phase: 'final',
          ...(result.revisions ? { revisions: result.revisions } : {}) }).then(review => {
          if (!valid(job)) return
          if (review.status === 'unavailable') {
            draft.addToast({ type: 'warning', message: review.reason || uiText('整理未完成，已保留原始听写。') })
          } else if (review.status === 'reviewed' && review.text.trim()) {
            const reviewed = insertion(job, review.text)
            if (reviewed !== original) setCandidate({ job, original, reviewed })
          }
        })
      },
    })
  }

  function stop(send = false) {
    const job = jobRef.current
    if (!job?.capture || job.stopping) return
    job.stopping = true
    job.direct = send
    setMicState('transcribing')
    job.capture.stop()
    draft.textareaRef.current?.focus({ preventScroll: true })
  }
  function toggle() {
    const job = jobRef.current
    if (job?.stopping && job.capture) {
      draft.textareaRef.current?.focus({ preventScroll: true })
      job.capture.keepPreview()
    } else if (job?.capture) stop()
    else start()
  }
  const ownsShortcuts = enabled && !unavailable && (draft.focused || scope === 'main' && draft.visible)
  useWorkbenchCommand('composer.dictate-toggle', () => {
    if (micState !== 'transcribing') toggle()
  }, ownsShortcuts, draft.textareaRef)
  useWorkbenchHoldCommand('composer.dictate-hold', {
    owner: () => draft.textareaRef.current,
    onPress() {
      if (micState === 'transcribing') return
      const now = Date.now()
      const doubleTap = now - hold.current.time <= DOUBLE_TAP_MS
      hold.current.time = now
      if (jobRef.current?.capture) {
        if (!hold.current.latched && doubleTap) hold.current.latched = true
        else stop()
      } else {
        hold.current.latched = doubleTap
        start()
      }
    },
    onRelease() {
      const job = jobRef.current
      if (hold.current.latched || !job?.capture || job.stopping) return
      const stamp = hold.current.time
      if (Date.now() - stamp < 200) {
        setTimeout(() => {
          if (jobRef.current === job && hold.current.time === stamp && !hold.current.latched) stop()
        }, DOUBLE_TAP_MS)
      } else stop()
    },
  }, ownsShortcuts)

  const text = candidate ? candidate.reviewed && !candidate.useOriginal ? candidate.reviewed : candidate.original : ''
  const accept = () => !!candidate && !candidate.job.capture && adopt(candidate.job, text, false)
  const cycle = () => setCandidate(current => current?.reviewed ? { ...current, useOriginal: !current.useOriginal } : current)
  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!jobRef.current || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
      || composing.current || event.ctrlKey || event.metaKey || event.shiftKey) return false
    if (event.key === 'Escape') dismiss()
    else if (event.altKey && candidate?.reviewed && ['[', ']'].includes(event.key)) cycle()
    else if (event.altKey || (event.key !== 'Tab' && event.key !== 'ArrowRight') || !accept()) return false
    event.preventDefault()
    return true
  }

  return {
    enabled, liveAllowed, liveExecution, provider, voice, levels, micState, toggle, dismiss, send: () => stop(true), onKey,
    busy: !!candidate || micState !== 'idle',
    overlay: candidate && {
      interim: !!candidate.job.capture, incomplete: candidate.incomplete,
      ghostBaseDraft: candidate.job.baseDraft.slice(0, candidate.job.start),
      ghostTrailing: candidate.job.baseDraft.slice(candidate.job.end),
      replacing: candidate.job.start !== candidate.job.end, ghostSuffix: text, ghostVisible: !!text,
      candidateCount: candidate.reviewed ? 2 : 1, candidateIndex: candidate.useOriginal ? 1 : 0,
      accept, cycle, dismiss,
    },
  }
}
