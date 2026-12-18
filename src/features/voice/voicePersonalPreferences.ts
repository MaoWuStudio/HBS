// SPDX-License-Identifier: MPL-2.0
import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceVocabularyList,
  resolveVoiceRecognitionLanguage,
  type VoiceRecognitionLanguage,
  type VoiceSettingsSnapshotDto,
} from '@shared/contracts/modalityRouting'

export interface VoicePersonalPreferencesSnapshot {
  readonly automaticAvailability?: VoiceSettingsSnapshotDto['automaticAvailability']
  readonly speechExecution?: string
  readonly liveExecution?: string
  readonly microphoneDeviceId: string
  readonly recognitionLanguage: VoiceRecognitionLanguage
  readonly dictationBufferEnabled: boolean
  readonly vocabulary: readonly string[]
}

const DEFAULT_SNAPSHOT: VoicePersonalPreferencesSnapshot = Object.freeze({
  microphoneDeviceId: DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  recognitionLanguage: DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  dictationBufferEnabled: true,
  vocabulary: Object.freeze([]),
})

let currentSnapshot: VoicePersonalPreferencesSnapshot = DEFAULT_SNAPSHOT
let hydratedFromHost = false
let hydrationInFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getVoicePersonalPreferences(): VoicePersonalPreferencesSnapshot {
  return currentSnapshot
}

function snapshotsEqual(
  a: VoicePersonalPreferencesSnapshot,
  b: VoicePersonalPreferencesSnapshot,
): boolean {
  if (
    a.microphoneDeviceId !== b.microphoneDeviceId
    || a.speechExecution !== b.speechExecution || a.liveExecution !== b.liveExecution
    || a.automaticAvailability?.stt !== b.automaticAvailability?.stt
    || a.automaticAvailability?.tts !== b.automaticAvailability?.tts
    || a.automaticAvailability?.live !== b.automaticAvailability?.live
    || a.recognitionLanguage !== b.recognitionLanguage
    || a.dictationBufferEnabled !== b.dictationBufferEnabled
    || a.vocabulary.length !== b.vocabulary.length
  ) {
    return false
  }
  return a.vocabulary.every((term, idx) => term === b.vocabulary[idx])
}

export function publishVoicePersonalPreferences(
  voice: VoiceSettingsSnapshotDto | Partial<VoicePersonalPreferencesSnapshot> | null | undefined,
): void {
  if (!voice) return
  hydratedFromHost = true
  const isSnapshotDto = 'speechToText' in voice && Boolean(voice.speechToText)
  const stt = isSnapshotDto ? (voice as VoiceSettingsSnapshotDto).speechToText : undefined
  const partial = !isSnapshotDto ? (voice as Partial<VoicePersonalPreferencesSnapshot>) : undefined

  const next: VoicePersonalPreferencesSnapshot = Object.freeze({
    automaticAvailability: voice.automaticAvailability ?? currentSnapshot.automaticAvailability,
    speechExecution: stt?.execution ?? currentSnapshot.speechExecution,
    liveExecution: 'live' in voice ? voice.live?.execution : currentSnapshot.liveExecution,
    microphoneDeviceId: voice.microphoneDeviceId !== undefined
      ? normalizeVoiceMicrophoneDeviceId(voice.microphoneDeviceId, DEFAULT_VOICE_MICROPHONE_DEVICE_ID)
      : currentSnapshot.microphoneDeviceId,
    recognitionLanguage: stt?.recognitionLanguage !== undefined
      ? resolveVoiceRecognitionLanguage(stt.recognitionLanguage, DEFAULT_VOICE_RECOGNITION_LANGUAGE)
      : partial?.recognitionLanguage !== undefined
        ? resolveVoiceRecognitionLanguage(partial.recognitionLanguage, DEFAULT_VOICE_RECOGNITION_LANGUAGE)
        : currentSnapshot.recognitionLanguage,
    dictationBufferEnabled: stt?.dictationBufferEnabled !== undefined
      ? stt.dictationBufferEnabled !== false
      : partial?.dictationBufferEnabled !== undefined
        ? partial.dictationBufferEnabled !== false
        : currentSnapshot.dictationBufferEnabled,
    vocabulary: stt?.vocabulary !== undefined
      ? Object.freeze(normalizeVoiceVocabularyList(stt.vocabulary))
      : partial?.vocabulary !== undefined
        ? Object.freeze(normalizeVoiceVocabularyList(partial.vocabulary))
        : currentSnapshot.vocabulary,
  })
  if (snapshotsEqual(currentSnapshot, next)) return
  currentSnapshot = next
  for (const listener of [...listeners]) {
    listener()
  }
}

export function hydrateVoicePersonalPreferencesFromHost(force = false): Promise<void> {
  if (hydratedFromHost && !force) return Promise.resolve()
  if (hydrationInFlight && !force) return hydrationInFlight
  if (typeof window === 'undefined' || typeof window.workbench?.getModalitySettings !== 'function') {
    return Promise.resolve()
  }
  const promise = window.workbench
    .getModalitySettings()
    .then((snapshot) => {
      if (hydrationInFlight === promise && snapshot?.voice) {
        publishVoicePersonalPreferences(snapshot.voice)
      }
    })
    .catch(() => {})
    .finally(() => {
      if (hydrationInFlight === promise) {
        hydrationInFlight = null
      }
    })
  hydrationInFlight = promise
  return promise
}

export function useVoicePersonalPreferences(shouldHydrate = true): VoicePersonalPreferencesSnapshot {
  const snapshot = useSyncExternalStore(subscribe, getVoicePersonalPreferences, getVoicePersonalPreferences)
  useEffect(() => {
    if (shouldHydrate) {
      void hydrateVoicePersonalPreferencesFromHost()
    }
  }, [shouldHydrate])
  return snapshot
}

export function __resetVoicePersonalPreferencesForTests(): void {
  currentSnapshot = DEFAULT_SNAPSHOT
  hydratedFromHost = false
  hydrationInFlight = null
}
