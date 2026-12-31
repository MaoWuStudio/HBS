// SPDX-License-Identifier: Apache-2.0
export type HbsPluginModalityKind = 'tts' | 'stt' | 'live-voice' | 'image' | 'video' | 'model3d'

export interface HbsModalityCapabilitiesSnapshot {
  readonly tts: boolean
  readonly stt: boolean
  readonly liveVoice: boolean
  readonly video: boolean
  readonly model3d?: boolean
  readonly image: boolean
}

export interface HbsModalityTtsRequest {
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly voiceProfileId?: string
  readonly referenceMediaFile?: string
  readonly referenceText?: string
  readonly operationId?: string
  readonly text: string
  readonly language?: string
  readonly voice?: string
  readonly speed?: number
  readonly styleHint?: string
}

export interface HbsModalityTtsResult {
  readonly wordTimings?: readonly { readonly word: string; readonly startMs: number; readonly endMs: number }[]
  readonly mediaUrl: string
  readonly mimeType: string
  readonly byteLength: number
  readonly cached: boolean
  readonly durationMs?: number
}

export interface HbsModalitySttRequest {
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly timestamps?: 'none' | 'segment' | 'word'
  readonly operationId?: string
  readonly mediaFile?: string
  readonly base64Audio?: string
  readonly mimeType?: string
  readonly language?: string
  readonly vocabulary?: readonly string[]
  readonly prompt?: string
}

export interface HbsModalitySttResult {
  readonly words?: readonly { readonly word: string; readonly startMs: number; readonly endMs: number; readonly speaker?: string }[]
  readonly segments?: readonly { readonly text: string; readonly startMs: number; readonly endMs: number; readonly speaker?: string }[]
  readonly acousticEvents?: readonly { readonly kind: string; readonly startMs?: number; readonly endMs?: number }[]
  readonly text: string
  readonly language?: string
}

export interface HbsModalityImageRequest {
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly operationId?: string
  readonly prompt: string
  readonly aspectRatio?: string
  /** Pixel dimensions. Older callers may also pass a K-tier here. */
  readonly size?: string
  readonly imageSize?: string
  readonly quality?: string
  readonly background?: 'auto' | 'transparent' | 'opaque'
  readonly outputFormat?: 'png' | 'jpeg' | 'webp'
  /** Optional integer for a registered local image service. */
  readonly seed?: number
  readonly referenceMediaFiles?: readonly string[]
}

export interface HbsModalityImageResult {
  readonly mediaUrl: string
  readonly mimeType: string
  readonly byteLength: number
  readonly width?: number
  readonly height?: number
  readonly revisedPrompt?: string
}

export interface HbsModalityLiveSession {
  readonly operationId: string
  readonly inputSampleRate?: number
  readonly outputSampleRate?: number
}

export type HbsModalityLiveEvent = Readonly<{ operationId: string } & (
  | { type: 'audio'; base64Audio: string; mimeType: string }
  | { type: 'transcript'; text: string }
  | { type: 'closed' | 'error' }
)>

export type HbsModalityModel3dRequest = {
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly operationId?: string
  readonly model?: string
  readonly mode?: 'textured' | 'geometry'
  readonly faceCount?: number
  readonly pbr?: boolean
  readonly textureResolution?: '2k' | '4k' | '8k'
} & ({ readonly prompt: string; readonly sourceImageMediaFile?: never }
  | { readonly prompt?: never; readonly sourceImageMediaFile: string })
export interface HbsModalityModel3dResult {
  readonly mediaUrl: string
  readonly mimeType: 'model/gltf-binary'
  readonly byteLength: number
}
export interface HbsModalityVideoRequest {
  readonly modelBinding?: import('./modelPicker.js').HbsModelBinding
  readonly operationId?: string
  readonly prompt: string
  readonly negativePrompt?: string
  readonly model?: string
  readonly aspectRatio?: string
  readonly durationSec?: number
  readonly resolution?: string
  readonly fps?: number
  /** Local vLLM-Omni or a bound ComfyUI workflow. Use instead of durationSec. */
  readonly numFrames?: number
  readonly steps?: number
  readonly guidanceScale?: number
  readonly generateAudio?: boolean
  readonly seed?: number
  readonly firstFrameMediaFile?: string
  readonly lastFrameMediaFile?: string
  readonly referenceMediaFiles?: readonly string[]
  /** Plugin-owned video clips for a local vLLM-Omni model with video conditioning. */
  readonly referenceVideoMediaFiles?: readonly string[]
}
export interface HbsModalityVideoResult {
  readonly mediaUrl: string
  readonly mimeType: string
  readonly byteLength: number
  readonly durationSec?: number
  readonly width?: number
  readonly height?: number
  readonly posterMediaUrl?: string
  readonly revisedPrompt?: string
}
export interface HbsPluginModalityProvider {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly modalities: readonly Exclude<HbsPluginModalityKind, 'live-voice'>[]
  readonly mcpServer: string
  readonly local?: boolean
  readonly models?: readonly { readonly id: string; readonly label: string; readonly modalities?: readonly Exclude<HbsPluginModalityKind, 'live-voice'>[] }[]
  readonly voices?: readonly { readonly id: string; readonly label: string }[]
  readonly capabilities?: { readonly voiceCloning?: boolean; readonly wordTimings?: boolean; readonly acousticEvents?: boolean; readonly imageReferences?: boolean; readonly firstLastFrameVideo?: boolean }
}
