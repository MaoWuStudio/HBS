// SPDX-License-Identifier: MPL-2.0
import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
  resolveLiveVoiceTranscriptMode,
  type LiveVoiceTranscriptMode,
} from '@shared/contracts/modalityRouting'

let currentTranscriptMode: LiveVoiceTranscriptMode = DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE
let hydratedFromHost = false
let hydrationInFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): LiveVoiceTranscriptMode {
  return currentTranscriptMode
}

export function publishLiveVoiceTranscriptMode(mode: unknown): void {
  const resolved = resolveLiveVoiceTranscriptMode(mode, DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE)
  hydratedFromHost = true
  if (resolved === currentTranscriptMode) return
  currentTranscriptMode = resolved
  for (const listener of [...listeners]) {
    listener()
  }
}

export function hydrateLiveVoiceTranscriptModeFromHost(): Promise<void> {
  if (hydratedFromHost) return Promise.resolve()
  if (hydrationInFlight) return hydrationInFlight
  if (typeof window === 'undefined' || typeof window.workbench?.getModalitySettings !== 'function') {
    return Promise.resolve()
  }
  hydrationInFlight = window.workbench
    .getModalitySettings()
    .then((snapshot) => {
      if (!hydratedFromHost) {
        publishLiveVoiceTranscriptMode(snapshot?.voice?.live?.transcriptMode)
      }
    })
    .catch(() => {})
    .finally(() => {
      hydrationInFlight = null
    })
  return hydrationInFlight
}

export function useLiveVoiceTranscriptMode(shouldHydrate = true): LiveVoiceTranscriptMode {
  const mode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    if (shouldHydrate) {
      void hydrateLiveVoiceTranscriptModeFromHost()
    }
  }, [shouldHydrate])
  return mode
}

export function __resetLiveVoiceTranscriptPreferencesForTests(): void {
  currentTranscriptMode = DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE
  hydratedFromHost = false
  hydrationInFlight = null
}
