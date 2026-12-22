// SPDX-License-Identifier: MPL-2.0
import type { LiveMicrophoneNoiseReduction } from '@shared/contracts/voiceRouting'

export type LiveMicrophoneDeviceKind =
  | 'headset'
  | 'dedicated'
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
  /virtual|loopback|vb-audio|voicemeeter|cable\s*(?:input|output)|blackhole|soundflower|ndi\s*audio|steam\s*streaming|remote\s*audio|parsec|sunshine|moonlight|oculus\s*virtual|meta\s*quest\s*virtual|droidcam|iriun|epoccam|stereo\s*mix|what\s*u\s*hear|虚拟|远程.*音频|内录|立体声混音/iu

const PERSONAL_ENDPOINT_PATTERN =
  /\b(?:headset|headphones?|earphones?|earbuds?|earpiece|airpods?|earpods?|galaxy\s*buds|pixel\s*buds|redmi\s*buds|freebuds|linkbuds|wf-\d+\w*|wh-\d+\w*|quietcomfort|qc\s*(?:35|45|ultra)|arctis|kraken|blackshark|barracuda|hyperx\s*cloud|cloud\s*(?:ii|iii|alpha|stinger|flight)|g\s*pro\s*x|g\d{3}\s*(?:gaming|lightspeed)|hecate|inzone|rog\s*(?:delta|cetra|theta|pelta)|corsair\s*(?:hs\d+|void|virtuoso)|xbox\s*(?:wireless\s*)?controller|dualsense|dualshock|wireless\s*controller|hands[- ]?free(?:\s*ag)?|boom\s*mic)\b|耳机|耳麦|耳塞|头戴|骨传导|听筒/iu

const FAR_FIELD_MIC_PATTERN =
  /microphone\s*array|array\s*microphone|(?:built[- ]?in|internal)\s*mic(?:rophone)?|macbook.*mic(?:rophone)?|imac.*mic(?:rophone)?|studio\s*display.*mic|speakerphone|conference|omnidirectional|webcam|hd\s*pro\s*webcam|\bbrio\b|streamcam|\bc92[02]\w*\b|\bc930e?\b|\bkiyo\b|facecam|jabra\s*speak|poly\s*sync|powerconf|麦克风阵列|阵列麦克风|内置麦克风|会议麦克风|全向麦|摄像头(?:麦克风)?/iu

const DEDICATED_MIC_BRAND_OR_TYPE_PATTERN =
  /\b(?:condenser|dynamic\s*mic(?:rophone)?|cardioid|xlr|podcast|studio\s*mic(?:rophone)?|broadcast\s*mic(?:rophone)?|lavalier|lapel|shotgun\s*mic(?:rophone)?|blue\s*(?:yeti|snowball|ember|spark)|yeti(?:\s*(?:nano|x|gx|orb))?|snowball|hyperx\s*(?:quadcast|solocast|duocast|procast)|quadcast|solocast|duocast|procast|fifine|maono|tonor|boya|saramonic|hollyland|lark\s*(?:m1|m2|max|c1)|dji\s*mic|rode|røde|nt-?usb|nt1|podmic|procaster|wireless\s*(?:go|me|pro)|rodecaster|streamer\s*x|shure|sm7b?|mv7\+?|mv6|mv88\+?|mvx2u|at2020|at2040|at2035|atr2100x?|atr2500x?|audio[- ]?technica|elgato\s*wave|wave\s*(?::?[13]|xlr|neo|dx)|razer\s*seiren|seiren(?:\s*(?:mini|v[23]|pro|bt))?|samson\s*(?:q2u|q9u|meteor|c01u|g-track)|thronmax|akg\s*(?:lyra|ara|p\d+)|neumann|sennheiser\s*profile|beacn\s*mic|focusrite|scarlett|clarett|vocaster|steinberg|ur(?:12|22|44|242)\w*|ixo\d+|audient|evo\s*[48]|motu\s*m[246]|presonus|audiobox|revelator|behringer|umc\d+\w*|u-?phoria|universal\s*audio|volt\s*\d+\w*|apollo|zoom\s*(?:h[1-8]\w*|uac|podtrak)|tascam|solid\s*state\s*logic|ssl\s*2\+?|komplete\s*audio|minifuse|irig)\b|电容麦|动圈麦|独立麦克风|桌面麦克风|直播麦|专业麦克风|领夹麦|无线麦|录音声卡|外置声卡/iu

const GENERIC_EXTERNAL_USB_MIC_PATTERN =
  /\busb\s*(?:pnp\s*)?(?:mic(?:rophone)?|audio(?:\s*(?:device|codec))?)\b|\busb\b.*(?:麦克风|声卡)|(?:麦克风|声卡).*\busb\b/iu

export function isVirtualAudioDeviceLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  return Boolean(text) && VIRTUAL_AUDIO_PATTERN.test(text)
}

export function isPersonalAudioEndpointLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  if (!text || isVirtualAudioDeviceLabel(text)) return false
  return PERSONAL_ENDPOINT_PATTERN.test(text)
}

export function isFarFieldMicrophoneLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  if (!text || isVirtualAudioDeviceLabel(text) || isPersonalAudioEndpointLabel(text)) return false
  return FAR_FIELD_MIC_PATTERN.test(text)
}

export function isDedicatedMicrophoneLabel(label: string | undefined): boolean {
  const text = label?.trim() ?? ''
  if (
    !text
    || isVirtualAudioDeviceLabel(text)
    || isPersonalAudioEndpointLabel(text)
    || isFarFieldMicrophoneLabel(text)
  ) {
    return false
  }
  return DEDICATED_MIC_BRAND_OR_TYPE_PATTERN.test(text) || GENERIC_EXTERNAL_USB_MIC_PATTERN.test(text)
}

export function classifyMicrophoneDeviceKind(label: string | undefined): LiveMicrophoneDeviceKind {
  if (isVirtualAudioDeviceLabel(label)) return 'virtual'
  if (isPersonalAudioEndpointLabel(label)) return 'headset'
  if (isFarFieldMicrophoneLabel(label)) return 'far_field'
  if (isDedicatedMicrophoneLabel(label)) return 'dedicated'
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
  // Close-talk headsets and dedicated cardioid/studio mics lose English consonant detail under WebRTC NS.
  const noiseSuppression = micKind === 'far_field' || micKind === 'standard'
  const autoGainControl = micKind !== 'virtual'
  // Never stack server-side denoising on headsets, dedicated mics, virtual cables, or streams already denoised by WebRTC.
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
