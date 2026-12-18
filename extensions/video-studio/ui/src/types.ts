// SPDX-License-Identifier: MPL-2.0
import type {
  HbsAssistantExtensionDecision,
  HbsAssistantWorkProposal,
  HbsBrowserEvent,
  HbsBrowserMethod,
  HbsBrowserMethods,
  HbsBrowserRequest,
  HbsBrowserState,
  HbsEditableDraft,
  HbsExtensionAgentEvent,
  HbsMediaPreviewEditImageRequest,
  HbsMediaPreviewEditImageResult,
  HbsMediaPreviewEvent,
  HbsMediaPreviewOpenRequest,
  HbsMediaPreviewOpenResult,
  HbsMediaTimeRangeQuote,
  HbsModalityCapabilitiesSnapshot,
  HbsModalityImageRequest,
  HbsModalityImageResult,
  HbsModalityLiveEvent,
  HbsModalitySttRequest,
  HbsModalitySttResult,
  HbsModalityTtsRequest,
  HbsModalityTtsResult,
  HbsModalityVideoRequest,
  HbsModalityVideoResult,
  HbsPluginDraftReferenceReceipt,
  HbsPluginFileLease,
  HbsPluginGrantedCapabilities,
  HbsPluginJson,
  HbsPluginMediaReceipt,
  HbsPluginModalityKind,
  HbsPluginSlotFileTarget,
  HbsPluginWorkbenchAction,
  HbsPluginWorkbenchContext,
  HbsProposalBatchItem,
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsAction,
  HbsWorkspaceSlotsSnapshot,
} from '@hongbaoshu/frontend-api/plugin'

export type {
  HbsAssistantExtensionDecision,
  HbsAssistantWorkProposal,
  HbsBrowserEvent,
  HbsBrowserMethod,
  HbsBrowserMethods,
  HbsBrowserRequest,
  HbsBrowserState,
  HbsEditableDraft,
  HbsExtensionAgentEvent,
  HbsMediaPreviewEditImageRequest,
  HbsMediaPreviewEditImageResult,
  HbsMediaPreviewEvent,
  HbsMediaPreviewOpenRequest,
  HbsMediaPreviewOpenResult,
  HbsMediaTimeRangeQuote,
  HbsModalityCapabilitiesSnapshot,
  HbsModalityImageRequest,
  HbsModalityImageResult,
  HbsModalityLiveEvent,
  HbsModalitySttRequest,
  HbsModalitySttResult,
  HbsModalityTtsRequest,
  HbsModalityTtsResult,
  HbsModalityVideoRequest,
  HbsModalityVideoResult,
  HbsPluginDraftReferenceReceipt,
  HbsPluginFileLease,
  HbsPluginGrantedCapabilities,
  HbsPluginJson,
  HbsPluginMediaReceipt,
  HbsPluginModalityKind,
  HbsPluginSlotFileTarget,
  HbsPluginWorkbenchAction,
  HbsPluginWorkbenchContext,
  HbsProposalBatchItem,
  HbsWorkspaceSlotProjectItem,
  HbsWorkspaceSlotsAction,
  HbsWorkspaceSlotsSnapshot,
}

export type VideoEngineTool =
  | 'video_workspace'
  | 'video_media_facts'
  | 'video_timeline_compile'
  | 'video_deliver'

export type VideoThemeName = 'light' | 'dark' | 'paper' | 'eink' | (string & {})

export interface VideoUiEnvironment {
  readonly theme: VideoThemeName
  readonly language: string
  readonly tokens: Readonly<Record<string, string>>
}

export interface VideoStudioChangedEvent {
  readonly server: string
  readonly topic: 'video-studio.changed'
  readonly revision?: number
  readonly projectId?: string
  readonly payload: Readonly<Record<string, unknown>>
}

export interface VideoProjectSummary {
  readonly projectId: string
  readonly title: string
  readonly revision: number
  readonly createdAt?: number
  readonly updatedAt?: number
}

export interface PickMediaFilesOptions {
  readonly filters?: ReadonlyArray<{ readonly name: string; readonly extensions: readonly string[] }>
  readonly multiSelections?: boolean
}

export interface ImportFileLeaseToSlotInput extends HbsPluginSlotFileTarget {
  readonly leaseId: string
}

export type ResolveSlotAssetUrlInput = Omit<HbsPluginSlotFileTarget, 'createParents'>

export interface VideoTimeRangeQuote extends HbsMediaTimeRangeQuote {
  readonly assetLabel?: string
  readonly assetPath?: string
  readonly note?: string
}

export interface CreatorDraftProposalInput {
  readonly type?: 'action-proposals:create'
  readonly title: string
  readonly summary: string
  readonly actionLabel: string
  readonly payload: HbsPluginJson
  readonly editableDraft?: HbsEditableDraft
  readonly batchItems?: readonly HbsProposalBatchItem[]
}

export type StudioAspectPreset = '16:9' | '9:16' | '9:16_dual' | '4:3' | '1:1'
export type StudioSeamKind = 'hard' | 'j_cut' | 'l_cut' | 'dissolve' | 'ai_bridge'
export type StudioAssetRole = 'spine' | 'broll' | 'bgm' | 'sfx' | 'still' | 'ai_video' | 'motion_card'

export interface StudioNormRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface StudioRationalRate {
  readonly num: number
  readonly den: number
}

export interface StudioShotSegment {
  readonly shotId: string
  readonly startUs: number
  readonly endUs: number
  readonly semanticTags: readonly string[]
  readonly avgMotion?: number
  readonly representativePtsUs?: number
  readonly hasBurnedInSubtitles?: boolean
  readonly defaultAudioMode: 'mute' | 'ambient_low' | 'keep'
}

export interface StudioMediaAsset {
  readonly assetId: string
  readonly role: StudioAssetRole
  readonly sourcePath: string
  readonly proxyPath?: string
  readonly durationUs: number
  readonly width: number
  readonly height: number
  readonly fpsRate: StudioRationalRate
  readonly isVfr: boolean
  readonly rotationDeg: number
  readonly sampleRate: number
  readonly channels: number
  readonly hasBurnedInSubtitles?: boolean
  readonly burnedSubtitleCropRatio?: number
  readonly shots?: readonly StudioShotSegment[]
}

export interface StudioSlotFileRef {
  readonly id: string
  readonly slotId: string
  readonly rootIndex: number
  readonly relativePath: string
}

export interface StudioAssetFileRef {
  readonly assetId: string
  readonly source: StudioSlotFileRef | null
  readonly proxy: StudioSlotFileRef | null
  readonly pluginMediaUrl?: string
  readonly pluginProxyUrl?: string
}

export interface StudioVerbatimWord {
  readonly wordId: string
  readonly sentenceId: string
  readonly text: string
  readonly startUs: number
  readonly endUs: number
  readonly speakerId?: string
  readonly isFiller: boolean
  readonly isRepetition: boolean
  readonly isPause: boolean
}

export interface StudioDisplayWord {
  readonly wordId: string
  readonly text: string
  readonly sourceWordIds: readonly string[]
}

export interface StudioDualTranscript {
  readonly verbatimWords: readonly StudioVerbatimWord[]
  readonly displayWords: readonly StudioDisplayWord[]
}

export interface StudioAcousticEvent {
  readonly id: string
  readonly kind: 'laughter' | 'applause' | 'scream' | 'music' | 'silence' | 'speech_burst'
  readonly startUs: number
  readonly endUs: number
  readonly confidence: number
  readonly wordIds: readonly string[]
}

export interface StudioMediaSignals {
  readonly channelPeaks: readonly (readonly number[])[]
  readonly roiMotion: readonly number[]
  readonly beatGridUs: readonly number[]
  readonly speechSpansUs?: readonly { readonly startUs: number; readonly endUs: number }[]
  readonly silenceSpansUs?: readonly { readonly startUs: number; readonly endUs: number }[]
}

export interface StudioMediaFactIndex {
  readonly assetId: string
  readonly keyframesUs: readonly number[]
  readonly waveformPeaksPath?: string
  readonly signals: StudioMediaSignals
  readonly transcript: StudioDualTranscript
  readonly acousticEvents: readonly StudioAcousticEvent[]
}

export interface StudioTtsWordTiming {
  readonly wordId: string
  readonly text: string
  readonly startUs: number
  readonly endUs: number
}

export interface StudioTtsSentence {
  readonly sentenceId: string
  readonly text: string
  readonly voiceProfileId: string
  readonly styleHint?: string
  readonly mediaAssetId: string
  readonly durationUs: number
  readonly breathPauseUs: number
  readonly wordTimings?: readonly StudioTtsWordTiming[]
}

export type StudioSpineSource =
  | { readonly kind: 'video_audio'; readonly assetId: string; readonly hasCameraTrack: boolean }
  | { readonly kind: 'voiceover_recording'; readonly assetId: string; readonly denoisePreset?: 'studio' | 'podcast' }
  | { readonly kind: 'chunked_tts'; readonly voiceProfileId?: string; readonly sentences: readonly StudioTtsSentence[] }

export interface StudioClipEffects {
  readonly lutId: string | null
  readonly lutIntensity: number
  readonly exposure: number
  readonly contrast: number
  readonly temperature: number
  readonly cameraPreset: string
  readonly zoomScale: number
  readonly chromaKey?: { readonly color: string; readonly similarity: number; readonly blend: number }
  readonly dualScreenSplitRatio?: number
}

export interface StudioIntentClip extends StudioClipEffects {
  readonly clipId: string
  readonly assetId: string
  readonly sourceStartUs: number
  readonly sourceEndUs: number
  readonly speed: number
  readonly volumeDb: number
  readonly muted: boolean
  readonly voiceDenoise: boolean
  readonly status: 'ready' | 'generating' | 'placeholder'
  readonly generationJobId?: string
  readonly fadeInUs?: number
  readonly fadeOutUs?: number
}

export interface StudioSeamSpec {
  readonly seamId: string
  readonly leftClipId: string
  readonly rightClipId: string
  readonly kind: StudioSeamKind
  readonly offsetUs: number
  readonly preGuardUs: number
  readonly postGuardUs: number
  readonly bridgeAssetId?: string
  readonly sfxAssetId?: string
}

export interface StudioWordAnchoredOverlay {
  readonly overlayId: string
  readonly kind: 'broll' | 'motion_card' | 'quote_highlight' | 'image'
  readonly anchorStartWordId: string
  readonly anchorEndWordId: string
  readonly fallbackStartUs: number
  readonly fallbackEndUs: number
  readonly assetId?: string
  readonly motionCardId?: string
  readonly fitMode: 'trim' | 'slow_0_8x' | 'split_pair'
  readonly fadeInUs: number
  readonly fadeOutUs: number
}

export interface StudioBgmTrack {
  readonly assetId: string
  readonly startUs: number
  readonly endUs: number
  readonly volumeDb: number
}

export interface StudioChapter {
  readonly chapterId: string
  readonly title: string
  readonly startUs: number
}

export interface StudioEditIntent {
  readonly projectId: string
  readonly revision: number
  readonly aspect: StudioAspectPreset
  readonly recipeId: string
  readonly boundSubjectIds: readonly string[]
  readonly spineSource: StudioSpineSource
  readonly removedWordIds: readonly string[]
  readonly clips: readonly StudioIntentClip[]
  readonly seams: readonly StudioSeamSpec[]
  readonly overlays: readonly StudioWordAnchoredOverlay[]
  readonly bgmTracks: readonly StudioBgmTrack[]
  readonly captionStyle: string
  readonly loudnessTargetLufs: -16
  readonly bgmDuckingDb: -12
  readonly chapters: readonly StudioChapter[]
}

export interface StudioCompiledVideoSegment {
  readonly segmentId: string
  readonly clipId: string
  readonly assetId: string
  readonly sourceStartUs: number
  readonly sourceEndUs: number
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly sameRunWithPrev: boolean
  readonly trackIndex: number
  readonly cropNorm?: StudioNormRect
  readonly transform?: {
    readonly scaleX: number
    readonly scaleY: number
    readonly x: number
    readonly y: number
    readonly rotationDeg: number
  }
  readonly effects: Partial<StudioClipEffects>
  readonly speed?: number
}

export interface StudioCompiledAudioSegment {
  readonly segmentId: string
  readonly clipId: string
  readonly assetId: string
  readonly sourceStartUs: number
  readonly sourceEndUs: number
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly startSample: number
  readonly endSample: number
  readonly fadeInUs: number
  readonly fadeOutUs: number
  readonly skipFadeIn: boolean
  readonly skipFadeOut: boolean
  readonly volumeDb: number
  readonly muted?: boolean
  readonly speed?: number
  readonly voiceDenoise?: boolean
  readonly duckingKeyframes?: readonly { readonly outputTimeUs: number; readonly gainDb: number }[]
}

export interface StudioSubtitleCue {
  readonly cueId: string
  readonly clipId: string
  readonly wordIds: readonly string[]
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly text: string
  readonly words: readonly {
    readonly wordId: string
    readonly text: string
    readonly outputStartUs: number
    readonly outputEndUs: number
  }[]
  readonly styleId: string
  readonly speakerId?: string
}

export interface StudioCompiledOverlay extends StudioWordAnchoredOverlay {
  readonly outputStartUs: number
  readonly outputEndUs: number
}

export interface StudioCompiledSeam extends StudioSeamSpec {
  readonly outputTimeUs: number
}

export interface StudioTimelineWarning {
  readonly code: string
  readonly message?: string
  readonly seamId?: string
  readonly outputTimeUs?: number
  readonly actualMarginUs?: number
  readonly overlayId?: string
}

export interface StudioCompiledTimeline {
  readonly projectId: string
  readonly intentRevision: number
  readonly totalDurationUs: number
  readonly fpsRate: StudioRationalRate
  readonly sampleRate: number
  readonly width: number
  readonly height: number
  readonly aspect: StudioAspectPreset
  readonly videoSegments: readonly StudioCompiledVideoSegment[]
  readonly audioSegments: readonly StudioCompiledAudioSegment[]
  readonly subtitles: readonly StudioSubtitleCue[]
  readonly overlays: readonly StudioCompiledOverlay[]
  readonly seams: readonly StudioCompiledSeam[]
  readonly warnings: readonly StudioTimelineWarning[]
}

export type StudioMotionField =
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'text'; readonly multiline?: boolean; readonly default: string }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'number' | 'range'; readonly min: number; readonly max: number; readonly step?: number; readonly unit?: string; readonly default: number }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'boolean'; readonly default: boolean }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'select'; readonly options: readonly { readonly value: string; readonly label: string }[]; readonly default: string }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'color'; readonly default: string }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'colorToken'; readonly defaultToken: string; readonly allowRawHex?: boolean }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'table'; readonly columns: readonly { readonly key: string; readonly label: string; readonly kind: 'text' | 'number' }[]; readonly default: readonly Record<string, string | number>[] }
  | { readonly key: string; readonly label: string; readonly group?: string; readonly type: 'rectNorm'; readonly default: StudioNormRect }

export interface StudioMotionSchema {
  readonly schemaVersion: 1
  readonly templateId: string
  readonly title: string
  readonly defaultDurationSec: number
  readonly transparentBackground: boolean
  readonly fields: readonly StudioMotionField[]
}

export interface StudioMotionCard {
  readonly cardId: string
  readonly html: string
  readonly htmlPath: string
  readonly schema: StudioMotionSchema
  readonly templateId: string
  readonly boundSubjectId: string | null
  readonly tokenOverrides: Readonly<Record<string, string>>
  readonly params: Readonly<Record<string, unknown>>
}

export interface StudioDirectEdit {
  readonly seq: number
  readonly editId: string
  readonly projectId: string
  readonly pathKey: string
  readonly targetLabel: string
  readonly timecodeLabel: string
  readonly fromValue: unknown
  readonly toValue: unknown
  readonly fromLabel: string
  readonly toLabel: string
  readonly createdAt: number
}

export interface StudioIntentCapsule {
  readonly capsuleId: string
  readonly projectId: string
  readonly seqNo: number
  readonly status: 'draft' | 'sent'
  readonly source: 'monitor' | 'transcript' | 'timeline'
  readonly timeUs: number
  readonly comment: string
  readonly wordRange?: { readonly startWordId: string; readonly endWordId: string }
  readonly shotId?: string
  readonly normRect?: StudioNormRect
}

export interface StudioAsyncJob {
  readonly preview?: { readonly slot: StudioSlotFileRef | null; readonly url?: string } | null
  readonly jobId: string
  readonly projectId: string
  readonly kind: string
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted_recoverable'
  readonly progressPct: number
  readonly stageText: string
  readonly payload: unknown
  readonly result: unknown
  readonly errorMessage: string | null
  readonly cancelRequested: boolean
  readonly updatedAt: number
}

export interface StudioSubjectBase {
  readonly id: string
  readonly name: string
  readonly source?: string
  readonly c1?: string
  readonly c2?: string
  readonly summary?: string
  readonly updatedAt?: number
  readonly tokens?: Readonly<Record<string, string>>
}

export type StudioSubject =
  | (StudioSubjectBase & { readonly kind: 'ds' | 'char' | 'brand' })
  | (StudioSubjectBase & {
      readonly kind: 'voice'
      readonly voiceProfileId: string
      readonly consentVerified: boolean
      readonly referenceMediaPath: string
      readonly referenceText: string
      readonly styles: readonly string[]
    })

export interface StudioProjectDetail extends VideoProjectSummary {
  readonly assets: readonly StudioMediaAsset[]
  readonly assetFiles: readonly StudioAssetFileRef[]
  readonly directEdits: readonly StudioDirectEdit[]
  readonly templates: readonly StudioMotionSchema[]
  readonly cards: readonly StudioMotionCard[]
}

export type StudioSelection =
  | { readonly kind: 'clip'; readonly clipId: string }
  | { readonly kind: 'subtitle'; readonly cueId?: string; readonly sentenceId?: string }
  | { readonly kind: 'motionCard'; readonly cardId: string; readonly overlayId?: string }
  | { readonly kind: 'seam'; readonly seamId: string }
  | null

export type StudioToolMode = 'select' | 'cut' | 'annotate' | 'intent'
export type StudioPaneMode = 'words' | 'board' | 'monitor'
export type StudioDrawerTab = 'pool' | 'cards' | 'voice'
export type StudioTopMode = 'stage' | 'browser'
