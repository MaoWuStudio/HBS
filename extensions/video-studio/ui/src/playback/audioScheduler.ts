// SPDX-License-Identifier: MPL-2.0

export type PlaybackRate = 0.75 | 1 | 1.25 | 1.5 | 2

export const ALLOWED_PLAYBACK_RATES: readonly PlaybackRate[] = [0.75, 1, 1.25, 1.5, 2]

export interface AudioDuckingKeyframe {
  readonly outputTimeUs: number
  readonly gainDb: number
}

export interface CompiledAudioSegmentLike {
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
  readonly duckingKeyframes?: readonly AudioDuckingKeyframe[]
}

export interface SeamAuditionWindow {
  readonly seamTimeUs: number
  readonly startUs: number
  readonly endUs: number
  readonly halfWindowUs: number
}

export interface TimelineAudioSchedulerOptions {
  readonly sampleRate?: number
  readonly masterVolume?: number
  readonly muted?: boolean
  readonly beatClickEnabled?: boolean
  readonly audioContextFactory?: () => AudioContext
}

export interface TimelineAudioScheduler {
  readonly sampleRate: number
  readonly state: AudioContextState | 'unavailable'
  resume(): Promise<void>
  setPlaybackRate(rate: PlaybackRate): void
  setMasterVolume(volume: number): void
  setMuted(muted: boolean): void
  setBeatClickEnabled(enabled: boolean): void
  schedulePcmChunk(
    pcmChannels: readonly Float32Array[],
    segment: CompiledAudioSegmentLike,
    outputTimeStartUs: number,
    outputTimeEndUs: number,
    sourceSampleRate?: number,
  ): void
  scheduleBeatClicks(beatGridUs: readonly number[], windowStartUs: number, windowEndUs: number): void
  stopAll(): void
  dispose(): Promise<void>
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function normalizePlaybackRate(rate: number): PlaybackRate {
  if (ALLOWED_PLAYBACK_RATES.includes(rate as PlaybackRate)) {
    return rate as PlaybackRate
  }
  let nearest: PlaybackRate = 1
  let bestDist = Infinity
  for (const candidate of ALLOWED_PLAYBACK_RATES) {
    const dist = Math.abs(candidate - rate)
    if (dist < bestDist) {
      bestDist = dist
      nearest = candidate
    }
  }
  return nearest
}

export function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db)) return 1
  if (db <= -96) return 0
  return Math.pow(10, clamp(db, -96, 24) / 20)
}

/**
 * Evaluates piecewise-linear BGM -12 dB ducking gain in dB at `outputTimeUs`,
 * matching backend `timeline-compiler/src/compiler/audioDuckingEnvelope.ts` `gainAt(...)` 1:1.
 */
export function evaluateDuckingGainDb(
  keyframes: readonly AudioDuckingKeyframe[] | undefined,
  outputTimeUs: number,
): number {
  if (!keyframes || keyframes.length === 0) return 0
  const right = keyframes.findIndex(k => k.outputTimeUs >= outputTimeUs)
  if (right < 0) return keyframes[keyframes.length - 1]?.gainDb ?? 0
  const b = keyframes[right]!
  const a = keyframes[right - 1]
  if (!a) return b.gainDb
  const span = b.outputTimeUs - a.outputTimeUs
  if (span <= 0) return b.gainDb
  return a.gainDb + ((b.gainDb - a.gainDb) * (outputTimeUs - a.outputTimeUs)) / span
}

/**
 * Evaluates exact linear amplitude gain for an audio segment at `outputTimeUs`,
 * combining mute state, `volumeDb`, BGM ducking envelope (`-12 dB`), and quarter-sine
 * edge fades (`afade curve=qsin`, skipped when `skipFadeIn`/`skipFadeOut` is true).
 */
export function evaluateAudioSegmentGain(
  segment: CompiledAudioSegmentLike,
  outputTimeUs: number,
): number {
  if (segment.muted) return 0
  if (outputTimeUs < segment.outputStartUs || outputTimeUs > segment.outputEndUs) return 0

  const duckDb = evaluateDuckingGainDb(segment.duckingKeyframes, outputTimeUs)
  let gain = dbToLinearGain(segment.volumeDb + duckDb)

  const localUs = outputTimeUs - segment.outputStartUs
  const remainingUs = segment.outputEndUs - outputTimeUs

  if (!segment.skipFadeIn && segment.fadeInUs > 0 && localUs < segment.fadeInUs) {
    const t = clamp(localUs / segment.fadeInUs, 0, 1)
    gain *= Math.sin((t * Math.PI) / 2)
  }
  if (!segment.skipFadeOut && segment.fadeOutUs > 0 && remainingUs < segment.fadeOutUs) {
    const t = clamp(remainingUs / segment.fadeOutUs, 0, 1)
    gain *= Math.sin((t * Math.PI) / 2)
  }

  return clamp(gain, 0, 4)
}

/**
 * Computes clamped `[seamTimeUs - halfWindowSec, seamTimeUs + halfWindowSec]` seam audition window.
 */
export function computeSeamAuditionWindow(
  seamTimeUs: number,
  totalDurationUs: number,
  halfWindowSec = 1.5,
): SeamAuditionWindow {
  const safeDuration = Math.max(0, Math.round(totalDurationUs))
  const clampedSeam = Math.round(clamp(seamTimeUs, 0, safeDuration))
  const halfWindowUs = Math.max(100_000, Math.round(clamp(halfWindowSec, 0.1, 15) * 1_000_000))
  const startUs = Math.max(0, clampedSeam - halfWindowUs)
  const endUs = Math.min(safeDuration, clampedSeam + halfWindowUs)
  return {
    seamTimeUs: clampedSeam,
    startUs,
    endUs,
    halfWindowUs,
  }
}

export function findBeatsInWindow(
  beatGridUs: readonly number[],
  windowStartUs: number,
  windowEndUs: number,
): readonly number[] {
  if (beatGridUs.length === 0 || windowEndUs <= windowStartUs) return []
  const hits: number[] = []
  for (const beatUs of beatGridUs) {
    if (beatUs >= windowStartUs && beatUs < windowEndUs) {
      hits.push(beatUs)
    }
  }
  return hits
}

function getDefaultAudioContextCtor(): (new (opts?: AudioContextOptions) => AudioContext) | null {
  if (typeof globalThis === 'undefined') return null
  const g = globalThis as unknown as {
    AudioContext?: new (opts?: AudioContextOptions) => AudioContext
    webkitAudioContext?: new (opts?: AudioContextOptions) => AudioContext
  }
  return g.AudioContext ?? g.webkitAudioContext ?? null
}

/**
 * WebAudio lookahead scheduler for multi-track decoded PCM playback,
 * real-time BGM `-12 dB` ducking gain ramps, beat-grid audition clicks,
 * and clean `stopAll()` on seek/pause/seam-audition end.
 */
export function createTimelineAudioScheduler(
  options?: TimelineAudioSchedulerOptions,
): TimelineAudioScheduler {
  const targetSampleRate = options?.sampleRate ?? 48_000
  let masterVolume = clamp(options?.masterVolume ?? 1, 0, 2)
  let muted = Boolean(options?.muted)
  let beatClickEnabled = Boolean(options?.beatClickEnabled)
  let playbackRate: PlaybackRate = 1
  let disposed = false

  let ctx: AudioContext | null = null
  let masterGain: GainNode | null = null
  const trackCursors = new Map<string, number>()
  const activeNodes = new Set<AudioScheduledSourceNode>()

  function ensureContext(): AudioContext | null {
    if (disposed) return null
    if (ctx) return ctx
    try {
      if (options?.audioContextFactory) {
        ctx = options.audioContextFactory()
      } else {
        const Ctor = getDefaultAudioContextCtor()
        if (!Ctor) return null
        ctx = new Ctor({ sampleRate: targetSampleRate })
      }
      masterGain = ctx.createGain()
      masterGain.gain.value = muted ? 0 : masterVolume
      masterGain.connect(ctx.destination)
      return ctx
    } catch {
      ctx = null
      masterGain = null
      return null
    }
  }

  function applyMasterGain(): void {
    if (!ctx || !masterGain) return
    const target = muted ? 0 : masterVolume
    masterGain.gain.setTargetAtTime(target, ctx.currentTime, 0.008)
  }

  async function resume(): Promise<void> {
    const context = ensureContext()
    if (!context) return
    if (context.state === 'suspended') {
      try {
        await context.resume()
      } catch {
        // Autoplay restriction before user gesture; audio resumes on next interaction.
      }
    }
  }

  function stopAll(): void {
    for (const node of activeNodes) {
      try {
        node.stop()
      } catch {
        // Node may have already ended.
      }
      try {
        node.disconnect()
      } catch {
        // Ignore disconnect error.
      }
    }
    activeNodes.clear()
    trackCursors.clear()
  }

  function schedulePcmChunk(
    pcmChannels: readonly Float32Array[],
    segment: CompiledAudioSegmentLike,
    outputTimeStartUs: number,
    outputTimeEndUs: number,
    sourceSampleRate = targetSampleRate,
  ): void {
    if (disposed || segment.muted || pcmChannels.length === 0) return
    const frameCount = pcmChannels[0]?.length ?? 0
    if (frameCount <= 0) return

    const context = ensureContext()
    if (!context || !masterGain || context.state === 'closed') return

    const channels = Math.min(2, pcmChannels.length)
    const sr = sourceSampleRate > 0 ? sourceSampleRate : targetSampleRate
    const audioBuffer = context.createBuffer(channels, frameCount, sr)
    for (let ch = 0; ch < channels; ch += 1) {
      const channelData = pcmChannels[ch]
      if (!channelData) continue
      const copy = new Float32Array(channelData.length)
      copy.set(channelData)
      audioBuffer.copyToChannel(copy, ch)
    }

    const startGain = evaluateAudioSegmentGain(segment, outputTimeStartUs)
    const endGain = evaluateAudioSegmentGain(segment, outputTimeEndUs)
    if (startGain <= 1e-5 && endGain <= 1e-5) return

    const source = context.createBufferSource()
    source.buffer = audioBuffer
    source.playbackRate.value = playbackRate

    const segGain = context.createGain()
    const now = context.currentTime
    const trackKey = segment.duckingKeyframes ? `bgm:${segment.segmentId}` : 'voice:main'
    const leadTimeSec = 0.035
    let startAt = trackCursors.get(trackKey) ?? now + leadTimeSec
    if (startAt < now + 0.004 || startAt > now + 0.35) {
      startAt = now + leadTimeSec
    }

    const effectiveDurationSec = frameCount / sr / playbackRate
    segGain.gain.setValueAtTime(startGain, startAt)
    segGain.gain.linearRampToValueAtTime(endGain, startAt + Math.max(0.002, effectiveDurationSec))

    source.connect(segGain)
    segGain.connect(masterGain)
    activeNodes.add(source)
    source.onended = () => {
      activeNodes.delete(source)
      try {
        source.disconnect()
        segGain.disconnect()
      } catch {
        // Ignore cleanup errors.
      }
    }

    source.start(startAt)
    trackCursors.set(trackKey, startAt + effectiveDurationSec)
  }

  function scheduleBeatClicks(
    beatGridUs: readonly number[],
    windowStartUs: number,
    windowEndUs: number,
  ): void {
    if (disposed || !beatClickEnabled || muted) return
    const hits = findBeatsInWindow(beatGridUs, windowStartUs, windowEndUs)
    if (hits.length === 0) return

    const context = ensureContext()
    if (!context || !masterGain || context.state === 'closed') return

    const now = context.currentTime
    for (const beatUs of hits) {
      const delaySec = Math.max(0, (beatUs - windowStartUs) / 1_000_000 / playbackRate)
      const osc = context.createOscillator()
      const env = context.createGain()
      osc.type = 'triangle'
      osc.frequency.value = 1180
      const when = now + 0.02 + delaySec
      env.gain.setValueAtTime(0.0001, when)
      env.gain.exponentialRampToValueAtTime(0.14, when + 0.004)
      env.gain.exponentialRampToValueAtTime(0.0001, when + 0.032)
      osc.connect(env)
      env.connect(masterGain)
      activeNodes.add(osc)
      osc.onended = () => {
        activeNodes.delete(osc)
        try {
          osc.disconnect()
          env.disconnect()
        } catch {
          // Ignore cleanup errors.
        }
      }
      osc.start(when)
      osc.stop(when + 0.036)
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    stopAll()
    if (ctx && ctx.state !== 'closed') {
      try {
        await ctx.close()
      } catch {
        // Ignore close errors.
      }
    }
    ctx = null
    masterGain = null
  }

  return {
    get sampleRate() {
      return ctx?.sampleRate ?? targetSampleRate
    },
    get state() {
      return ctx ? ctx.state : 'unavailable'
    },
    resume,
    setPlaybackRate(rate) {
      playbackRate = normalizePlaybackRate(rate)
    },
    setMasterVolume(volume) {
      masterVolume = clamp(volume, 0, 2)
      applyMasterGain()
    },
    setMuted(nextMuted) {
      muted = Boolean(nextMuted)
      applyMasterGain()
    },
    setBeatClickEnabled(enabled) {
      beatClickEnabled = Boolean(enabled)
    },
    schedulePcmChunk,
    scheduleBeatClicks,
    stopAll,
    dispose,
  }
}
