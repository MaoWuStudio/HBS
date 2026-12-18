// SPDX-License-Identifier: MPL-2.0
import {
  createHbsRangeMp4Source,
  selectPreviewAssetStream,
  toMp4ClipSource,
  type HbsRangeMp4Source,
  type PreviewAssetSourceCandidates,
  type PreviewQualityMode,
  type ResolvedAssetStream,
} from './rangeMp4Source.ts'
import { MP4Clip } from '@webav/av-cliper'
import { t } from '../i18n.ts'
import {
  computeSeamAuditionWindow,
  createTimelineAudioScheduler,
  normalizePlaybackRate,
  type CompiledAudioSegmentLike,
  type PlaybackRate,
  type SeamAuditionWindow,
  type TimelineAudioScheduler,
} from './audioScheduler.ts'
import {
  createFancyCaptionRenderer,
  type CaptionCueInput,
  type CaptionRenderOptions,
  type FancyCaptionRenderer,
} from './fancyCaptionClip.ts'
import {
  createHtmlMotionOverlayLayer,
  type HtmlMotionOverlayLayer,
  type MotionCardDescriptor,
  type MotionJsonValue,
} from './htmlMotionClip.ts'
import {
  clampDualScreenSplitRatio,
  createSinglePassVideoEffectProcessor,
  type AspectPreset,
  type FrameDrawableSource,
  type NormalizedRect,
  type VideoEffectProcessor,
  type VideoSegmentEffectsInput,
} from './webglEffects.ts'

export interface RationalRate {
  readonly num: number
  readonly den: number
}

export interface CompiledVideoSegmentLike {
  readonly segmentId: string
  readonly clipId: string
  readonly assetId: string
  readonly sourceStartUs: number
  readonly sourceEndUs: number
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly sameRunWithPrev: boolean
  readonly trackIndex: number
  readonly cropNorm?: NormalizedRect
  readonly transform?: {
    readonly scaleX: number
    readonly scaleY: number
    readonly x: number
    readonly y: number
    readonly rotationDeg: number
  }
  readonly effects: VideoSegmentEffectsInput
  readonly speed?: number
}

export interface CompiledOverlayLike {
  readonly overlayId: string
  readonly kind: 'broll' | 'motion_card' | 'quote_highlight' | 'image'
  readonly anchorStartWordId: string
  readonly anchorEndWordId: string
  readonly fallbackStartUs: number
  readonly fallbackEndUs: number
  readonly outputStartUs: number
  readonly outputEndUs: number
  readonly assetId?: string
  readonly motionCardId?: string
  readonly fitMode: 'trim' | 'slow_0_8x' | 'split_pair'
  readonly fadeInUs: number
  readonly fadeOutUs: number
}

export interface CompiledSeamLike {
  readonly seamId: string
  readonly leftClipId: string
  readonly rightClipId: string
  readonly kind: 'hard' | 'j_cut' | 'l_cut' | 'dissolve' | 'ai_bridge'
  readonly offsetUs: number
  readonly preGuardUs: number
  readonly postGuardUs: number
  readonly outputTimeUs: number
  readonly bridgeAssetId?: string
  readonly sfxAssetId?: string
}

export interface CompiledTimelineLike {
  readonly projectId: string
  readonly intentRevision: number
  readonly totalDurationUs: number
  readonly fpsRate: RationalRate
  readonly sampleRate: number
  readonly width: number
  readonly height: number
  readonly aspect: AspectPreset
  readonly videoSegments: readonly CompiledVideoSegmentLike[]
  readonly audioSegments: readonly CompiledAudioSegmentLike[]
  readonly subtitles: readonly CaptionCueInput[]
  readonly overlays: readonly CompiledOverlayLike[]
  readonly seams: readonly CompiledSeamLike[]
}

export type AssetStreamResolver = (
  assetId: string,
  mode: PreviewQualityMode,
) => Promise<ResolvedAssetStream | null> | ResolvedAssetStream | null

export interface ActiveVideoSegmentMatch {
  readonly segment: CompiledVideoSegmentLike
  readonly sourceTimeUs: number
  readonly progress: number
  readonly opacity: number
}

export interface ActiveAudioSegmentMatch {
  readonly segment: CompiledAudioSegmentLike
  readonly sourceTimeUs: number
}

export interface ClipTickResult {
  readonly video?: VideoFrame
  readonly audio: Float32Array[]
  readonly state: 'success' | 'done'
}

export interface DecodableVideoClip {
  readonly ready: Promise<{
    readonly duration: number
    readonly width: number
    readonly height: number
  }>
  readonly meta: {
    readonly duration: number
    readonly width: number
    readonly height: number
    readonly audioSampleRate: number
    readonly audioChanCount: number
  }
  tick(timeUs: number): Promise<ClipTickResult>
  destroy(): void
}

export type ClipFactory = (stream: ResolvedAssetStream) => {
  readonly clip: DecodableVideoClip
  readonly source?: HbsRangeMp4Source
}

export interface TimelinePlayerEvents {
  readonly onTimeUpdate?: (playheadUs: number, totalDurationUs: number) => void
  readonly onPlayStateChange?: (playing: boolean) => void
  readonly onSeamAuditionEnded?: (window: SeamAuditionWindow) => void
  readonly onPreviewModeChanged?: (mode: PreviewQualityMode) => void
  readonly onError?: (error: Error) => void
}

export interface TimelinePlayerOptions extends TimelinePlayerEvents {
  readonly canvas?: HTMLCanvasElement
  readonly overlayContainer?: HTMLElement
  readonly initialPreviewMode?: PreviewQualityMode
  readonly initialPlaybackRate?: PlaybackRate
  readonly captionOptions?: CaptionRenderOptions
  readonly motionTokens?: Readonly<Record<string, string>>
  readonly beatGridUs?: readonly number[]
  readonly preferCanvas2dEffects?: boolean
  readonly effectProcessor?: VideoEffectProcessor
  readonly captionRenderer?: FancyCaptionRenderer
  readonly audioScheduler?: TimelineAudioScheduler
  readonly clipFactory?: ClipFactory
  readonly now?: () => number
}

export interface LoadTimelineOptions {
  readonly motionCards?: readonly MotionCardDescriptor[]
  readonly captionOptions?: CaptionRenderOptions
  readonly beatGridUs?: readonly number[]
  readonly preservePlayhead?: boolean
}

export interface TimelinePlayerStateSnapshot {
  readonly playing: boolean
  readonly playheadUs: number
  readonly totalDurationUs: number
  readonly playbackRate: PlaybackRate
  readonly previewMode: PreviewQualityMode
  readonly auditionWindow: SeamAuditionWindow | null
  readonly loadedClipCount: number
}

export interface TimelinePlayer {
  readonly stageElement: HTMLElement | null
  readonly canvas: HTMLCanvasElement | null
  readonly motionLayer: HtmlMotionOverlayLayer | null
  getState(): TimelinePlayerStateSnapshot
  mountTo(container: HTMLElement): void
  loadTimeline(
    compiled: CompiledTimelineLike,
    assetUrlResolver: AssetStreamResolver,
    options?: LoadTimelineOptions,
  ): Promise<void>
  play(): Promise<void>
  pause(): void
  seekUs(us: number): Promise<void>
  stepFrame(deltaFrames: number): Promise<number>
  setPlaybackRate(rate: PlaybackRate): void
  setPreviewMode(mode: PreviewQualityMode): Promise<void>
  setMasterVolume(volume: number): void
  setMuted(muted: boolean): void
  setBeatClickEnabled(enabled: boolean): void
  setCaptionOptions(options: CaptionRenderOptions): void
  setLiveEffectsOverride(clipOrSegmentId: string, patch: Partial<VideoSegmentEffectsInput>): void
  setDualScreenSplitRatio(ratio: number): void
  setDualScreenSwapped(swapped: boolean): void
  setMotionCards(cards: readonly MotionCardDescriptor[]): void
  configureMotionCard(
    overlayId: string,
    paramsPatch: Readonly<Record<string, MotionJsonValue>>,
    tokenOverrides?: Readonly<Record<string, string>>,
  ): void
  setMotionTokens(tokens: Readonly<Record<string, string>>): void
  auditionSeam(seamTimeUs: number, halfWindowSec?: number): Promise<SeamAuditionWindow>
  captureFramePng(): Promise<Blob>
  destroy(): void
}

const MAX_AUDIO_STEP_US = 80_000 // Stay strictly under AudioFrameFinder's 100ms reset threshold

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function computeFrameDurationUs(fpsRate: RationalRate): number {
  const num = fpsRate.num > 0 ? fpsRate.num : 30
  const den = fpsRate.den > 0 ? fpsRate.den : 1
  return Math.max(1, Math.round((1_000_000 * den) / num))
}

export function stepPlayheadByFrames(
  playheadUs: number,
  deltaFrames: number,
  fpsRate: RationalRate,
  totalDurationUs: number,
): number {
  const frameUs = computeFrameDurationUs(fpsRate)
  const currentFrame = Math.round(clamp(playheadUs, 0, totalDurationUs) / frameUs)
  const targetFrame = Math.max(0, currentFrame + Math.trunc(deltaFrames))
  const targetUs = Math.round((targetFrame * 1_000_000 * fpsRate.den) / Math.max(1, fpsRate.num))
  return Math.round(clamp(targetUs, 0, Math.max(0, totalDurationUs)))
}

export function findActiveVideoSegments(
  timeline: CompiledTimelineLike,
  playheadUs: number,
): readonly ActiveVideoSegmentMatch[] {
  const safeUs = clamp(playheadUs, 0, Math.max(0, timeline.totalDurationUs))
  const matches: ActiveVideoSegmentMatch[] = []

  for (const segment of timeline.videoSegments) {
    if (segment.outputEndUs <= segment.outputStartUs) continue
    const isEndInclusive =
      safeUs === timeline.totalDurationUs &&
      segment.outputEndUs === timeline.totalDurationUs &&
      timeline.totalDurationUs > 0
    if (safeUs < segment.outputStartUs || (safeUs >= segment.outputEndUs && !isEndInclusive)) {
      continue
    }

    const durationUs = segment.outputEndUs - segment.outputStartUs
    const localUs = clamp(safeUs - segment.outputStartUs, 0, durationUs)
    const speed = segment.speed && segment.speed > 0 ? segment.speed : 1
    const rawSourceUs = segment.sourceStartUs + Math.round(localUs * speed)
    const sourceTimeUs = Math.round(clamp(rawSourceUs, segment.sourceStartUs, segment.sourceEndUs))
    const progress = durationUs > 0 ? clamp(localUs / durationUs, 0, 1) : 0

    let opacity = 1
    if (segment.trackIndex > 0) {
      const overlay = timeline.overlays.find(
        o =>
          o.overlayId === segment.clipId &&
          o.outputStartUs <= segment.outputStartUs &&
          o.outputEndUs >= segment.outputEndUs,
      )
      if (overlay) {
        if (overlay.fadeInUs > 0 && localUs < overlay.fadeInUs) {
          opacity = Math.min(opacity, clamp(localUs / overlay.fadeInUs, 0, 1))
        }
        const remUs = durationUs - localUs
        if (overlay.fadeOutUs > 0 && remUs < overlay.fadeOutUs) {
          opacity = Math.min(opacity, clamp(remUs / overlay.fadeOutUs, 0, 1))
        }
      }
    }

    matches.push({ segment, sourceTimeUs, progress, opacity })
  }

  return matches.sort((a, b) => a.segment.trackIndex - b.segment.trackIndex)
}

export function findActiveAudioSegments(
  timeline: CompiledTimelineLike,
  playheadUs: number,
): readonly ActiveAudioSegmentMatch[] {
  const safeUs = clamp(playheadUs, 0, Math.max(0, timeline.totalDurationUs))
  const matches: ActiveAudioSegmentMatch[] = []
  for (const segment of timeline.audioSegments) {
    if (segment.muted || segment.outputEndUs <= segment.outputStartUs) continue
    if (safeUs < segment.outputStartUs || safeUs >= segment.outputEndUs) continue
    const localUs = safeUs - segment.outputStartUs
    const speed = segment.speed && segment.speed > 0 ? segment.speed : 1
    const sourceTimeUs = Math.round(
      clamp(segment.sourceStartUs + Math.round(localUs * speed), segment.sourceStartUs, segment.sourceEndUs),
    )
    matches.push({ segment, sourceTimeUs })
  }
  return matches
}

export function createAssetStreamResolverFromMap(
  assets: ReadonlyMap<string, PreviewAssetSourceCandidates>,
): AssetStreamResolver {
  return (assetId, mode) => {
    const candidate = assets.get(assetId)
    if (!candidate) return null
    return selectPreviewAssetStream(candidate, mode)
  }
}

function moveNodePreservingState(targetParent: HTMLElement, node: HTMLElement): void {
  if (node.parentElement === targetParent) return
  if (typeof Element !== 'undefined' && 'moveBefore' in Element.prototype) {
    const parentWithMove = targetParent as HTMLElement & {
      moveBefore?: (child: Node, referenceNode: Node | null) => void
    }
    if (typeof parentWithMove.moveBefore === 'function') {
      try {
        parentWithMove.moveBefore(node, null)
        return
      } catch {
        // Fallback when moving across disconnected trees.
      }
    }
  }
  targetParent.insertBefore(node, null)
}

interface LoadedAssetEntry {
  readonly assetId: string
  readonly streamUrl: string
  readonly usedProxy: boolean
  readonly clip: DecodableVideoClip
  readonly source?: HbsRangeMp4Source
  lastFrame: VideoFrame | null
  lastSourceTimeUs: number
}

function isStillImageStream(stream: ResolvedAssetStream): boolean {
  const mime = (stream.mimeType ?? '').toLowerCase()
  if (mime.startsWith('image/')) return true
  return /\.(?:png|jpe?g|webp|gif)(?:$|\?)/iu.test(stream.streamUrl)
}

function isAudioOnlyStream(stream: ResolvedAssetStream): boolean {
  const mime = (stream.mimeType ?? '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  return /\.(?:wav|mp3|ogg|flac|aac|m4a)(?:$|\?)/iu.test(stream.streamUrl)
}

function createStillImageClip(stream: ResolvedAssetStream): { readonly clip: DecodableVideoClip } {
  let bitmap: ImageBitmap | null = null
  let fallbackImg: HTMLImageElement | null = null
  let disposed = false
  const meta = {
    duration: 3_600_000_000,
    width: 0,
    height: 0,
    audioSampleRate: 0,
    audioChanCount: 0,
  }

  const ready = (async () => {
    const response = await fetch(stream.streamUrl)
    if (!response.ok) throw new Error(t('图片素材读取失败 ({{status}})', { status: response.status }))
    const blob = await response.blob()
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob)
      meta.width = bitmap.width
      meta.height = bitmap.height
    } else if (typeof Image !== 'undefined') {
      const url = URL.createObjectURL(blob)
      try {
        const img = new Image()
        img.src = url
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error(t('图片解码失败')))
        })
        fallbackImg = img
        meta.width = img.naturalWidth
        meta.height = img.naturalHeight
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    return { duration: meta.duration, width: meta.width, height: meta.height }
  })()

  const clip: DecodableVideoClip = {
    ready,
    meta,
    async tick(timeUs: number): Promise<ClipTickResult> {
      await ready
      if (disposed) return { audio: [], state: 'done' }
      const source = bitmap ?? fallbackImg
      if (!source) return { audio: [], state: 'done' }
      if (typeof VideoFrame === 'function') {
        const vf = new VideoFrame(source, { timestamp: Math.max(0, Math.round(timeUs)) })
        return { video: vf, audio: [], state: 'success' }
      }
      return { video: source as unknown as VideoFrame, audio: [], state: 'success' }
    },
    destroy(): void {
      disposed = true
      try {
        bitmap?.close()
      } catch {
        // Already closed.
      }
      bitmap = null
      fallbackImg = null
    },
  }
  return { clip }
}

function createWebAudioClip(stream: ResolvedAssetStream): { readonly clip: DecodableVideoClip } {
  let decoded: AudioBuffer | null = null
  let disposed = false
  let lastCursorUs = -1
  const meta = {
    duration: 0,
    width: 0,
    height: 0,
    audioSampleRate: 48_000,
    audioChanCount: 0,
  }

  const ready = (async () => {
    const response = await fetch(stream.streamUrl)
    if (!response.ok) throw new Error(t('音频素材读取失败 ({{status}})', { status: response.status }))
    const buf = await response.arrayBuffer()
    const g = globalThis as unknown as {
      OfflineAudioContext?: new (ch: number, len: number, sr: number) => OfflineAudioContext
      AudioContext?: new () => AudioContext
      webkitAudioContext?: new () => AudioContext
    }
    if (g.OfflineAudioContext) {
      const offline = new g.OfflineAudioContext(1, 1, 48_000)
      decoded = await offline.decodeAudioData(buf.slice(0))
    } else if (g.AudioContext || g.webkitAudioContext) {
      const Ctor = g.AudioContext ?? g.webkitAudioContext!
      const ctx = new Ctor()
      try {
        decoded = await ctx.decodeAudioData(buf.slice(0))
      } finally {
        void ctx.close().catch(() => undefined)
      }
    }
    if (decoded) {
      meta.duration = Math.round(decoded.duration * 1_000_000)
      meta.audioSampleRate = decoded.sampleRate
      meta.audioChanCount = decoded.numberOfChannels
    }
    return { duration: meta.duration, width: 0, height: 0 }
  })()

  const clip: DecodableVideoClip = {
    ready,
    meta,
    async tick(timeUs: number): Promise<ClipTickResult> {
      await ready
      if (disposed || !decoded) return { audio: [], state: 'done' }
      const clampedUs = Math.max(0, Math.min(meta.duration, Math.round(timeUs)))
      const prevUs =
        lastCursorUs < 0 || clampedUs < lastCursorUs || clampedUs - lastCursorUs > 250_000
          ? Math.max(0, clampedUs - 33_333)
          : lastCursorUs
      lastCursorUs = clampedUs
      const sr = decoded.sampleRate
      const startSample = Math.max(0, Math.min(decoded.length, Math.floor((prevUs / 1_000_000) * sr)))
      const endSample = Math.max(startSample, Math.min(decoded.length, Math.floor((clampedUs / 1_000_000) * sr)))
      const audio: Float32Array[] = []
      if (endSample > startSample) {
        for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
          audio.push(decoded.getChannelData(ch).slice(startSample, endSample))
        }
      }
      return { audio, state: clampedUs >= meta.duration ? 'done' : 'success' }
    },
    destroy(): void {
      disposed = true
      decoded = null
    },
  }
  return { clip }
}

function defaultClipFactory(stream: ResolvedAssetStream): {
  readonly clip: DecodableVideoClip
  readonly source?: HbsRangeMp4Source
} {
  if (isStillImageStream(stream)) {
    return createStillImageClip(stream)
  }
  if (isAudioOnlyStream(stream)) {
    return createWebAudioClip(stream)
  }
  const source = createHbsRangeMp4Source(stream.streamUrl, stream.byteLength, {
    name: `${stream.assetId}.mp4`,
  })
  const clip = new MP4Clip(toMp4ClipSource(source), { audio: true })
  return { clip, source }
}

/**
 * Unified multi-segment timeline player for HBS Video Studio:
 * - Zero-OPFS HTTP 206 Range streaming via `MP4Clip`
 * - Single-pass WebGL2 effects (6 LUTs, exposure/contrast/temp, HSV chroma key, 6 camera presets, 9:16 dual-screen)
 * - 6 non-VIP local fancy captions with word-level KTV highlight and speaker colors
 * - Deterministic sandboxed HTML motion-card overlay (`window.__hbsStudio.seek(t)`)
 * - WebAudio BGM `-12 dB` ducking playback and `±1.5s` seam audition auto-stop
 * - Seamless `proxy` ↔ `original` hot switching and fullscreen canvas reuse via `moveBefore`
 */
export function createTimelinePlayer(options?: TimelinePlayerOptions): TimelinePlayer {
  const hasDom = typeof document !== 'undefined'
  const nowFn = options?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))

  let stageElement: HTMLElement | null = null
  let displayCanvas: HTMLCanvasElement | null = options?.canvas ?? null
  let displayCtx: CanvasRenderingContext2D | null = null
  let motionLayer: HtmlMotionOverlayLayer | null = null

  if (hasDom) {
    if (!displayCanvas) {
      displayCanvas = document.createElement('canvas')
      displayCanvas.width = 1280
      displayCanvas.height = 720
    }
    displayCanvas.style.display = 'block'
    displayCanvas.style.width = '100%'
    displayCanvas.style.height = '100%'
    displayCanvas.style.objectFit = 'contain'
    displayCtx = displayCanvas.getContext('2d')

    if (options?.overlayContainer) {
      stageElement = options.overlayContainer
      if (!displayCanvas.parentElement) {
        stageElement.appendChild(displayCanvas)
      }
      motionLayer = createHtmlMotionOverlayLayer(stageElement, {
        defaultTokens: options.motionTokens,
        onCardError: (id, msg) => options.onError?.(new Error(t('动效卡 {{id}} 渲染失败：{{message}}', { id, message: msg }))),
      })
    } else {
      stageElement = document.createElement('div')
      stageElement.className = 'vs-player-stage'
      stageElement.style.position = 'relative'
      stageElement.style.width = '100%'
      stageElement.style.height = '100%'
      if (displayCanvas.parentElement) {
        const parent = displayCanvas.parentElement
        parent.insertBefore(stageElement, displayCanvas)
      }
      stageElement.appendChild(displayCanvas)
      motionLayer = createHtmlMotionOverlayLayer(stageElement, {
        defaultTokens: options?.motionTokens,
        onCardError: (id, msg) => options?.onError?.(new Error(t('动效卡 {{id}} 渲染失败：{{message}}', { id, message: msg }))),
      })
    }
  }

  const ownedEffectProcessor = !options?.effectProcessor
  let effectProcessor: VideoEffectProcessor | null = options?.effectProcessor ?? null
  const ownedCaptionRenderer = !options?.captionRenderer
  const captionRenderer: FancyCaptionRenderer = options?.captionRenderer ?? createFancyCaptionRenderer()
  const ownedAudioScheduler = !options?.audioScheduler
  const audioScheduler: TimelineAudioScheduler = options?.audioScheduler ?? createTimelineAudioScheduler()
  const clipFactory: ClipFactory = options?.clipFactory ?? defaultClipFactory

  let timeline: CompiledTimelineLike | null = null
  let resolver: AssetStreamResolver | null = null
  let previewMode: PreviewQualityMode = options?.initialPreviewMode ?? 'proxy'
  let playbackRate: PlaybackRate = normalizePlaybackRate(options?.initialPlaybackRate ?? 1)
  let captionOptions: CaptionRenderOptions = options?.captionOptions ?? {}
  let beatGridUs: readonly number[] = options?.beatGridUs ?? []

  let playheadUs = 0
  let playing = false
  let auditionWindow: SeamAuditionWindow | null = null
  let dualScreenRatioOverride: number | null = null
  let dualScreenSwapped = false
  const liveEffectOverrides = new Map<string, Partial<VideoSegmentEffectsInput>>()

  const loadedAssets = new Map<string, LoadedAssetEntry>()
  const lastAudioSourceCursor = new Map<string, number>()

  let destroyed = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let lastClockMs = 0
  let tickBusy = false
  let seekInFlight = false
  let queuedSeekUs: number | null = null
  let activeSeekResolvers: Array<() => void> = []

  audioScheduler.setPlaybackRate(playbackRate)

  function ensureEffectProcessor(width: number, height: number): VideoEffectProcessor | null {
    if (effectProcessor) return effectProcessor
    if (!hasDom && typeof OffscreenCanvas === 'undefined') return null
    effectProcessor = createSinglePassVideoEffectProcessor({
      preferCanvas2d: options?.preferCanvas2dEffects,
      initialWidth: width,
      initialHeight: height,
    })
    return effectProcessor
  }

  function closeEntry(entry: LoadedAssetEntry): void {
    if (entry.lastFrame) {
      try {
        entry.lastFrame.close()
      } catch {
        // Already closed.
      }
      entry.lastFrame = null
    }
    try {
      entry.clip.destroy()
    } catch {
      // Ignore destroy errors.
    }
    entry.source?.close()
  }

  function effectiveEffectsFor(segment: CompiledVideoSegmentLike): VideoSegmentEffectsInput {
    const patch =
      liveEffectOverrides.get(segment.segmentId) ?? liveEffectOverrides.get(segment.clipId)
    const merged: VideoSegmentEffectsInput = patch ? { ...segment.effects, ...patch } : segment.effects
    if (
      segment.trackIndex === 0 &&
      dualScreenRatioOverride !== null &&
      (timeline?.aspect === '9:16_dual' || merged.dualScreenSplitRatio !== undefined)
    ) {
      return {
        ...merged,
        dualScreenSplitRatio: dualScreenRatioOverride,
      }
    }
    return merged
  }

  async function syncAssetPool(
    compiled: CompiledTimelineLike,
    assetResolver: AssetStreamResolver,
    mode: PreviewQualityMode,
  ): Promise<void> {
    const neededAssetIds = new Set<string>()
    for (const seg of compiled.videoSegments) neededAssetIds.add(seg.assetId)
    for (const seg of compiled.audioSegments) neededAssetIds.add(seg.assetId)

    for (const [assetId, entry] of loadedAssets) {
      if (!neededAssetIds.has(assetId)) {
        closeEntry(entry)
        loadedAssets.delete(assetId)
      }
    }

    await Promise.all(
      [...neededAssetIds].map(async assetId => {
        const resolved = await assetResolver(assetId, mode)
        if (!resolved || destroyed) return
        const existing = loadedAssets.get(assetId)
        if (existing && existing.streamUrl === resolved.streamUrl) {
          return
        }
        const created = clipFactory(resolved)
        await created.clip.ready
        if (destroyed) {
          created.clip.destroy()
          created.source?.close()
          return
        }
        if (existing) {
          closeEntry(existing)
        }
        loadedAssets.set(assetId, {
          assetId,
          streamUrl: resolved.streamUrl,
          usedProxy: resolved.usedProxy,
          clip: created.clip,
          source: created.source,
          lastFrame: null,
          lastSourceTimeUs: -1,
        })
      }),
    )
  }

  function compositeFrameFromCache(targetUs: number): void {
    if (!timeline || !displayCanvas || !displayCtx) return
    const width = timeline.width
    const height = timeline.height
    if (displayCanvas.width !== width || displayCanvas.height !== height) {
      displayCanvas.width = width
      displayCanvas.height = height
    }

    displayCtx.clearRect(0, 0, width, height)
    displayCtx.fillStyle = '#000000'
    displayCtx.fillRect(0, 0, width, height)

    const processor = ensureEffectProcessor(width, height)
    const activeVideos = findActiveVideoSegments(timeline, targetUs)

    for (const match of activeVideos) {
      const entry = loadedAssets.get(match.segment.assetId)
      const frame = entry?.lastFrame
      if (!frame) continue

      const effects = effectiveEffectsFor(match.segment)
      const srcW = frame.displayWidth || frame.codedWidth || entry.clip.meta.width || width
      const srcH = frame.displayHeight || frame.codedHeight || entry.clip.meta.height || height

      displayCtx.save()
      displayCtx.globalAlpha = match.opacity
      if (processor) {
        const processed = processor.render(frame as FrameDrawableSource, effects, {
          srcWidth: srcW,
          srcHeight: srcH,
          dstWidth: width,
          dstHeight: height,
          aspect: match.segment.trackIndex === 0 ? timeline.aspect : undefined,
          progress: match.progress,
          cropNorm: match.segment.cropNorm,
          dualSwapped: match.segment.trackIndex === 0 ? dualScreenSwapped : false,
        })
        displayCtx.drawImage(processed, 0, 0, width, height)
      } else {
        displayCtx.drawImage(frame as unknown as CanvasImageSource, 0, 0, width, height)
      }
      displayCtx.restore()
    }

    captionRenderer.renderToContext(displayCtx, width, height, timeline.subtitles, targetUs, captionOptions)
    motionLayer?.syncPlayhead(targetUs)
  }

  async function renderAtUs(targetUs: number, scheduleAudio: boolean, prevUs: number): Promise<void> {
    if (!timeline || destroyed) return
    const clampedUs = Math.round(clamp(targetUs, 0, timeline.totalDurationUs))
    const activeVideos = findActiveVideoSegments(timeline, clampedUs)
    const activeAudios = scheduleAudio ? findActiveAudioSegments(timeline, clampedUs) : []

    const videoAssetTicked = new Set<string>()
    for (const match of activeVideos) {
      const entry = loadedAssets.get(match.segment.assetId)
      if (!entry) continue
      videoAssetTicked.add(match.segment.assetId)

      const needDecode =
        entry.lastFrame === null || Math.abs(entry.lastSourceTimeUs - match.sourceTimeUs) > 1000
      if (!needDecode) continue

      const matchingAudio = scheduleAudio
        ? activeAudios.find(a => a.segment.assetId === match.segment.assetId)
        : undefined
      const prevAudioSrc = matchingAudio ? lastAudioSourceCursor.get(matchingAudio.segment.segmentId) : undefined
      const targetSrc = match.sourceTimeUs

      if (matchingAudio && prevAudioSrc !== undefined && targetSrc > prevAudioSrc + MAX_AUDIO_STEP_US) {
        let cursor = prevAudioSrc + MAX_AUDIO_STEP_US
        while (cursor < targetSrc) {
          const midTick = await entry.clip.tick(cursor)
          midTick.video?.close()
          if (destroyed) return
          if (midTick.audio.length > 0) {
            audioScheduler.schedulePcmChunk(
              midTick.audio,
              matchingAudio.segment,
              Math.min(prevUs, clampedUs),
              clampedUs,
              entry.clip.meta.audioSampleRate || timeline.sampleRate,
            )
          }
          cursor += MAX_AUDIO_STEP_US
        }
      }

      const tickRet = await entry.clip.tick(targetSrc)
      if (destroyed) {
        tickRet.video?.close()
        return
      }
      if (tickRet.video) {
        if (entry.lastFrame) {
          try {
            entry.lastFrame.close()
          } catch {
            // Already closed.
          }
        }
        entry.lastFrame = tickRet.video
        entry.lastSourceTimeUs = targetSrc
      }

      if (matchingAudio && tickRet.audio.length > 0) {
        const audioStart = Math.min(prevUs, clampedUs)
        audioScheduler.schedulePcmChunk(
          tickRet.audio,
          matchingAudio.segment,
          audioStart,
          clampedUs,
          entry.clip.meta.audioSampleRate || timeline.sampleRate,
        )
        lastAudioSourceCursor.set(matchingAudio.segment.segmentId, matchingAudio.sourceTimeUs)
      } else if (matchingAudio) {
        lastAudioSourceCursor.set(matchingAudio.segment.segmentId, matchingAudio.sourceTimeUs)
      }
    }

    if (scheduleAudio) {
      for (const audioMatch of activeAudios) {
        if (videoAssetTicked.has(audioMatch.segment.assetId)) continue
        const entry = loadedAssets.get(audioMatch.segment.assetId)
        if (!entry) continue

        const prevSrc = lastAudioSourceCursor.get(audioMatch.segment.segmentId)
        const targetSrc = audioMatch.sourceTimeUs
        if (prevSrc !== undefined && targetSrc > prevSrc && targetSrc - prevSrc > MAX_AUDIO_STEP_US) {
          // Step in sub-80ms slices so AudioFrameFinder never drops into seek-reset.
          let cursor = prevSrc
          while (cursor < targetSrc) {
            cursor = Math.min(targetSrc, cursor + MAX_AUDIO_STEP_US)
            const res = await entry.clip.tick(cursor)
            res.video?.close()
            if (res.audio.length > 0) {
              audioScheduler.schedulePcmChunk(
                res.audio,
                audioMatch.segment,
                Math.min(prevUs, clampedUs),
                clampedUs,
                entry.clip.meta.audioSampleRate || timeline.sampleRate,
              )
            }
          }
        } else {
          const res = await entry.clip.tick(targetSrc)
          res.video?.close()
          if (res.audio.length > 0) {
            audioScheduler.schedulePcmChunk(
              res.audio,
              audioMatch.segment,
              Math.min(prevUs, clampedUs),
              clampedUs,
              entry.clip.meta.audioSampleRate || timeline.sampleRate,
            )
          }
        }
        lastAudioSourceCursor.set(audioMatch.segment.segmentId, targetSrc)
      }

      if (beatGridUs.length > 0 && clampedUs > prevUs) {
        audioScheduler.scheduleBeatClicks(beatGridUs, prevUs, clampedUs)
      }
    }

    compositeFrameFromCache(clampedUs)
    playheadUs = clampedUs
    options?.onTimeUpdate?.(playheadUs, timeline.totalDurationUs)
  }

  function clearLoopHandles(): void {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearTimeout(timerId)
    }
    timerId = null
  }

  function scheduleNextTick(): void {
    if (!playing || destroyed) return
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null
        void runPlaybackTick()
      })
    } else {
      timerId = setTimeout(() => {
        timerId = null
        void runPlaybackTick()
      }, 16)
    }
  }

  async function runPlaybackTick(): Promise<void> {
    if (!playing || !timeline || destroyed) return
    if (tickBusy) {
      scheduleNextTick()
      return
    }

    tickBusy = true
    try {
      const nowMs = nowFn()
      const elapsedMs = Math.max(0, Math.min(100, nowMs - lastClockMs))
      lastClockMs = nowMs
      const deltaUs = Math.round(elapsedMs * 1000 * playbackRate)
      const prevUs = playheadUs
      const stopLimitUs = auditionWindow ? auditionWindow.endUs : timeline.totalDurationUs
      const nextUs = Math.min(stopLimitUs, prevUs + deltaUs)

      await renderAtUs(nextUs, true, prevUs)

      if (!playing || destroyed) return

      if (auditionWindow && playheadUs >= auditionWindow.endUs) {
        const finishedWindow = auditionWindow
        auditionWindow = null
        playing = false
        clearLoopHandles()
        audioScheduler.stopAll()
        options?.onPlayStateChange?.(false)
        options?.onSeamAuditionEnded?.(finishedWindow)
        return
      }

      if (playheadUs >= timeline.totalDurationUs) {
        playing = false
        clearLoopHandles()
        audioScheduler.stopAll()
        options?.onPlayStateChange?.(false)
        return
      }
    } catch (error) {
      playing = false
      clearLoopHandles()
      audioScheduler.stopAll()
      options?.onPlayStateChange?.(false)
      options?.onError?.(error instanceof Error ? error : new Error(String(error)))
      return
    } finally {
      tickBusy = false
    }

    scheduleNextTick()
  }

  async function drainSeekQueue(): Promise<void> {
    if (seekInFlight) return
    seekInFlight = true
    try {
      while (queuedSeekUs !== null && !destroyed) {
        const target = queuedSeekUs
        queuedSeekUs = null
        audioScheduler.stopAll()
        lastAudioSourceCursor.clear()
        await renderAtUs(target, false, target)
      }
    } catch (error) {
      options?.onError?.(error instanceof Error ? error : new Error(String(error)))
    } finally {
      seekInFlight = false
      const pending = activeSeekResolvers
      activeSeekResolvers = []
      for (const resolve of pending) resolve()
    }
  }

  async function seekUs(us: number): Promise<void> {
    if (destroyed) return
    const maxUs = timeline?.totalDurationUs ?? 0
    const target = Math.round(clamp(us, 0, Math.max(0, maxUs)))
    playheadUs = target
    if (!timeline) {
      motionLayer?.syncPlayhead(target)
      options?.onTimeUpdate?.(target, 0)
      return
    }
    queuedSeekUs = target
    const done = new Promise<void>(resolve => {
      activeSeekResolvers.push(resolve)
    })
    void drainSeekQueue()
    await done
  }

  function pause(): void {
    const wasPlaying = playing
    playing = false
    auditionWindow = null
    clearLoopHandles()
    audioScheduler.stopAll()
    if (wasPlaying) {
      options?.onPlayStateChange?.(false)
    }
  }

  async function play(): Promise<void> {
    if (destroyed || !timeline) return
    if (playheadUs >= timeline.totalDurationUs && !auditionWindow) {
      await seekUs(0)
    }
    await audioScheduler.resume()
    if (destroyed) return
    if (!playing) {
      playing = true
      lastClockMs = nowFn()
      options?.onPlayStateChange?.(true)
      scheduleNextTick()
    }
  }

  async function stepFrame(deltaFrames: number): Promise<number> {
    pause()
    if (!timeline) return playheadUs
    const target = stepPlayheadByFrames(playheadUs, deltaFrames, timeline.fpsRate, timeline.totalDurationUs)
    await seekUs(target)
    return playheadUs
  }

  async function auditionSeam(seamTimeUs: number, halfWindowSec = 1.5): Promise<SeamAuditionWindow> {
    if (!timeline) {
      throw new Error(t('请先加载时间线再试听接缝'))
    }
    pause()
    const win = computeSeamAuditionWindow(seamTimeUs, timeline.totalDurationUs, halfWindowSec)
    await seekUs(win.startUs)
    if (win.endUs <= win.startUs) {
      options?.onSeamAuditionEnded?.(win)
      return win
    }
    auditionWindow = win
    await play()
    return win
  }

  async function loadTimeline(
    compiled: CompiledTimelineLike,
    assetUrlResolver: AssetStreamResolver,
    loadOptions?: LoadTimelineOptions,
  ): Promise<void> {
    if (destroyed) return
    const wasPlaying = playing
    pause()
    timeline = compiled
    resolver = assetUrlResolver

    if (loadOptions?.captionOptions) {
      captionOptions = { ...captionOptions, ...loadOptions.captionOptions }
    }
    if (loadOptions?.beatGridUs) {
      beatGridUs = loadOptions.beatGridUs
    }
    if (loadOptions?.motionCards) {
      motionLayer?.setCards(loadOptions.motionCards)
    }

    await syncAssetPool(compiled, assetUrlResolver, previewMode)
    if (destroyed) return

    const targetUs = loadOptions?.preservePlayhead ? clamp(playheadUs, 0, compiled.totalDurationUs) : 0
    await seekUs(targetUs)

    if (wasPlaying && !destroyed) {
      await play()
    }
  }

  async function setPreviewMode(mode: PreviewQualityMode): Promise<void> {
    if (destroyed || mode === previewMode) return
    const wasPlaying = playing
    const savedUs = playheadUs
    previewMode = mode
    options?.onPreviewModeChanged?.(mode)
    if (timeline && resolver) {
      pause()
      await syncAssetPool(timeline, resolver, previewMode)
      if (destroyed) return
      await seekUs(savedUs)
      if (wasPlaying) {
        await play()
      }
    }
  }

  async function loadSvgDataUrlImage(svgMarkup: string): Promise<HTMLImageElement> {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error(t('动效卡 SVG 图像解码失败')))
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`
    })
  }

  async function captureFramePng(): Promise<Blob> {
    if (!displayCanvas) {
      throw new Error(t('当前环境没有可抓取的监视器画布'))
    }
    // Re-composite latest cached frame so captions & live effects are included.
    if (timeline) {
      compositeFrameFromCache(playheadUs)
    }

    const width = Math.max(2, displayCanvas.width)
    const height = Math.max(2, displayCanvas.height)
    const activeCards = motionLayer ? await motionLayer.captureActiveCards(width, height, playheadUs) : []

    let exportCanvas: HTMLCanvasElement = displayCanvas
    if (activeCards.length > 0 && typeof document !== 'undefined') {
      const composite = document.createElement('canvas')
      composite.width = width
      composite.height = height
      const compCtx = composite.getContext('2d')
      if (compCtx) {
        compCtx.drawImage(displayCanvas, 0, 0, width, height)
        for (const card of activeCards) {
          try {
            const img = await loadSvgDataUrlImage(card.svgMarkup)
            compCtx.save()
            compCtx.globalAlpha = clamp(card.opacity, 0, 1)
            compCtx.drawImage(img, 0, 0, width, height)
            compCtx.restore()
          } catch {
            // Skip unreadable card snapshot while preserving base video frame.
          }
        }
        exportCanvas = composite
      }
    }

    return await new Promise<Blob>((resolve, reject) => {
      exportCanvas.toBlob(blob => {
        if (blob) resolve(blob)
        else reject(new Error(t('导出当前帧 PNG 失败')))
      }, 'image/png')
    })
  }

  function mountTo(container: HTMLElement): void {
    if (destroyed || !stageElement) return
    moveNodePreservingState(container, stageElement)
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    playing = false
    auditionWindow = null
    clearLoopHandles()
    for (const entry of loadedAssets.values()) {
      closeEntry(entry)
    }
    loadedAssets.clear()
    lastAudioSourceCursor.clear()
    liveEffectOverrides.clear()
    if (ownedEffectProcessor) {
      effectProcessor?.dispose()
      effectProcessor = null
    }
    if (ownedCaptionRenderer) {
      captionRenderer.dispose()
    }
    if (ownedAudioScheduler) {
      void audioScheduler.dispose()
    }
    motionLayer?.destroy()
    motionLayer = null
  }

  return {
    get stageElement() {
      return stageElement
    },
    get canvas() {
      return displayCanvas
    },
    get motionLayer() {
      return motionLayer
    },
    getState(): TimelinePlayerStateSnapshot {
      return {
        playing,
        playheadUs,
        totalDurationUs: timeline?.totalDurationUs ?? 0,
        playbackRate,
        previewMode,
        auditionWindow,
        loadedClipCount: loadedAssets.size,
      }
    },
    mountTo,
    loadTimeline,
    play,
    pause,
    seekUs,
    stepFrame,
    setPlaybackRate(rate) {
      playbackRate = normalizePlaybackRate(rate)
      audioScheduler.setPlaybackRate(playbackRate)
    },
    setPreviewMode,
    setMasterVolume(volume) {
      audioScheduler.setMasterVolume(volume)
    },
    setMuted(muted) {
      audioScheduler.setMuted(muted)
    },
    setBeatClickEnabled(enabled) {
      audioScheduler.setBeatClickEnabled(enabled)
    },
    setCaptionOptions(nextOptions) {
      captionOptions = { ...captionOptions, ...nextOptions }
      if (!playing && timeline) {
        compositeFrameFromCache(playheadUs)
      }
    },
    setLiveEffectsOverride(clipOrSegmentId, patch) {
      const prev = liveEffectOverrides.get(clipOrSegmentId) ?? {}
      liveEffectOverrides.set(clipOrSegmentId, { ...prev, ...patch })
      if (!playing && timeline) {
        compositeFrameFromCache(playheadUs)
      }
    },
    setDualScreenSplitRatio(ratio) {
      dualScreenRatioOverride = clampDualScreenSplitRatio(ratio)
      if (!playing && timeline) {
        compositeFrameFromCache(playheadUs)
      }
    },
    setDualScreenSwapped(swapped) {
      dualScreenSwapped = Boolean(swapped)
      if (!playing && timeline) {
        compositeFrameFromCache(playheadUs)
      }
    },
    setMotionCards(cards) {
      motionLayer?.setCards(cards)
      motionLayer?.syncPlayhead(playheadUs)
    },
    configureMotionCard(overlayId, paramsPatch, tokenOverrides) {
      motionLayer?.configureCard(overlayId, paramsPatch, tokenOverrides)
    },
    setMotionTokens(tokens) {
      motionLayer?.setGlobalTokens(tokens)
    },
    auditionSeam,
    captureFramePng,
    destroy,
  }
}
