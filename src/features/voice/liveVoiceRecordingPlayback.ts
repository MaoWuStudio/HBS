// SPDX-License-Identifier: MPL-2.0
import {
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  resolveLiveVoiceRecordingScope,
  type LiveVideoSegmentPreview,
  type LiveVoiceRecordingScope,
  type LiveVoiceRecordingSpanDto,
} from '@shared/contracts/modalityRouting'

export interface LiveVoiceCallRecordingMeta {
  readonly sessionId: string
  readonly callId: string
  readonly videoSegments?: readonly LiveVideoSegmentPreview[] | undefined
  readonly found: boolean
  readonly hasAudio: boolean
  readonly mimeType: string
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
  readonly spans: readonly LiveVoiceRecordingSpanDto[]
}

export interface LoadedLiveVoiceCallRecording extends LiveVoiceCallRecordingMeta {
  readonly objectUrl: string
}

interface CachedCallRecordingState {
  meta: LiveVoiceCallRecordingMeta
  blob: Blob | null
  objectUrl: string | null
  metaPromise: Promise<LiveVoiceCallRecordingMeta> | null
  audioPromise: Promise<LoadedLiveVoiceCallRecording | null> | null
  peaksHydrated?: boolean | undefined
  peaksPromise?: Promise<void> | null | undefined
}

const MAX_CACHED_OBJECT_URLS = 16
const recordingCache = new Map<string, CachedCallRecordingState>()
// Until Host confirms the write the Renderer owns the only playable bytes.
const unsavedAudio = new WeakSet<Blob>()
const objectUrlOrder: string[] = []
const readers = new Map<string, number>()
const replacedUrls = new Map<string, Set<string>>()
const cacheListeners = new Set<() => void>()
const externalStopCallbacks = new Set<() => void>()

function makeCacheKey(sessionId: string, callId: string): string {
  return `${sessionId}\0${callId}`
}

function notifyCacheListeners(): void {
  for (const listener of [...cacheListeners]) {
    listener()
  }
}

export function subscribeLiveVoiceRecordingCache(listener: () => void): () => void {
  cacheListeners.add(listener)
  return () => {
    cacheListeners.delete(listener)
  }
}

export function registerExclusiveVoicePlaybackStopper(stopper: () => void): () => void {
  externalStopCallbacks.add(stopper)
  return () => {
    externalStopCallbacks.delete(stopper)
  }
}

export function claimExclusiveVoicePlayback(exemptStopper?: () => void): void {
  for (const stopper of [...externalStopCallbacks]) {
    if (stopper !== exemptStopper) {
      try {
        stopper()
      } catch {
        // Ignore individual player stop failures.
      }
    }
  }
}

function trackObjectUrl(key: string): void {
  const existingIdx = objectUrlOrder.indexOf(key)
  if (existingIdx >= 0) {
    objectUrlOrder.splice(existingIdx, 1)
  }
  objectUrlOrder.push(key)
  pruneObjectUrls()
}

function pruneObjectUrls(): void {
  while (objectUrlOrder.length > MAX_CACHED_OBJECT_URLS) {
    const index = objectUrlOrder.findIndex(key => !readers.has(key))
    if (index < 0) return
    const oldestKey = objectUrlOrder.splice(index, 1)[0]!
    const entry = recordingCache.get(oldestKey)
    if (entry?.objectUrl) {
      revokeRecordingUrl(entry.objectUrl)
      entry.objectUrl = null
      if (entry.blob && !unsavedAudio.has(entry.blob) && !entry.peaksPromise) recordingCache.delete(oldestKey)
    }
  }
}

function revokeRecordingUrl(url: string): void {
  try { URL.revokeObjectURL(url) } catch { /* The playback context may already be gone. */ }
}

export function retainCallRecordingAudio(sessionId: string, callId: string): () => void {
  const key = makeCacheKey(sessionId, callId)
  readers.set(key, (readers.get(key) ?? 0) + 1)
  let active = true
  return () => {
    if (!active) return
    active = false
    const remaining = (readers.get(key) ?? 1) - 1
    if (remaining) readers.set(key, remaining)
    else {
      readers.delete(key)
      for (const url of replacedUrls.get(key) ?? []) revokeRecordingUrl(url)
      replacedUrls.delete(key)
    }
    pruneObjectUrls()
  }
}

export function registerFreshCallRecording(input: {
  readonly sessionId: string
  readonly callId: string
  readonly blob: Blob
  readonly mimeType: string
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
  readonly spans: readonly LiveVoiceRecordingSpanDto[]
}): void {
  const key = makeCacheKey(input.sessionId, input.callId)
  unsavedAudio.add(input.blob)
  const existing = recordingCache.get(key)
  if (existing?.objectUrl) {
    if (readers.has(key)) {
      const urls = replacedUrls.get(key) ?? new Set<string>()
      urls.add(existing.objectUrl)
      replacedUrls.set(key, urls)
    } else revokeRecordingUrl(existing.objectUrl)
  }
  let objectUrl: string | null = null
  try {
    objectUrl = URL.createObjectURL(input.blob)
  } catch {
    objectUrl = null
  }
  const meta: LiveVoiceCallRecordingMeta = {
    sessionId: input.sessionId,
    callId: input.callId,
    found: true,
    hasAudio: Boolean(objectUrl) || input.blob.size > 0,
    mimeType: input.mimeType || 'audio/webm',
    durationMs: Math.max(0, Math.round(input.durationMs)),
    recordingScope: input.recordingScope,
    videoSegments: existing?.meta.videoSegments,
    spans: [...input.spans],
  }
  recordingCache.set(key, {
    meta,
    blob: input.blob,
    objectUrl,
    metaPromise: null,
    audioPromise: null,
    peaksHydrated: input.spans.length > 0 && input.spans.every((s) => Boolean(s.peaks && s.peaks.length > 0)),
    peaksPromise: null,
  })
  if (objectUrl) {
    trackObjectUrl(key)
  }
  notifyCacheListeners()
}

export function acknowledgeSavedCallRecording(sessionId: string, callId: string, blob: Blob): void {
  unsavedAudio.delete(blob)
  const key = makeCacheKey(sessionId, callId)
  const entry = recordingCache.get(key)
  if (entry?.blob === blob && !entry.objectUrl && !entry.peaksPromise) recordingCache.delete(key)
}

export function getCachedCallRecordingMeta(
  sessionId: string | null | undefined,
  callId: string | null | undefined,
): LiveVoiceCallRecordingMeta | null {
  if (!sessionId || !callId) return null
  const entry = recordingCache.get(makeCacheKey(sessionId, callId))
  if (!entry || entry.metaPromise) return null
  return entry.meta
}

export async function refreshCallVideo(sessionId: string, callId: string) {
  const key = makeCacheKey(sessionId, callId)
  const cached = recordingCache.get(key)
  if (!cached) return probeCallRecordingMetadata(sessionId, callId)
  if (cached.metaPromise) await cached.metaPromise
  const result = await window.workbench.loadLiveVoiceRecording({ sessionId, callId, includeAudio: false })
  const entry = recordingCache.get(key)
  if (entry && result.ok) {
    entry.meta = { ...entry.meta, videoSegments: result.videoSegments, found: result.found || entry.meta.found }
    notifyCacheListeners()
  }
  return entry?.meta
}

export async function probeCallRecordingMetadata(
  sessionId: string,
  callId: string,
): Promise<LiveVoiceCallRecordingMeta> {
  const key = makeCacheKey(sessionId, callId)
  const existing = recordingCache.get(key)
  if (existing?.meta.found || existing?.metaPromise) {
    if (existing.metaPromise) return existing.metaPromise
    return existing.meta
  }

  const emptyMeta: LiveVoiceCallRecordingMeta = {
    sessionId,
    callId,
    found: false,
    hasAudio: false,
    mimeType: 'audio/webm',
    durationMs: 0,
    recordingScope: DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
    spans: [],
  }

  if (typeof window === 'undefined' || typeof window.workbench?.loadLiveVoiceRecording !== 'function') {
    return existing?.meta ?? emptyMeta
  }

  const promise: Promise<LiveVoiceCallRecordingMeta> = window.workbench
    .loadLiveVoiceRecording({ sessionId, callId, includeAudio: false })
    .then((result): LiveVoiceCallRecordingMeta => {
      if (!result.ok || !result.found) {
        return emptyMeta
      }
      return {
        sessionId,
        callId,
        found: true,
        hasAudio: result.hasAudio !== false,
        mimeType: result.mimeType ?? 'audio/webm',
        durationMs: typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
          ? Math.max(0, Math.round(result.durationMs))
          : 0,
        recordingScope: resolveLiveVoiceRecordingScope(
          result.recordingScope,
          DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
        ),
        videoSegments: result.videoSegments,
        spans: result.spans ?? [],
      }
    })
    .catch(() => emptyMeta)
    .then((meta) => {
      const current = recordingCache.get(key)
      if (current?.metaPromise !== promise) return current?.meta ?? meta
      recordingCache.set(key, {
        meta,
        blob: current?.blob ?? null,
        objectUrl: current?.objectUrl ?? null,
        metaPromise: null,
        audioPromise: current?.audioPromise ?? null,
        peaksHydrated: current?.peaksHydrated
          ?? (meta.spans.length > 0 && meta.spans.every((s) => Boolean(s.peaks && s.peaks.length > 0))),
        peaksPromise: current?.peaksPromise ?? null,
      })
      notifyCacheListeners()
      return meta
    })

  recordingCache.set(key, {
    meta: existing?.meta ?? emptyMeta,
    blob: existing?.blob ?? null,
    objectUrl: existing?.objectUrl ?? null,
    metaPromise: promise,
    audioPromise: existing?.audioPromise ?? null,
    peaksHydrated: existing?.peaksHydrated,
    peaksPromise: existing?.peaksPromise ?? null,
  })
  return promise
}

export async function ensureCallRecordingLoaded(
  sessionId: string,
  callId: string,
): Promise<LoadedLiveVoiceCallRecording | null> {
  const key = makeCacheKey(sessionId, callId)
  const existing = recordingCache.get(key)
  if (existing?.objectUrl && existing.meta.found) {
    trackObjectUrl(key)
    return {
      ...existing.meta,
      objectUrl: existing.objectUrl,
    }
  }
  if (existing?.audioPromise) {
    return existing.audioPromise
  }
  if (existing?.blob && unsavedAudio.has(existing.blob)) {
    existing.objectUrl = URL.createObjectURL(existing.blob)
    trackObjectUrl(key)
    return { ...existing.meta, objectUrl: existing.objectUrl }
  }
  if (typeof window === 'undefined' || typeof window.workbench?.loadLiveVoiceRecording !== 'function') {
    return null
  }

  const promise: Promise<LoadedLiveVoiceCallRecording | null> = window.workbench
    .loadLiveVoiceRecording({ sessionId, callId, includeAudio: true })
    .then((result): LoadedLiveVoiceCallRecording | null => {
      const current = recordingCache.get(key)
      if (current?.audioPromise !== promise) {
        return current?.objectUrl && current.meta.found ? { ...current.meta, objectUrl: current.objectUrl } : null
      }
      if (!result.ok || !result.found || !result.audioBase64) {
        return null
      }
      const bytes = Uint8Array.fromBase64(result.audioBase64)
      if (bytes.byteLength === 0) return null
      const mimeType = result.mimeType ?? 'audio/webm'
      const blob = new Blob([bytes], { type: mimeType })
      const objectUrl = URL.createObjectURL(blob)
      const mergedSpans = current?.peaksHydrated && current.meta.spans.length === (result.spans?.length ?? 0)
        ? current.meta.spans
        : (result.spans ?? [])
      const meta: LiveVoiceCallRecordingMeta = {
        sessionId,
        callId,
        found: true,
        hasAudio: true,
        mimeType,
        durationMs: typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
          ? Math.max(0, Math.round(result.durationMs))
          : 0,
        recordingScope: resolveLiveVoiceRecordingScope(
          result.recordingScope,
          DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
        ),
        videoSegments: result.videoSegments,
        spans: mergedSpans,
      }
      recordingCache.set(key, {
        meta,
        blob,
        objectUrl,
        metaPromise: null,
        audioPromise: null,
        peaksHydrated: mergedSpans.length > 0 && mergedSpans.every((s) => Boolean(s.peaks && s.peaks.length > 0)),
        peaksPromise: current?.peaksPromise ?? null,
      })
      trackObjectUrl(key)
      notifyCacheListeners()
      return { ...meta, objectUrl }
    })
    .catch(() => null)
    .finally(() => {
      const current = recordingCache.get(key)
      if (current?.audioPromise === promise) current.audioPromise = null
    })

  recordingCache.set(key, {
    meta: existing?.meta ?? {
      sessionId,
      callId,
      found: false,
      hasAudio: false,
      mimeType: 'audio/webm',
      durationMs: 0,
      recordingScope: DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
      spans: [],
    },
    blob: existing?.blob ?? null,
    objectUrl: existing?.objectUrl ?? null,
    metaPromise: existing?.metaPromise ?? null,
    audioPromise: promise,
    peaksHydrated: existing?.peaksHydrated,
    peaksPromise: existing?.peaksPromise ?? null,
  })
  return promise
}

export function findRecordedTurnSpan(
  meta: Pick<LiveVoiceCallRecordingMeta, 'recordingScope' | 'spans'> | null | undefined,
  role: 'user' | 'assistant',
  turnIndex: number,
): LiveVoiceRecordingSpanDto | null {
  if (!meta) return null
  if (role === 'user' && meta.recordingScope !== 'both') return null
  const exact = meta.spans.find(
    (span) => span.role === role && span.turnIndex === turnIndex && span.endMs > span.startMs,
  )
  return exact ?? null
}

function computeSpanBarCount(durationMs: number): number {
  const durationSec = Math.max(0.5, durationMs / 1000)
  return Math.min(220, Math.max(8, Math.round(durationSec * 3.2)))
}

function mapAcousticPeakToBarHeight(rawPeak: number): number {
  const normalized = Math.min(100, Math.max(0, rawPeak)) / 100
  return Math.min(100, Math.max(18, Math.round(18 + Math.pow(normalized, 0.72) * 82)))
}

function buildSpeechCadenceBars(span: LiveVoiceRecordingSpanDto, barCount: number): readonly number[] {
  const text = (span.text ?? '').trim()
  const seedBase = (span.turnIndex + 1) * 97 + (span.role === 'assistant' ? 31 : 13) + Math.round(span.startMs % 89)
  const bars: number[] = []
  for (let i = 0; i < barCount; i += 1) {
    const charIdx = text.length > 0 ? Math.floor((i * text.length) / barCount) : -1
    const ch = charIdx >= 0 ? text[charIdx] ?? '' : ''
    if (ch && /[，,。.!！?？；;：:—\n\s]/u.test(ch)) {
      bars.push(20 + ((seedBase + i * 7) % 8))
      continue
    }
    const code = ch ? ch.codePointAt(0) ?? 65 : seedBase + i * 19
    const edgeTaper = i === 0 || i === barCount - 1 ? 0.58 : i === 1 || i === barCount - 2 ? 0.8 : 1
    const waveA = Math.abs(Math.sin((i + 1) * 0.85 + (seedBase % 17)))
    const waveB = ((code * 13 + i * 29 + seedBase) % 37) / 37
    const raw = (0.34 + waveA * 0.42 + waveB * 0.24) * edgeTaper
    bars.push(Math.min(94, Math.max(20, Math.round(raw * 100))))
  }
  return bars
}

export function computeSpanWaveformBars(span: LiveVoiceRecordingSpanDto): readonly number[] {
  const barCount = computeSpanBarCount(Math.max(0, span.endMs - span.startMs))
  const peaks = span.peaks
  if (!peaks || peaks.length === 0) {
    return buildSpeechCadenceBars(span, barCount)
  }
  if (peaks.length === barCount) {
    return peaks.map(mapAcousticPeakToBarHeight)
  }
  const bars: number[] = []
  for (let i = 0; i < barCount; i += 1) {
    const pos = barCount > 1 ? (i * (peaks.length - 1)) / (barCount - 1) : 0
    const lo = Math.floor(pos)
    const hi = Math.min(peaks.length - 1, Math.ceil(pos))
    const frac = pos - lo
    const blended = peaks[lo]! * (1 - frac) + peaks[hi]! * frac
    bars.push(mapAcousticPeakToBarHeight(blended))
  }
  return bars
}

function extractSpanPeaksFromAudioBuffer(
  audioBuffer: AudioBuffer,
  span: LiveVoiceRecordingSpanDto,
): readonly number[] {
  const sampleRate = audioBuffer.sampleRate || 48_000
  const channelCount = Math.max(1, audioBuffer.numberOfChannels)
  const primary = audioBuffer.getChannelData(0)
  const secondary = channelCount > 1 ? audioBuffer.getChannelData(1) : null
  const totalSamples = primary.length
  const startSample = Math.min(totalSamples, Math.max(0, Math.floor((span.startMs / 1000) * sampleRate)))
  const endSample = Math.min(totalSamples, Math.max(startSample + 1, Math.ceil((span.endMs / 1000) * sampleRate)))
  const sliceLen = endSample - startSample
  if (sliceLen <= 0 || totalSamples === 0) return []

  const bucketCount = computeSpanBarCount(span.endMs - span.startMs)
  const peaks: number[] = []
  for (let b = 0; b < bucketCount; b += 1) {
    const bStart = startSample + Math.floor((b * sliceLen) / bucketCount)
    const bEnd = Math.max(bStart + 1, startSample + Math.floor(((b + 1) * sliceLen) / bucketCount))
    let sumSq = 0
    let count = 0
    const stride = Math.max(1, Math.floor((bEnd - bStart) / 256))
    for (let s = bStart; s < bEnd && s < totalSamples; s += stride) {
      const sample = secondary ? (primary[s]! + secondary[s]!) * 0.5 : primary[s]!
      sumSq += sample * sample
      count += 1
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0
    peaks.push(Math.min(100, Math.max(0, Math.round(Math.min(1, rms * 4.2) * 100))))
  }
  return peaks
}

export async function hydrateCallRecordingSpanPeaks(
  sessionId: string,
  callId: string,
): Promise<void> {
  if (!sessionId || !callId || typeof window === 'undefined') return
  const key = makeCacheKey(sessionId, callId)
  const initial = recordingCache.get(key)
  if (initial?.peaksHydrated) return
  if (initial?.peaksPromise) return initial.peaksPromise

  const AudioCtx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx || typeof AudioCtx.prototype?.decodeAudioData !== 'function') {
    return
  }

  const job = (async () => {
    const release = retainCallRecordingAudio(sessionId, callId)
    try {
      const loaded = await ensureCallRecordingLoaded(sessionId, callId)
      if (!loaded || loaded.spans.length === 0) return
      const current = recordingCache.get(key)
      if (!current || current.peaksHydrated) return
      if (current.meta.spans.every((s) => Boolean(s.peaks && s.peaks.length > 0))) {
        current.peaksHydrated = true
        return
      }
      const blob = current.blob
      if (!blob || typeof blob.arrayBuffer !== 'function') return
      const rawBuffer = await blob.arrayBuffer()
      if (rawBuffer.byteLength === 0) return
      const ctx = new AudioCtx()
      let decoded: AudioBuffer | null = null
      try {
        decoded = await ctx.decodeAudioData(rawBuffer.slice(0))
      } finally {
        if (typeof ctx.close === 'function') {
          void ctx.close().catch(() => {})
        }
      }
      if (!decoded) return
      const latest = recordingCache.get(key)
      if (!latest || latest.blob !== blob) return
      const enrichedSpans = latest.meta.spans.map((span) => {
        if (span.peaks && span.peaks.length > 0) return span
        const extracted = extractSpanPeaksFromAudioBuffer(decoded, span)
        return extracted.length > 0 ? { ...span, peaks: extracted } : span
      })
      latest.meta = {
        ...latest.meta,
        spans: enrichedSpans,
      }
      latest.peaksHydrated = true
      notifyCacheListeners()
    } catch {
      // Fault-isolated: keep speech-cadence bars when audio decoding is unavailable in test or restricted runtimes.
    } finally {
      release()
    }
  })()

  const target = recordingCache.get(key)
  if (target) {
    target.peaksPromise = job
  }
  try { await job } finally {
    const entry = recordingCache.get(key)
    if (entry?.peaksPromise === job) {
      entry.peaksPromise = null
      if (!entry.objectUrl && entry.blob && !unsavedAudio.has(entry.blob)) recordingCache.delete(key)
    }
  }
}

export function __resetLiveVoiceRecordingPlaybackForTests(): void {
  claimExclusiveVoicePlayback()
  for (const entry of recordingCache.values()) {
    if (entry.objectUrl) {
      revokeRecordingUrl(entry.objectUrl)
    }
  }
  recordingCache.clear()
  for (const urls of replacedUrls.values()) for (const url of urls) revokeRecordingUrl(url)
  replacedUrls.clear()
  readers.clear()
  objectUrlOrder.length = 0
}
