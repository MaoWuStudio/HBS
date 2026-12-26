// SPDX-License-Identifier: MPL-2.0
import { useEffect, useSyncExternalStore } from 'react'
import {
  DEFAULT_VOICE_AUTO_START_VIDEO,
  DEFAULT_LIVE_VIDEO_RECORDING_ENABLED,
  DEFAULT_LIVE_VIDEO_SHARE_POLICY,
  DEFAULT_VOICE_CAMERA_DEVICE_ID,
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceVocabularyList,
  resolveLiveVideoSharePolicy,
  resolveVoiceRecognitionLanguage,
  type LiveVideoSharePolicy,
  type VoiceRecognitionLanguage,
  type VoiceSettingsSnapshotDto,
} from '@shared/contracts/modalityRouting'

export interface VoicePersonalPreferencesSnapshot {
  readonly liveCallModels?: VoiceSettingsSnapshotDto['liveCallModels']
  readonly liveRoute?: Pick<NonNullable<VoiceSettingsSnapshotDto['live']>, 'channelId' | 'videoModel'>
  readonly automaticAvailability?: VoiceSettingsSnapshotDto['automaticAvailability']
  readonly automaticByChannel?: VoiceSettingsSnapshotDto['automaticByChannel']
  readonly speechExecution?: string
  readonly liveExecution?: string
  readonly microphoneDeviceId: string
  readonly cameraDeviceId: string
  readonly voiceAutoStartVideo: boolean
  readonly recordVideo: boolean
  readonly videoSharePolicy: LiveVideoSharePolicy
  readonly recognitionLanguage: VoiceRecognitionLanguage
  readonly dictationBufferEnabled: boolean
  readonly vocabulary: readonly string[]
}

const DEFAULT_SNAPSHOT: VoicePersonalPreferencesSnapshot = Object.freeze({
  microphoneDeviceId: DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  cameraDeviceId: DEFAULT_VOICE_CAMERA_DEVICE_ID,
  voiceAutoStartVideo: DEFAULT_VOICE_AUTO_START_VIDEO,
  recordVideo: DEFAULT_LIVE_VIDEO_RECORDING_ENABLED,
  videoSharePolicy: DEFAULT_LIVE_VIDEO_SHARE_POLICY,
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
    || a.cameraDeviceId !== b.cameraDeviceId
    || a.voiceAutoStartVideo !== b.voiceAutoStartVideo
    || a.recordVideo !== b.recordVideo
    || a.videoSharePolicy !== b.videoSharePolicy
    || a.speechExecution !== b.speechExecution || a.liveExecution !== b.liveExecution
    || a.liveRoute?.channelId !== b.liveRoute?.channelId || a.liveRoute?.videoModel !== b.liveRoute?.videoModel
    || JSON.stringify(a.liveCallModels) !== JSON.stringify(b.liveCallModels)
    || a.automaticAvailability?.stt !== b.automaticAvailability?.stt
    || a.automaticAvailability?.tts !== b.automaticAvailability?.tts
    || a.automaticAvailability?.live !== b.automaticAvailability?.live
    || JSON.stringify(a.automaticByChannel) !== JSON.stringify(b.automaticByChannel)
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
    automaticByChannel: isSnapshotDto ? voice.automaticByChannel : voice.automaticByChannel ?? currentSnapshot.automaticByChannel,
    speechExecution: stt?.execution ?? currentSnapshot.speechExecution,
    liveExecution: 'live' in voice ? voice.live?.execution : currentSnapshot.liveExecution,
    liveRoute: 'live' in voice ? { channelId: voice.live?.channelId, videoModel: voice.live?.videoModel } : currentSnapshot.liveRoute,
    liveCallModels: isSnapshotDto ? voice.liveCallModels : voice.liveCallModels ?? currentSnapshot.liveCallModels,
    microphoneDeviceId: voice.microphoneDeviceId !== undefined
      ? normalizeVoiceMicrophoneDeviceId(voice.microphoneDeviceId, DEFAULT_VOICE_MICROPHONE_DEVICE_ID)
      : currentSnapshot.microphoneDeviceId,
    cameraDeviceId: voice.cameraDeviceId !== undefined
      ? normalizeVoiceMicrophoneDeviceId(voice.cameraDeviceId, DEFAULT_VOICE_CAMERA_DEVICE_ID)
      : currentSnapshot.cameraDeviceId,
    voiceAutoStartVideo: 'live' in voice ? voice.live?.voiceAutoStartVideo === true
      : typeof partial?.voiceAutoStartVideo === 'boolean' ? partial.voiceAutoStartVideo : currentSnapshot.voiceAutoStartVideo,
    recordVideo: 'live' in voice ? voice.live?.recordVideo === true
      : typeof partial?.recordVideo === 'boolean' ? partial.recordVideo : currentSnapshot.recordVideo,
    videoSharePolicy: isSnapshotDto && (voice as VoiceSettingsSnapshotDto).live?.videoSharePolicy !== undefined
      ? resolveLiveVideoSharePolicy((voice as VoiceSettingsSnapshotDto).live?.videoSharePolicy, DEFAULT_LIVE_VIDEO_SHARE_POLICY)
      : partial?.videoSharePolicy !== undefined
        ? resolveLiveVideoSharePolicy(partial.videoSharePolicy, DEFAULT_LIVE_VIDEO_SHARE_POLICY)
        : currentSnapshot.videoSharePolicy,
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
