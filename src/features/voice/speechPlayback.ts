// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import type { LiveVoiceCallTurnMetadata } from '@shared/contracts/modalityRouting'
import { evaluateRegexPipeline } from '@shared/regex'
import { getEffectiveRegexPacksSnapshot } from '@/features/regex/regexRulesStore'
import {
  claimExclusiveVoicePlayback,
  ensureCallRecordingLoaded,
  findRecordedTurnSpan,
  registerExclusiveVoicePlaybackStopper,
  retainCallRecordingAudio,
} from './liveVoiceRecordingPlayback'

export type ReplySpeechStatus = 'idle' | 'synthesizing' | 'playing'

interface ActivePlaybackState {
  readonly replyId: string | null
  readonly status: ReplySpeechStatus
}

let currentState: ActivePlaybackState = Object.freeze({
  replyId: null,
  status: 'idle',
})
let activeGeneration = 0
let activeAudio: HTMLAudioElement | null = null
let activeObjectUrl: string | null = null
let activeRecordingLease: (() => void) | undefined
let activeSliceStopTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function emit(next: ActivePlaybackState): void {
  if (currentState.replyId === next.replyId && currentState.status === next.status) return
  currentState = Object.freeze(next)
  for (const listener of [...listeners]) {
    listener()
  }
}

function disposeActiveAudio(): void {
  activeRecordingLease?.()
  activeRecordingLease = undefined
  if (activeSliceStopTimer !== null) {
    clearTimeout(activeSliceStopTimer)
    activeSliceStopTimer = null
  }
  if (activeAudio) {
    try {
      activeAudio.onended = null
      activeAudio.onerror = null
      activeAudio.ontimeupdate = null
      activeAudio.pause()
      activeAudio.removeAttribute('src')
    } catch {
      // Ignore cleanup errors on detached audio elements.
    }
    activeAudio = null
  }
  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl)
    } catch {
      // Ignore URL revocation errors in test environments.
    }
    activeObjectUrl = null
  }
}

export function stopActiveReplySpeech(): void {
  activeGeneration += 1
  disposeActiveAudio()
  emit({ replyId: null, status: 'idle' })
}

registerExclusiveVoicePlaybackStopper(stopActiveReplySpeech)

export async function toggleReplySpeech(input: {
  readonly replyId: string
  readonly text: string
  readonly voice?: string
  readonly sessionId?: string | null | undefined
  readonly liveVoiceTurn?: LiveVoiceCallTurnMetadata | null | undefined
  readonly onError?: ((message: string) => void) | undefined
}): Promise<void> {
  if (currentState.replyId === input.replyId && currentState.status !== 'idle') {
    stopActiveReplySpeech()
    return
  }

  stopActiveReplySpeech()
  claimExclusiveVoicePlayback(stopActiveReplySpeech)

  const generation = ++activeGeneration

  if (input.sessionId && input.liveVoiceTurn) {
    const release = retainCallRecordingAudio(input.sessionId, input.liveVoiceTurn.callId)
    try {
      const loaded = await ensureCallRecordingLoaded(input.sessionId, input.liveVoiceTurn.callId)
      if (generation !== activeGeneration) return
      const span = findRecordedTurnSpan(loaded, 'assistant', input.liveVoiceTurn.turnIndex)
      if (loaded && span) {
        const audio = new Audio(loaded.objectUrl)
        activeRecordingLease = release
        activeAudio = audio
        const startSec = Math.max(0, span.startMs / 1000)
        const endSec = Math.max(startSec + 0.05, span.endMs / 1000)
        try {
          audio.currentTime = startSec
        } catch {
          // Ignore synchronous currentTime setter restrictions before metadata load.
        }
        const finishSlice = () => {
          if (generation !== activeGeneration) return
          disposeActiveAudio()
          emit({ replyId: null, status: 'idle' })
        }
        audio.ontimeupdate = () => {
          if (audio.currentTime >= endSec - 0.02) {
            finishSlice()
          }
        }
        audio.onended = finishSlice
        audio.onerror = () => {
          if (generation !== activeGeneration) return
          disposeActiveAudio()
          emit({ replyId: null, status: 'idle' })
          input.onError?.('通话原声片段播放失败。')
        }
        emit({ replyId: input.replyId, status: 'playing' })
        await audio.play()
        if (generation !== activeGeneration) return
        const durationMs = Math.max(80, span.endMs - span.startMs + 60)
        activeSliceStopTimer = setTimeout(finishSlice, durationMs)
        return
      }
    } catch {
      if (generation !== activeGeneration) return
      disposeActiveAudio()
    } finally {
      if (activeRecordingLease !== release) release()
    }
  }

  if (typeof window === 'undefined' || typeof window.workbench?.synthesizeSpeech !== 'function') {
    emit({ replyId: null, status: 'idle' })
    input.onError?.('当前环境未挂载语音朗读服务。')
    return
  }

  emit({ replyId: input.replyId, status: 'synthesizing' })

  try {
    const ttsPacks = getEffectiveRegexPacksSnapshot()
    const projected = evaluateRegexPipeline({
      text: input.text,
      stage: 'tts',
      packs: ttsPacks,
      context: { sceneIds: ['chat'] },
    })
    const spokenText = projected.text.trim() ? projected.text : input.text
    const state = useWorkbenchStore.getState()
    const apiProvider = input.sessionId && input.sessionId === state.currentSessionId
      ? resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType)?.providerId : undefined
    const result = await window.workbench.synthesizeSpeech({
      text: spokenText,
      ...(apiProvider && { sessionAgentRoute: { apiProvider } }),
      ...(input.voice ? { voice: input.voice } : {}),
      sessionId: input.sessionId ?? undefined,
    })
    if (generation !== activeGeneration) return

    if (!result.ok || !result.audioBase64) {
      emit({ replyId: null, status: 'idle' })
      input.onError?.(result.error ?? '语音合成失败。')
      return
    }

    const bytes = Uint8Array.fromBase64(result.audioBase64)
    const blob = new Blob([bytes], { type: result.mimeType ?? 'audio/wav' })
    const objectUrl = URL.createObjectURL(blob)
    const audio = new Audio(objectUrl)
    activeObjectUrl = objectUrl
    activeAudio = audio

    audio.onended = () => {
      if (generation !== activeGeneration) return
      disposeActiveAudio()
      emit({ replyId: null, status: 'idle' })
    }
    audio.onerror = () => {
      if (generation !== activeGeneration) return
      disposeActiveAudio()
      emit({ replyId: null, status: 'idle' })
      input.onError?.('语音音频播放失败。')
    }

    emit({ replyId: input.replyId, status: 'playing' })
    await audio.play()
  } catch (error) {
    if (generation !== activeGeneration) return
    disposeActiveAudio()
    emit({ replyId: null, status: 'idle' })
    input.onError?.(error instanceof Error ? error.message : String(error))
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ActivePlaybackState {
  return currentState
}

export function useReplySpeechStatus(replyId: string): ReplySpeechStatus {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return snapshot.replyId === replyId ? snapshot.status : 'idle'
}
