// SPDX-License-Identifier: MPL-2.0
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readLiveVoiceCallTurnMetadata,
  type LiveVoiceRecordingSpanDto,
} from '@shared/contracts/modalityRouting'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { LiveVoiceTaskResult } from '@shared/contracts/voiceRouting'
import type { LiveVoiceCallTurnEntry } from '@/features/chat/activity/chatReplyTimeline'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { focusOnPointerDownWithoutScroll, revealElementWithinScroller } from '@/lib/localScrollAlignment'
import { useWorkbenchStore } from '@/store'
import {
  claimExclusiveVoicePlayback,
  computeSpanWaveformBars,
  ensureCallRecordingLoaded,
  findRecordedTurnSpan,
  getCachedCallRecordingMeta,
  hydrateCallRecordingSpanPeaks,
  refreshCallVideo,
  probeCallRecordingMetadata,
  registerExclusiveVoicePlaybackStopper,
  retainCallRecordingAudio,
  subscribeLiveVoiceRecordingCache,
  type LiveVoiceCallRecordingMeta,
} from './liveVoiceRecordingPlayback'
import { toggleReplySpeech, useReplySpeechStatus } from './speechPlayback'
import { taskSummaryKey } from './liveTaskSummary'
import './LiveVoiceTranscriptCard.css'

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const
type PlaybackRateOption = (typeof PLAYBACK_RATES)[number]
type UtterancePlaybackState = 'idle' | 'playing' | 'paused'

export interface LiveVoiceTranscriptCardProps {
  readonly sessionId: string | null
  readonly callId: string
  readonly callStartedAt: number
  readonly channelBadge?: string | undefined
  readonly messages: readonly ChatMessage[]
  readonly turns: readonly LiveVoiceCallTurnEntry[]
}

function stripInlineFormatting(text: string): string {
  return text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
}

function callModelChanges(turns: readonly LiveVoiceCallTurnEntry[]) {
  const route: string[] = []
  const switches = new Map<number, string>()
  for (const turn of turns) {
    // Older and user-only turns may have a saved provider · model · voice badge only.
    const assistant = turn.assistantMessages[0]
    const badge = readLiveVoiceCallTurnMetadata(
      (turn.userMessage ?? assistant)?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY],
    )?.channelBadge
    const model = assistant?.modelId?.trim() || badge?.split(' · ')[1]?.trim()
    if (!model || model === route.at(-1)) continue
    if (route.length) switches.set(turn.turnIndex, model)
    route.push(model)
  }
  return { route: route.join(' → '), switches }
}

function buildCallSummaryPreview(turns: readonly LiveVoiceCallTurnEntry[]): string {
  const firstUser = turns.map((t) => readLiveVoiceCallTurnMetadata(t.userMessage?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])?.unverifiedInput
    ? '' : stripInlineFormatting(t.userMessage?.content ?? '')).find(Boolean)
  const lastAssistant = [...turns]
    .reverse()
    .map((t) =>
      stripInlineFormatting(
        t.assistantMessages.map((m) => m.content).join(' '),
      ),
    )
    .find(Boolean)

  if (firstUser && lastAssistant && firstUser !== lastAssistant) {
    const uShort = firstUser.length > 42 ? `${firstUser.slice(0, 42)}…` : firstUser
    const aShort = lastAssistant.length > 64 ? `${lastAssistant.slice(0, 64)}…` : lastAssistant
    return `${uShort} — ${aShort}`
  }
  return lastAssistant || firstUser || ''
}

function formatClockSeconds(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function formatCompactUtteranceSeconds(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0
  if (safe >= 60) {
    return formatClockSeconds(safe)
  }
  return `${safe}"`
}

function formatDurationBadge(
  durationMs: number,
  uiText: (key: string, params?: Record<string, string | number>) => string,
): string {
  const totalSec = Math.max(1, Math.round(durationMs / 1000))
  if (totalSec < 60) {
    return uiText('{{seconds}}秒', { seconds: totalSec })
  }
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return secs > 0
    ? uiText('{{minutes}}分{{seconds}}秒', { minutes: mins, seconds: secs })
    : uiText('{{minutes}}分钟', { minutes: mins })
}

function hasTextSelectionInside(containerEl: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return false
  }
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.toString().trim().length === 0) {
    return false
  }
  const anchor = selection.anchorNode
  const focus = selection.focusNode
  return Boolean((anchor && containerEl.contains(anchor)) || (focus && containerEl.contains(focus)))
}

function UtteranceFallbackSpeakButton({
  replyId,
  text,
  sessionId,
}: {
  readonly replyId: string
  readonly text: string
  readonly sessionId: string | null
}) {
  const uiText = usePrototypeText()
  const ui = useWorkbenchUi()
  const status = useReplySpeechStatus(replyId)
  const active = status === 'playing' || status === 'synthesizing'
  const tooltipText = status === 'synthesizing'
    ? uiText('语音合成中')
    : status === 'playing'
      ? uiText('停止朗读')
      : uiText('朗读此条回复')

  return (
    <button
      type="button"
      className="hbs-voice-transcript-card__tts-icon-btn"
      data-utterance-control="true"
      aria-label={uiText('朗读此条回复')}
      aria-pressed={active}
      data-hbs-tooltip={tooltipText}
      onClick={(event) => {
        event.stopPropagation()
        void toggleReplySpeech({
          replyId,
          text,
          sessionId,
          onError: (msg) => ui.notify(msg, 'error'),
        })
      }}
    >
      { active ? (
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.4" fill="currentColor" />
        </svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M3.2 6.2H5.6L9 3.4V12.6L5.6 9.8H3.2C2.76 9.8 2.4 9.44 2.4 9V7C2.4 6.56 2.76 6.2 3.2 6.2Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M11.3 5.6C12.1 6.3 12.5 7.1 12.5 8C12.5 8.9 12.1 9.7 11.3 10.4"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      )}
    </button>
  )
}

interface UtteranceWaveformControlProps {
  readonly sliceKey: string
  readonly speakerLabel: string
  readonly turnIndex: number
  readonly span: LiveVoiceRecordingSpanDto
  readonly playbackState: UtterancePlaybackState
  readonly progressRatio: number
  readonly displaySeconds: number
  readonly totalSeconds: number
  readonly onToggleSlice: (sliceKey: string, startMs: number, endMs: number) => void
  readonly onScrubSlice: (
    sliceKey: string,
    startMs: number,
    endMs: number,
    targetMs: number,
    commitPlay: boolean,
  ) => void
}

const UtteranceWaveformControl = memo(function UtteranceWaveformControl({
  sliceKey,
  speakerLabel,
  turnIndex,
  span,
  playbackState,
  progressRatio,
  displaySeconds,
  totalSeconds,
  onToggleSlice,
  onScrubSlice,
}: UtteranceWaveformControlProps) {
  const uiText = usePrototypeText()
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const scrubbingPointerIdRef = useRef<number | null>(null)
  const wheelHoldUntilRef = useRef(0)
  const [moreStart, setMoreStart] = useState(false)
  const [moreEnd, setMoreEnd] = useState(false)
  const [isScrubbing, setIsScrubbing] = useState(false)

  const bars = useMemo(() => computeSpanWaveformBars(span), [span])
  const durationSec = Math.max(0.2, (span.endMs - span.startMs) / 1000)
  const clampedRatio = Math.min(1, Math.max(0, progressRatio))
  const showActiveProgress = playbackState !== 'idle' || isScrubbing

  const syncScrollEdgeFlags = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const maxScroll = scroller.scrollWidth - scroller.clientWidth
    if (maxScroll <= 1.5) {
      setMoreStart(false)
      setMoreEnd(false)
      return
    }
    setMoreStart(scroller.scrollLeft > 1.5)
    setMoreEnd(scroller.scrollLeft < maxScroll - 1.5)
  }, [])

  useEffect(() => {
    syncScrollEdgeFlags()
  }, [bars.length, syncScrollEdgeFlags])

  // Hover mouse-wheel translates vertical wheel notches into smooth horizontal waveform scrolling when overflowing
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const handleWheel = (event: WheelEvent) => {
      const maxScroll = scroller.scrollWidth - scroller.clientWidth
      if (maxScroll <= 1.5) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (delta === 0) return
      const canLeft = delta < 0 && scroller.scrollLeft > 0.5
      const canRight = delta > 0 && scroller.scrollLeft < maxScroll - 0.5
      if (!canLeft && !canRight) return
      event.preventDefault()
      event.stopPropagation()
      wheelHoldUntilRef.current = Date.now() + 1_500
      scroller.scrollLeft = Math.min(maxScroll, Math.max(0, scroller.scrollLeft + delta))
      syncScrollEdgeFlags()
    }
    scroller.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      scroller.removeEventListener('wheel', handleWheel)
    }
  }, [syncScrollEdgeFlags])

  // Auto-scroll overflowing waveform strip to follow the active playhead unless user is wheel-inspecting or dragging
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const maxScroll = scroller.scrollWidth - scroller.clientWidth
    if (maxScroll <= 1.5) return
    if (isScrubbing || Date.now() < wheelHoldUntilRef.current) return

    if (playbackState === 'playing') {
      const playheadPx = clampedRatio * scroller.scrollWidth
      const targetLeft = Math.min(maxScroll, Math.max(0, playheadPx - scroller.clientWidth * 0.45))
      if (Math.abs(scroller.scrollLeft - targetLeft) > 1.5) {
        scroller.scrollLeft = targetLeft
        syncScrollEdgeFlags()
      }
    } else if (playbackState === 'idle' && scroller.scrollLeft > 0) {
      scroller.scrollLeft = 0
      syncScrollEdgeFlags()
    }
  }, [clampedRatio, isScrubbing, playbackState, syncScrollEdgeFlags])

  const resolveTargetMsFromClientX = useCallback(
    (clientX: number): number => {
      const track = trackRef.current
      if (!track) return span.startMs
      const rect = track.getBoundingClientRect()
      if (rect.width <= 0) return span.startMs
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
      return Math.round(span.startMs + ratio * (span.endMs - span.startMs))
    },
    [span.endMs, span.startMs],
  )

  const handleTrackPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      scrubbingPointerIdRef.current = event.pointerId
      setIsScrubbing(true)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Ignore synthetic pointer events without capture support.
      }
      const targetMs = resolveTargetMsFromClientX(event.clientX)
      onScrubSlice(sliceKey, span.startMs, span.endMs, targetMs, false)
    },
    [onScrubSlice, resolveTargetMsFromClientX, sliceKey, span.endMs, span.startMs],
  )

  const handleTrackPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (scrubbingPointerIdRef.current !== event.pointerId) return
      event.stopPropagation()
      const scroller = scrollerRef.current
      if (scroller && scroller.scrollWidth > scroller.clientWidth + 1.5) {
        const sRect = scroller.getBoundingClientRect()
        const maxScroll = scroller.scrollWidth - scroller.clientWidth
        if (event.clientX < sRect.left + 14 && scroller.scrollLeft > 0) {
          scroller.scrollLeft = Math.max(0, scroller.scrollLeft - 8)
          syncScrollEdgeFlags()
        } else if (event.clientX > sRect.right - 14 && scroller.scrollLeft < maxScroll) {
          scroller.scrollLeft = Math.min(maxScroll, scroller.scrollLeft + 8)
          syncScrollEdgeFlags()
        }
      }
      const targetMs = resolveTargetMsFromClientX(event.clientX)
      onScrubSlice(sliceKey, span.startMs, span.endMs, targetMs, false)
    },
    [onScrubSlice, resolveTargetMsFromClientX, sliceKey, span.endMs, span.startMs, syncScrollEdgeFlags],
  )

  const finishTrackPointerScrub = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, commitPlay: boolean) => {
      if (scrubbingPointerIdRef.current !== event.pointerId) return
      event.stopPropagation()
      scrubbingPointerIdRef.current = null
      setIsScrubbing(false)
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      } catch {
        // Ignore release errors.
      }
      const targetMs = resolveTargetMsFromClientX(event.clientX)
      onScrubSlice(sliceKey, span.startMs, span.endMs, targetMs, commitPlay)
    },
    [onScrubSlice, resolveTargetMsFromClientX, sliceKey, span.endMs, span.startMs],
  )

  const handleTrackKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const spanDuration = Math.max(100, span.endMs - span.startMs)
      const currentOffsetMs = showActiveProgress ? clampedRatio * spanDuration : 0
      let nextOffsetMs: number | null = null
      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        nextOffsetMs = Math.max(0, currentOffsetMs - 1_000)
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        nextOffsetMs = Math.min(spanDuration, currentOffsetMs + 1_000)
      } else if (event.key === 'Home') {
        nextOffsetMs = 0
      } else if (event.key === 'End') {
        nextOffsetMs = Math.max(0, spanDuration - 60)
      }
      if (nextOffsetMs === null) return
      event.preventDefault()
      event.stopPropagation()
      onScrubSlice(sliceKey, span.startMs, span.endMs, span.startMs + nextOffsetMs, true)
    },
    [clampedRatio, onScrubSlice, showActiveProgress, sliceKey, span.endMs, span.startMs],
  )

  const trackStyle = {
    '--hbs-wave-progress': Number(clampedRatio.toFixed(4)),
  } as CSSProperties

  return (
    <div
      className="hbs-voice-utterance-media"
      data-utterance-control="true"
      onClick={(event) => event.stopPropagation()}
    >
      <div
        ref={scrollerRef}
        className="hbs-voice-wave-scroller"
        data-more-start={moreStart ? 'true' : undefined}
        data-more-end={moreEnd ? 'true' : undefined}
        onScroll={syncScrollEdgeFlags}
      >
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          className="hbs-voice-wave-track"
          aria-label={uiText('{{speaker}}语音进度（第 {{turn}} 轮）', {
            speaker: speakerLabel,
            turn: turnIndex + 1,
          })}
          aria-valuemin={0}
          aria-valuemax={Number(durationSec.toFixed(1))}
          aria-valuenow={Number((showActiveProgress ? clampedRatio * durationSec : 0).toFixed(1))}
          aria-valuetext={`${formatCompactUtteranceSeconds(displaySeconds)} / ${formatCompactUtteranceSeconds(totalSeconds)}`}
          style={trackStyle}
          onMouseDown={focusOnPointerDownWithoutScroll}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={(e) => finishTrackPointerScrub(e, true)}
          onPointerCancel={(e) => finishTrackPointerScrub(e, false)}
          onKeyDown={handleTrackKeyDown}
        >
          {bars.map((heightPct, idx) => {
            const barRatio = (idx + 0.5) / bars.length
            const isPlayed = showActiveProgress && barRatio <= clampedRatio
            return (
              <span
                key={idx}
                className="hbs-voice-wave-bar"
                data-played={isPlayed ? 'true' : undefined}
                style={{ blockSize: `${heightPct}%` }}
                aria-hidden="true"
              />
            )
          })}
          {showActiveProgress && (
            <span className="hbs-voice-wave-playhead" aria-hidden="true" />
          )}
        </div>
      </div>

      <button
        type="button"
        className="hbs-voice-wave-time-btn"
        aria-label={uiText('{{speaker}}原声回放（第 {{turn}} 轮，{{seconds}}秒）', {
          speaker: speakerLabel,
          turn: turnIndex + 1,
          seconds: totalSeconds,
        })}
        aria-pressed={playbackState === 'playing'}
        onMouseDown={focusOnPointerDownWithoutScroll}
        onClick={(event) => {
          event.stopPropagation()
          onToggleSlice(sliceKey, span.startMs, span.endMs)
        }}
      >
        {formatCompactUtteranceSeconds(showActiveProgress ? displaySeconds : totalSeconds)}
      </button>
    </div>
  )
})

export const LiveVoiceTranscriptCard = memo(function LiveVoiceTranscriptCard({
  sessionId,
  callId,
  callStartedAt,
  channelBadge,
  messages,
  turns,
}: LiveVoiceTranscriptCardProps) {
  const uiText = usePrototypeText()
  const ui = useWorkbenchUi()
  const panelId = useId()
  const sliderId = useId()
  const cardRef = useRef<HTMLElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const turnsScrollerRef = useRef<HTMLDivElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioLease = useRef<(() => void) | undefined>(undefined)
  const audioGeneration = useRef(0)
  const sliceEndSecRef = useRef<number | null>(null)
  const sliceStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rowPointerDownRef = useRef<{ x: number; y: number } | null>(null)
  const lastAutoScrolledRowKeyRef = useRef<string | null>(null)

  const [expanded, setExpanded] = useState(false)
  const [recordingMeta, setRecordingMeta] = useState<LiveVoiceCallRecordingMeta | null>(() =>
    getCachedCallRecordingMeta(sessionId, callId),
  )
  const [probingMeta, setProbingMeta] = useState<boolean>(() =>
    Boolean(sessionId && callId && !getCachedCallRecordingMeta(sessionId, callId)),
  )
  const [loadingAudio, setLoadingAudio] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [focusedSliceKey, setFocusedSliceKey] = useState<string | null>(null)
  const [currentSec, setCurrentSec] = useState(0)
  const [measuredDurationSec, setMeasuredDurationSec] = useState(0)
  const [playbackRate, setPlaybackRate] = useState<PlaybackRateOption>(1)

  const messageIdSet = useMemo(() => new Set(messages.map((m) => m.id)), [messages])
  const focusedMessageId = useWorkbenchStore((state) => state.chatMessageFocus.messageId)

  useEffect(() => {
    if (focusedMessageId && messageIdSet.has(focusedMessageId)) {
      setExpanded(true)
    }
  }, [focusedMessageId, messageIdSet])

  // React treats `hidden` as a boolean property (`hidden=""`), so set `hidden="until-found"` directly on the DOM node.
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    if (expanded) {
      panel.removeAttribute('hidden')
    } else {
      panel.setAttribute('hidden', 'until-found')
    }
  }, [expanded])

  // Synchronize aria-expanded when native Find-in-page reveals hidden="until-found" content
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return
    const handleBeforeMatch = () => {
      setExpanded(true)
    }
    panel.addEventListener('beforematch', handleBeforeMatch)
    return () => {
      panel.removeEventListener('beforematch', handleBeforeMatch)
    }
  }, [])

  const clearSliceStopTimer = useCallback(() => {
    if (sliceStopTimerRef.current !== null) {
      clearTimeout(sliceStopTimerRef.current)
      sliceStopTimerRef.current = null
    }
  }, [])

  const pauseCardPlayback = useCallback(() => {
    clearSliceStopTimer()
    setPlaying(false)
    if (audioRef.current) {
      try {
        audioRef.current.pause()
      } catch {
        // Ignore detached audio pause errors.
      }
    }
  }, [clearSliceStopTimer])

  const resetCardPlayback = useCallback(() => {
    clearSliceStopTimer()
    sliceEndSecRef.current = null
    setFocusedSliceKey(null)
    setPlaying(false)
    if (audioRef.current) {
      try {
        audioRef.current.pause()
      } catch {
        // Ignore detached audio pause errors.
      }
    }
  }, [clearSliceStopTimer])

  useEffect(() => {
    const unregister = registerExclusiveVoicePlaybackStopper(resetCardPlayback)
    return () => {
      unregister()
      audioGeneration.current++
      resetCardPlayback()
      if (audioRef.current) {
        try {
          audioRef.current.onended = null
          audioRef.current.ontimeupdate = null
          audioRef.current.onloadedmetadata = null
          audioRef.current.onerror = null
          audioRef.current.removeAttribute('src')
        } catch {
          // Ignore cleanup errors.
        }
        audioRef.current = null
      }
      audioLease.current?.()
      audioLease.current = undefined
    }
  }, [resetCardPlayback, sessionId, callId])

  // Smooth 60fps playhead sync while actively playing
  useEffect(() => {
    if (!playing || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      return
    }
    let rafId = 0
    const tick = () => {
      const audio = audioRef.current
      if (audio) {
        const nowSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
        setCurrentSec((prev) => (Math.abs(prev - nowSec) >= 0.015 ? nowSec : prev))
        if (sliceEndSecRef.current !== null && nowSec >= sliceEndSecRef.current - 0.02) {
          resetCardPlayback()
          return
        }
      }
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
    }
  }, [playing, resetCardPlayback])

  // Refresh metadata whenever recording cache updates
  useEffect(() => {
    const initial = getCachedCallRecordingMeta(sessionId, callId)
    setRecordingMeta(initial)
    if (initial) {
      setProbingMeta(false)
    } else {
      setProbingMeta(Boolean(sessionId && callId))
    }
    if (!sessionId || !callId) return
    return subscribeLiveVoiceRecordingCache(() => {
      const updated = getCachedCallRecordingMeta(sessionId, callId)
      if (updated) {
        setRecordingMeta(updated)
        setProbingMeta(false)
      }
    })
  }, [callId, sessionId])

  // Defer probing recording metadata until the card approaches the viewport (or immediately when expanded)
  useEffect(() => {
    if (!sessionId || !callId) {
      setProbingMeta(false)
      return
    }
    const cached = getCachedCallRecordingMeta(sessionId, callId)
    if (cached) {
      setRecordingMeta(cached)
      setProbingMeta(false)
      return
    }
    let cancelled = false
    const runProbe = () => {
      setProbingMeta(true)
      void probeCallRecordingMetadata(sessionId, callId)
        .then((meta) => {
          if (!cancelled) {
            setRecordingMeta(meta)
            setProbingMeta(false)
          }
        })
        .catch(() => {
          if (!cancelled) setProbingMeta(false)
        })
    }

    const node = cardRef.current
    if (expanded || !node || typeof IntersectionObserver === 'undefined') {
      runProbe()
      return () => {
        cancelled = true
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect()
          runProbe()
        }
      },
      { rootMargin: '240px 0px' },
    )
    observer.observe(node)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [callId, expanded, sessionId])

  const [selectedVideo, setSelectedVideo] = useState<number | null>(null)
  useEffect(() => { setSelectedVideo(null) }, [sessionId, callId])
  const segments = recordingMeta?.videoSegments ?? []
  const video = segments.find(item => item.index === selectedVideo)
  const hasRecordingAudio = Boolean(recordingMeta?.found && recordingMeta.hasAudio)

  // Hydrate real acoustic decibel peaks for existing persisted WebM recordings when expanded
  useEffect(() => {
    if (!expanded || !hasRecordingAudio || !sessionId || !callId) return
    if (recordingMeta?.spans.every((s) => Boolean(s.peaks && s.peaks.length > 0))) return
    void hydrateCallRecordingSpanPeaks(sessionId, callId)
  }, [callId, expanded, hasRecordingAudio, recordingMeta?.spans, sessionId])

  const fallbackDurationMs = useMemo(() => {
    if (messages.length < 2) return 0
    const firstTs = messages[0]?.timestamp ?? callStartedAt
    const lastTs = messages[messages.length - 1]?.timestamp ?? firstTs
    return Math.max(0, lastTs - firstTs)
  }, [callStartedAt, messages])

  const effectiveDurationSec = useMemo(() => {
    if (measuredDurationSec > 0 && Number.isFinite(measuredDurationSec)) {
      return measuredDurationSec
    }
    if (recordingMeta?.durationMs && recordingMeta.durationMs > 0) {
      return recordingMeta.durationMs / 1000
    }
    return fallbackDurationMs > 0 ? fallbackDurationMs / 1000 : 0
  }, [fallbackDurationMs, measuredDurationSec, recordingMeta?.durationMs])

  const ensureAudioElement = useCallback(async (): Promise<HTMLAudioElement | null> => {
    if (!sessionId || !callId) return null
    if (audioRef.current && audioRef.current.src) {
      return audioRef.current
    }
    setLoadingAudio(true)
    const generation = audioGeneration.current
    const release = retainCallRecordingAudio(sessionId, callId)
    try {
      const loaded = await ensureCallRecordingLoaded(sessionId, callId)
      if (!loaded || generation !== audioGeneration.current) return null
      if (audioRef.current?.src) return audioRef.current
      setRecordingMeta(loaded)
      setProbingMeta(false)
      const audio = new Audio(loaded.objectUrl)
      audio.preload = 'metadata'
      if ('preservesPitch' in audio) {
        audio.preservesPitch = true
      }
      audio.playbackRate = playbackRate
      audio.onloadedmetadata = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setMeasuredDurationSec(audio.duration)
        }
      }
      audio.ontimeupdate = () => {
        const nowSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
        setCurrentSec(nowSec)
        if (sliceEndSecRef.current !== null && nowSec >= sliceEndSecRef.current - 0.02) {
          resetCardPlayback()
        }
      }
      audio.onended = () => {
        resetCardPlayback()
        setCurrentSec(0)
      }
      audio.onerror = () => {
        resetCardPlayback()
        ui.notify(uiText('通话原声录音回放失败。'), 'error')
      }
      audioRef.current = audio
      audioLease.current = release
      return audio
    } finally {
      if (audioLease.current !== release) release()
      if (generation === audioGeneration.current) setLoadingAudio(false)
    }
  }, [callId, playbackRate, resetCardPlayback, sessionId, ui, uiText])

  const activeFullCallSliceKey = useMemo(() => {
    if (!hasRecordingAudio || focusedSliceKey !== null || (!playing && currentSec <= 0)) {
      return null
    }
    const currentMs = currentSec * 1000
    for (const turn of turns) {
      const userSpan = findRecordedTurnSpan(recordingMeta, 'user', turn.turnIndex)
      if (userSpan && currentMs >= userSpan.startMs && currentMs <= userSpan.endMs) {
        return `user:${turn.turnIndex}`
      }
      const assistantSpan = findRecordedTurnSpan(recordingMeta, 'assistant', turn.turnIndex)
      if (assistantSpan && currentMs >= assistantSpan.startMs && currentMs <= assistantSpan.endMs) {
        return `assistant:${turn.turnIndex}`
      }
    }
    return null
  }, [currentSec, focusedSliceKey, hasRecordingAudio, playing, recordingMeta, turns])

  // Keep the active utterance row visible inside the local transcript scroller during full-call playback
  useEffect(() => {
    if (!expanded || !playing || focusedSliceKey !== null || !activeFullCallSliceKey) {
      if (!playing) lastAutoScrolledRowKeyRef.current = null
      return
    }
    if (lastAutoScrolledRowKeyRef.current === activeFullCallSliceKey) return
    lastAutoScrolledRowKeyRef.current = activeFullCallSliceKey
    const scroller = turnsScrollerRef.current
    const rowEl = scroller?.querySelector<HTMLElement>(`[data-slice-key="${activeFullCallSliceKey}"]`)
    revealElementWithinScroller(scroller, rowEl, 'y')
  }, [activeFullCallSliceKey, expanded, focusedSliceKey, playing])

  const startSlicePlaybackRange = useCallback(
    async (sliceKey: string, fromMs: number, endMs: number) => {
      pauseCardPlayback()
      claimExclusiveVoicePlayback(resetCardPlayback)
      const audio = await ensureAudioElement()
      if (!audio) {
        ui.notify(uiText('未找到该通话的本地原声录音。'), 'warning')
        return
      }
      const startSec = Math.max(0, fromMs / 1000)
      const endSec = Math.max(startSec + 0.05, endMs / 1000)
      sliceEndSecRef.current = endSec
      setFocusedSliceKey(sliceKey)
      audio.playbackRate = playbackRate
      try {
        audio.currentTime = startSec
        setCurrentSec(startSec)
      } catch {
        // Ignore synchronous seek restriction.
      }
      try {
        setPlaying(true)
        await audio.play()
        const waitMs = Math.max(80, Math.ceil(((endSec - startSec) * 1000) / playbackRate + 80))
        sliceStopTimerRef.current = setTimeout(() => {
          resetCardPlayback()
        }, waitMs)
      } catch (err) {
        resetCardPlayback()
        ui.notify(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    [ensureAudioElement, pauseCardPlayback, playbackRate, resetCardPlayback, ui, uiText],
  )

  const handleToggleFullPlay = useCallback(async () => {
    if (playing && focusedSliceKey === null) {
      pauseCardPlayback()
      return
    }
    pauseCardPlayback()
    claimExclusiveVoicePlayback(resetCardPlayback)
    const audio = await ensureAudioElement()
    if (!audio) {
      ui.notify(uiText('未找到该通话的本地原声录音。'), 'warning')
      return
    }
    sliceEndSecRef.current = null
    setFocusedSliceKey(null)
    audio.playbackRate = playbackRate
    if (effectiveDurationSec > 0 && audio.currentTime >= effectiveDurationSec - 0.15) {
      try {
        audio.currentTime = 0
        setCurrentSec(0)
      } catch {
        // Ignore seek errors before readyState.
      }
    }
    try {
      setPlaying(true)
      await audio.play()
    } catch (err) {
      resetCardPlayback()
      ui.notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }, [
    effectiveDurationSec,
    ensureAudioElement,
    focusedSliceKey,
    pauseCardPlayback,
    playbackRate,
    playing,
    resetCardPlayback,
    ui,
    uiText,
  ])

  const handleToggleSlice = useCallback(
    (sliceKey: string, startMs: number, endMs: number) => {
      const isPlayingThisRow = playing
        && (focusedSliceKey === sliceKey || (focusedSliceKey === null && activeFullCallSliceKey === sliceKey))
      if (isPlayingThisRow) {
        pauseCardPlayback()
        setFocusedSliceKey(sliceKey)
        sliceEndSecRef.current = Math.max(startMs / 1000 + 0.05, endMs / 1000)
        return
      }
      const nowMs = currentSec * 1000
      const canResumeMidSlice = !playing
        && focusedSliceKey === sliceKey
        && nowMs >= startMs
        && nowMs < endMs - 80
      void startSlicePlaybackRange(sliceKey, canResumeMidSlice ? nowMs : startMs, endMs)
    },
    [activeFullCallSliceKey, currentSec, focusedSliceKey, pauseCardPlayback, playing, startSlicePlaybackRange],
  )

  const handleScrubSlice = useCallback(
    (sliceKey: string, startMs: number, endMs: number, targetMs: number, commitPlay: boolean) => {
      const clampedMs = Math.min(Math.max(startMs, endMs - 20), Math.max(startMs, targetMs))
      const nextSec = clampedMs / 1000

      // During active full-call playback, scrubbing a row's waveform seeks smoothly within full-call mode
      if (playing && focusedSliceKey === null) {
        setCurrentSec(nextSec)
        if (audioRef.current) {
          try {
            audioRef.current.currentTime = nextSec
          } catch {
            // Ignore seek errors before readyState.
          }
        }
        return
      }

      if (!commitPlay) {
        clearSliceStopTimer()
        setFocusedSliceKey(sliceKey)
        sliceEndSecRef.current = Math.max(startMs / 1000 + 0.05, endMs / 1000)
        setCurrentSec(nextSec)
        if (audioRef.current) {
          try {
            audioRef.current.currentTime = nextSec
          } catch {
            // Ignore seek errors while dragging before metadata.
          }
        }
        return
      }

      void startSlicePlaybackRange(sliceKey, clampedMs, endMs)
    },
    [clearSliceStopTimer, focusedSliceKey, playing, startSlicePlaybackRange],
  )

  const handleUtteranceRowPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    rowPointerDownRef.current = { x: event.clientX, y: event.clientY }
  }, [])

  const handleUtteranceRowClick = useCallback(
    (
      event: ReactMouseEvent<HTMLDivElement>,
      sliceKey: string,
      span: LiveVoiceRecordingSpanDto | null,
    ) => {
      if (!span) return
      const targetEl = event.target as HTMLElement | null
      if (targetEl?.closest('[data-utterance-control="true"], button, input, a')) {
        return
      }
      const downPos = rowPointerDownRef.current
      rowPointerDownRef.current = null
      if (downPos && Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y) > 5) {
        return
      }
      if (hasTextSelectionInside(event.currentTarget)) {
        return
      }
      handleToggleSlice(sliceKey, span.startMs, span.endMs)
    },
    [handleToggleSlice],
  )

  const handleScrubChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const nextSec = Number(event.target.value)
      if (!Number.isFinite(nextSec)) return
      clearSliceStopTimer()
      sliceEndSecRef.current = null
      setFocusedSliceKey(null)
      setCurrentSec(nextSec)
      if (audioRef.current) {
        try {
          audioRef.current.currentTime = nextSec
        } catch {
          // Ignore seek errors when unloaded.
        }
      }
    },
    [clearSliceStopTimer],
  )

  const handleCyclePlaybackRate = useCallback(() => {
    const currentIdx = PLAYBACK_RATES.indexOf(playbackRate)
    const nextRate = PLAYBACK_RATES[(currentIdx + 1) % PLAYBACK_RATES.length]!
    setPlaybackRate(nextRate)
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate
      if (playing && sliceEndSecRef.current !== null) {
        clearSliceStopTimer()
        const remainingMs = Math.max(
          80,
          Math.ceil(((sliceEndSecRef.current - audioRef.current.currentTime) * 1000) / nextRate + 80),
        )
        sliceStopTimerRef.current = setTimeout(() => {
          resetCardPlayback()
        }, remainingMs)
      }
    }
  }, [clearSliceStopTimer, playbackRate, playing, resetCardPlayback])

  const startedTimeLabel = useMemo(
    () =>
      new Date(callStartedAt).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
      }),
    [callStartedAt],
  )

  const durationMsForHeader = recordingMeta?.durationMs && recordingMeta.durationMs > 0
    ? recordingMeta.durationMs
    : fallbackDurationMs

  const headerMetaParts = useMemo(() => {
    const parts = [startedTimeLabel]
    if (durationMsForHeader > 0) {
      parts.push(formatDurationBadge(durationMsForHeader, uiText))
    }
    parts.push(uiText('{{count}} 轮对话', { count: turns.length }))
    return parts.join(' · ')
  }, [durationMsForHeader, startedTimeLabel, turns.length, uiText])

  const results = useMemo(() => {
    const byRequest = new Map<string, LiveVoiceTaskResult>()
    const captions = new Set<string>()
    for (const message of messages) {
      if (message.role !== 'assistant') continue
      const meta = readLiveVoiceCallTurnMetadata(message.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])
      if (meta?.callId !== callId) continue
      if (!meta.syntheticAssistantPlaceholder) captions.add(taskSummaryKey(message.content))
      for (const result of meta.taskResults ?? []) byRequest.set(result.requestId, result)
    }
    const results = [...byRequest.values()]
    return { missing: results.filter(item => !captions.has(taskSummaryKey(item.summary))), latest: results.at(-1) }
  }, [messages, callId])
  const summaryPreview = useMemo(() => results.latest && results.latest === results.missing.at(-1)
    ? results.latest.summary : buildCallSummaryPreview(turns), [results, turns])
  const { route, switches } = useMemo(() => callModelChanges(turns), [turns])
  const allowTtsFallback =
    !probingMeta
    && !hasRecordingAudio
    && typeof window !== 'undefined'
    && typeof window.workbench?.synthesizeSpeech === 'function'

  const sliderMax = effectiveDurationSec > 0 ? Number(effectiveDurationSec.toFixed(2)) : 1
  const clampedCurrent = Math.min(sliderMax, Math.max(0, Number(currentSec.toFixed(2))))
  const sliderStyle = {
    '--attr-min': 0,
    '--attr-max': sliderMax,
    '--control-value': clampedCurrent,
  } as CSSProperties

  const resolveRowPlaybackVisual = (
    sliceKey: string,
    span: LiveVoiceRecordingSpanDto | null,
  ): {
    readonly state: UtterancePlaybackState
    readonly progressRatio: number
    readonly displaySeconds: number
    readonly totalSeconds: number
  } => {
    if (!span) {
      return { state: 'idle', progressRatio: 0, displaySeconds: 0, totalSeconds: 0 }
    }
    const spanDurationMs = Math.max(100, span.endMs - span.startMs)
    const totalSeconds = Math.max(1, Math.round(spanDurationMs / 1000))
    const isFocusedRow = focusedSliceKey !== null
      ? focusedSliceKey === sliceKey
      : activeFullCallSliceKey === sliceKey
    if (!isFocusedRow) {
      return { state: 'idle', progressRatio: 0, displaySeconds: totalSeconds, totalSeconds }
    }
    const elapsedMs = Math.min(spanDurationMs, Math.max(0, currentSec * 1000 - span.startMs))
    const progressRatio = elapsedMs / spanDurationMs
    const displaySeconds = Math.min(totalSeconds, Math.max(0, Math.floor(elapsedMs / 1000)))
    return {
      state: playing ? 'playing' : 'paused',
      progressRatio,
      displaySeconds,
      totalSeconds,
    }
  }

  return (
    <article
      ref={cardRef}
      className="hbs-voice-transcript-card"
      data-hbs-voice-call-card={callId}
      aria-label={uiText('实时语音通话记录')}
    >
      <header className="hbs-voice-transcript-card__header">
        <div
          className="hbs-voice-transcript-card__identity"
          data-hbs-tooltip={switches.size ? route : channelBadge || undefined}
        >
          <span className="hbs-voice-transcript-card__badge-icon" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M3 6.5v3M6.2 4v8M9.5 5.2v5.6M12.8 6.8v2.4"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="hbs-voice-transcript-card__title">
            {uiText('实时语音通话记录')}
          </span>
          <span className="hbs-voice-transcript-card__meta">{headerMetaParts}</span>
        </div>

        {segments.length > 0 && (
          <button type="button" className="hbs-voice-video-btn" aria-expanded={!!video}
            onClick={() => {
              setSelectedVideo(video ? null : segments[0]!.index)
              if (!video && sessionId) void refreshCallVideo(sessionId, callId).catch(() => {})
            }}>
            {uiText(video ? '收起录制画面' : '查看录制画面')}
          </button>
        )}
        <button
          type="button"
          className="hbs-voice-transcript-card__toggle-btn"
          aria-label={uiText('通话记录明细')}
          aria-expanded={expanded}
          aria-controls={panelId}
          data-hbs-tooltip={expanded ? uiText('收起记录') : uiText('展开记录')}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="hbs-voice-transcript-card__chevron" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path
                d="M3.5 5.25L7 8.75L10.5 5.25"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
        </button>
      </header>

      {video && (
        <div className="hbs-voice-video-player">
          {segments.length > 1 && <div className="hbs-voice-video-segments">
            {segments.map(item => (
              <button key={item.index} type="button" className="hbs-voice-video-btn"
                aria-pressed={item.index === selectedVideo} onClick={() => setSelectedVideo(item.index)}>
                {uiText('片段')} {item.index} · {item.sourceKind === 'screen' ? uiText('整个屏幕') : item.title || uiText('画面')}
                {' · '}{formatClockSeconds(item.durationMs / 1000)}
              </button>
            ))}
          </div>}
          <video key={video.index} controls preload="metadata" src={video.url} aria-label={uiText('录制画面')} />
        </div>
      )}

      {!expanded && switches.size > 0 && (
        <p className="hbs-voice-transcript-card__route" data-hbs-tooltip={route}>
          {uiText('通话模型')} · <bdi>{route}</bdi>
        </p>
      )}
      {!expanded && summaryPreview && (
        <p className="hbs-voice-transcript-card__summary">{summaryPreview}</p>
      )}

      {hasRecordingAudio && (
        <div className="hbs-voice-transcript-card__player">
          <button
            type="button"
            className="hbs-voice-transcript-card__play-btn"
            disabled={loadingAudio}
            aria-label={playing && focusedSliceKey === null ? uiText('暂停通话录音') : uiText('播放整通录音')}
            onClick={() => {
              void handleToggleFullPlay()
            }}
          >
            <span aria-hidden="true">{playing && focusedSliceKey === null ? '⏸' : '▶'}</span>
          </button>

          <span className="hbs-voice-transcript-card__time">
            {`${formatClockSeconds(clampedCurrent)} / ${formatClockSeconds(effectiveDurationSec)}`}
          </span>

          <input
            id={sliderId}
            type="range"
            className="hbs-voice-transcript-card__slider"
            aria-label={uiText('通话回放进度')}
            aria-valuetext={`${formatClockSeconds(clampedCurrent)} / ${formatClockSeconds(effectiveDurationSec)}`}
            min={0}
            max={sliderMax}
            step={0.05}
            value={clampedCurrent}
            style={sliderStyle}
            onChange={handleScrubChange}
          />

          <button
            type="button"
            className="hbs-voice-transcript-card__rate-btn"
            aria-label={uiText('切换回放倍速')}
            onClick={handleCyclePlaybackRate}
          >
            {`${playbackRate}x`}
          </button>
        </div>
      )}

      <div id={panelId} ref={panelRef}>
        <div ref={turnsScrollerRef} className="hbs-voice-transcript-card__turns">
          {turns.map((turn) => {
            const switchedTo = switches.get(turn.turnIndex)
            const rawUserMsg = turn.userMessage
            const userMeta = readLiveVoiceCallTurnMetadata(rawUserMsg?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])
            const isSyntheticUser = Boolean(userMeta?.syntheticUserPlaceholder)
            const userLabel = userMeta?.unverifiedInput ? uiText('待确认') : uiText('我')
            const userMsg = isSyntheticUser ? undefined : rawUserMsg
            const visibleAssistantMsgs = turn.assistantMessages.filter(
              (m) =>
                !readLiveVoiceCallTurnMetadata(m.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY])
                  ?.syntheticAssistantPlaceholder,
            )
            const assistantCombinedText = visibleAssistantMsgs
              .map((m) => m.content.trim())
              .filter(Boolean)
              .join('\n\n')
            const primaryAssistant = visibleAssistantMsgs[visibleAssistantMsgs.length - 1]
            const userSpan = hasRecordingAudio
              ? findRecordedTurnSpan(recordingMeta, 'user', turn.turnIndex)
              : null
            const assistantSpan = hasRecordingAudio
              ? findRecordedTurnSpan(recordingMeta, 'assistant', turn.turnIndex)
              : null
            const userSliceKey = `user:${turn.turnIndex}`
            const assistantSliceKey = `assistant:${turn.turnIndex}`
            const userVisual = resolveRowPlaybackVisual(userSliceKey, userSpan)
            const assistantVisual = resolveRowPlaybackVisual(assistantSliceKey, assistantSpan)

            return (
              <div key={`${callId}-turn-${turn.turnIndex}`} style={{ display: 'contents' }}>
                {switchedTo && (
                  <div className="hbs-voice-transcript-card__model-switch">
                    {uiText('通话模型已切换到 {{model}}', { model: switchedTo })}
                  </div>
                )}
                {isSyntheticUser && rawUserMsg && (
                  <span hidden data-message-id={rawUserMsg.id} />
                )}

                {userMsg && userMsg.content.trim() && (
                  <div
                    className="hbs-voice-transcript-card__utterance"
                    data-role="user"
                    data-message-id={userMsg.id}
                    data-slice-key={userSliceKey}
                    data-has-audio={userSpan ? 'true' : undefined}
                    data-playback-state={userVisual.state !== 'idle' ? userVisual.state : undefined}
                    data-active-slice={userVisual.state === 'playing' ? 'true' : undefined}
                    onPointerDown={userSpan ? handleUtteranceRowPointerDown : undefined}
                    onClick={
                      userSpan
                        ? (event) => handleUtteranceRowClick(event, userSliceKey, userSpan)
                        : undefined
                    }
                  >
                    <span className="hbs-voice-transcript-card__speaker">{userLabel}</span>
                    <p className="hbs-voice-transcript-card__text">{userMsg.content.trim()}</p>
                    {userSpan ? (
                      <UtteranceWaveformControl
                        sliceKey={userSliceKey}
                        speakerLabel={userLabel}
                        turnIndex={turn.turnIndex}
                        span={userSpan}
                        playbackState={userVisual.state}
                        progressRatio={userVisual.progressRatio}
                        displaySeconds={userVisual.displaySeconds}
                        totalSeconds={userVisual.totalSeconds}
                        onToggleSlice={handleToggleSlice}
                        onScrubSlice={handleScrubSlice}
                      />
                    ) : (
                      <span />
                    )}
                  </div>
                )}

                {turn.assistantMessages
                  .filter((m) => !visibleAssistantMsgs.includes(m))
                  .map((hiddenMsg) => (
                    <span key={hiddenMsg.id} hidden data-message-id={hiddenMsg.id} />
                  ))}

                {primaryAssistant && assistantCombinedText && (
                  <div
                    className="hbs-voice-transcript-card__utterance"
                    data-role="assistant"
                    data-message-id={primaryAssistant.id}
                    data-slice-key={assistantSliceKey}
                    data-has-audio={assistantSpan ? 'true' : undefined}
                    data-playback-state={
                      assistantVisual.state !== 'idle' ? assistantVisual.state : undefined
                    }
                    data-active-slice={assistantVisual.state === 'playing' ? 'true' : undefined}
                    onPointerDown={assistantSpan ? handleUtteranceRowPointerDown : undefined}
                    onClick={
                      assistantSpan
                        ? (event) => handleUtteranceRowClick(event, assistantSliceKey, assistantSpan)
                        : undefined
                    }
                  >
                    {visibleAssistantMsgs.slice(0, -1).map((extraMsg) => (
                      <span key={extraMsg.id} hidden data-message-id={extraMsg.id} />
                    ))}
                    <span className="hbs-voice-transcript-card__speaker">{uiText('助手')}</span>
                    <p className="hbs-voice-transcript-card__text">{assistantCombinedText}</p>
                    {assistantSpan ? (
                      <UtteranceWaveformControl
                        sliceKey={assistantSliceKey}
                        speakerLabel={uiText('助手')}
                        turnIndex={turn.turnIndex}
                        span={assistantSpan}
                        playbackState={assistantVisual.state}
                        progressRatio={assistantVisual.progressRatio}
                        displaySeconds={assistantVisual.displaySeconds}
                        totalSeconds={assistantVisual.totalSeconds}
                        onToggleSlice={handleToggleSlice}
                        onScrubSlice={handleScrubSlice}
                      />
                    ) : allowTtsFallback ? (
                      <UtteranceFallbackSpeakButton
                        replyId={primaryAssistant.id}
                        text={assistantCombinedText}
                        sessionId={sessionId}
                      />
                    ) : (
                      <span />
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {results.missing.map(item => (
            <div className="hbs-voice-transcript-card__utterance" data-role="result" key={item.requestId}>
              <span className="hbs-voice-transcript-card__speaker">{uiText('任务结果')}</span>
              <p className="hbs-voice-transcript-card__text">{item.summary}</p>
            </div>
          ))}
        </div>
      </div>
    </article>
  )
})
