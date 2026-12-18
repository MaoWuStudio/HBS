// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { decode, dictionary, fraction, id, jsonValue, natural, rateSchema } from './schema.ts'
import type { Contract } from './schema.ts'

const timeRange = { startUs: natural, endUs: natural }
const ordered = (v: { startUs: number; endUs: number }) => v.startUs <= v.endUs
const span = z.strictObject(timeRange).refine(ordered, '音频区间无效')
const shot = z.strictObject({
  shotId: id, ...timeRange, semanticTags: z.string().array(),
  avgMotion: fraction.optional(), representativePtsUs: natural.optional(),
  hasBurnedInSubtitles: z.boolean().optional(), defaultAudioMode: z.enum(['mute', 'ambient_low', 'keep']),
}).refine(ordered, '镜头区间无效')
export const assetSchema = z.strictObject({
  assetId: id, role: z.enum(['spine', 'broll', 'bgm', 'sfx', 'still', 'ai_video', 'motion_card']),
  sourcePath: id, proxyPath: id.optional(), durationUs: natural, width: natural, height: natural,
  fpsRate: rateSchema, isVfr: z.boolean(), rotationDeg: z.number(), sampleRate: natural, channels: natural,
  hasBurnedInSubtitles: z.boolean().optional(), burnedSubtitleCropRatio: fraction.optional(), shots: shot.array().optional(),
})
const event = z.strictObject({
  id, kind: z.enum(['laughter', 'applause', 'scream', 'music', 'silence', 'speech_burst']),
  ...timeRange, confidence: fraction, wordIds: id.array(),
}).refine(ordered, '声学事件区间无效')
const verbatim = z.strictObject({
  wordId: id, sentenceId: id, text: z.string(), ...timeRange, speakerId: id.optional(),
  isFiller: z.boolean(), isRepetition: z.boolean(), isPause: z.boolean(),
}).refine(ordered, '逐字稿区间无效')
const display = z.strictObject({ wordId: id, text: z.string(), sourceWordIds: id.array().min(1) })
const transcript = z.strictObject({ verbatimWords: verbatim.array(), displayWords: display.array() })
const catalog = z.strictObject({ assetId: id, shots: shot.array() })
export const factSchema = z.strictObject({
  assetId: id, streams: z.array(z.strictObject({
    index: natural, codec: id, kind: id, timeBase: rateSchema, durationUs: natural.optional(),
    width: natural.optional(), height: natural.optional(), channels: natural.optional(), sampleRate: natural.optional(),
  })),
  keyframesUs: natural.array(), vfrPtsMapPath: id.optional(), waveformPeaksPath: id.optional(),
  signals: z.strictObject({
    channelPeaks: z.number().array().array(), roiMotion: z.number().array(), beatGridUs: natural.array(),
    speechSpansUs: span.array().optional(), silenceSpansUs: span.array().optional(),
  }),
  transcript, acousticEvents: event.array(), visualCatalog: catalog.optional(),
  unmappedAcousticEvents: z.strictObject({ raw: dictionary(jsonValue), wordIds: id.array() }).array().optional(),
}).refine(v => !v.visualCatalog || v.visualCatalog.assetId === v.assetId, '镜头目录与素材不匹配')

export type ShotSegment = Contract<typeof shot>
export type AssetVisualCatalog = Contract<typeof catalog>
export type MediaAssetRecord = Contract<typeof assetSchema>
export type AcousticEvent = Contract<typeof event>
export type VerbatimWord = Contract<typeof verbatim>
export type DisplayWord = Contract<typeof display>
export type DualTranscript = Contract<typeof transcript>
export type MediaFactIndex = Contract<typeof factSchema>
export const parseShotSegment = (input: unknown) => decode(shot, input)
export const parseAssetVisualCatalog = (input: unknown) => decode(catalog, input)
export const parseMediaAssetRecord = (input: unknown) => decode(assetSchema, input)
export const parseAcousticEvent = (input: unknown) => decode(event, input)
export const parseVerbatimWord = (input: unknown) => decode(verbatim, input)
export const parseDisplayWord = (input: unknown) => decode(display, input)
export const parseDualTranscript = (input: unknown) => decode(transcript, input)
export const parseMediaFactIndex = (input: unknown) => decode(factSchema, input)
