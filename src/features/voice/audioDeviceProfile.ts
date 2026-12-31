// SPDX-License-Identifier: MPL-2.0
import type { LiveMicrophoneNoiseReduction } from '@shared/contracts/voiceRouting'

export type LiveMicrophoneDeviceKind =
  | 'headset'
  | 'far_field'
  | 'virtual'
  | 'standard'

export interface LiveAudioCaptureProfile {
  readonly micKind: LiveMicrophoneDeviceKind
  readonly personalOutput: boolean
  readonly echoCancellation: boolean
  readonly systemEchoCancellation: boolean
  readonly noiseSuppression: boolean
  readonly autoGainControl: boolean
  readonly serverNoiseReduction: LiveMicrophoneNoiseReduction
}

const VIRTUAL_AUDIO_PATTERN =
  /virtual|loopback|vb-audio|voicemeeter|cable\s*(?:input|output)|blackhole|soundflower|stereo\s*mix|what\s*u\s*hear|虚拟|内录|立体声混音/iu

const PERSONAL_ENDPOINT_PATTERN =
  /\b(?:headset|headphones?|earphones?|earbuds?|earpiece|hands[- ]?free(?:\s*ag)?|boom\s*mic)\b|耳机|耳麦|耳塞|头戴|骨传导|听筒/iu

const FAR_FIELD_MIC_PATTERN =
  /microphone\s*array|array\s*microphone|(?:built[- ]?in|internal)\s*mic(?:rophone)?|speakerphone|conference|omnidirectional|webcam|麦克风阵列|阵列麦克风|内置麦克风|会议麦克风|全向麦|摄像头(?:麦克风)?/iu

function isVirtualAudioDeviceLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  return Boolean(text) && VIRTUAL_AUDIO_PATTERN.test(text)
}

export function isPersonalAudioEndpointLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  if (!text || isVirtualAudioDeviceLabel(text)) return false
  return PERSONAL_ENDPOINT_PATTERN.test(text)
}

function isFarFieldMicrophoneLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  if (!text || isVirtualAudioDeviceLabel(text) || isPersonalAudioEndpointLabel(text)) return false
  return FAR_FIELD_MIC_PATTERN.test(text)
}

export function classifyMicrophoneDeviceKind(label: string | undefined): LiveMicrophoneDeviceKind {
  if (isVirtualAudioDeviceLabel(label)) return 'virtual'
  if (isPersonalAudioEndpointLabel(label)) return 'headset'
  if (isFarFieldMicrophoneLabel(label)) return 'far_field'
  return 'standard'
}

export function classifyLiveAudioCaptureProfile(options: {
  readonly inputLabel?: string | undefined
  readonly outputLabel?: string | undefined
  readonly browserNoiseSuppressionApplied?: boolean | undefined
} = {}): LiveAudioCaptureProfile {
  const micKind = classifyMicrophoneDeviceKind(options.inputLabel)
  const personalOutput = isPersonalAudioEndpointLabel(options.outputLabel)
  // Open-air speaker bleed only exists when neither endpoint isolates playback to the user's ears.
  const echoCancellation = micKind !== 'headset' && micKind !== 'virtual' && !personalOutput
  // Close-talk headsets lose consonant detail under WebRTC NS.
  const noiseSuppression = micKind === 'far_field' || micKind === 'standard'
  const autoGainControl = micKind !== 'virtual'
  // Never stack server-side denoising on headsets, virtual cables, or streams already denoised by WebRTC.
  const serverNoiseReduction: LiveMicrophoneNoiseReduction =
    micKind === 'far_field' && options.browserNoiseSuppressionApplied !== true
      ? 'far_field'
      : micKind === 'standard' && options.browserNoiseSuppressionApplied === false
        ? 'near_field'
        : null
  return {
    micKind,
    personalOutput,
    echoCancellation,
    systemEchoCancellation: echoCancellation,
    noiseSuppression,
    autoGainControl,
    serverNoiseReduction,
  }
}

export function buildLiveAudioTrackConstraints(profile: LiveAudioCaptureProfile): MediaTrackConstraints {
  return {
    channelCount: 1,
    echoCancellation: profile.echoCancellation,
    noiseSuppression: profile.noiseSuppression,
    autoGainControl: profile.autoGainControl,
    // Realtime PCM is rendered locally; remote-track-only AEC misses open-air speaker playback.
    ...(profile.systemEchoCancellation ? { advanced: [{ echoCancellation: 'all' }] } : {}),
  }
}
