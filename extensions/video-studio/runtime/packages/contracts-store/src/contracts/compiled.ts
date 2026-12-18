// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { aspectSchema, effectFields, overlaySchema, seamSchema } from './intent.ts'
import { decode, id, natural, positiveInt, rateSchema, rectSchema } from './schema.ts'
import type { Contract } from './schema.ts'

const outputRange = { outputStartUs: natural, outputEndUs: natural }
const orderedOutput = (v: { outputStartUs: number; outputEndUs: number }) => v.outputStartUs <= v.outputEndUs
const segmentFields = {
  segmentId: id, clipId: id, assetId: id, sourceStartUs: natural, sourceEndUs: natural, ...outputRange,
}
const orderedSegment = (v: z.infer<z.ZodObject<typeof segmentFields>>) =>
  v.sourceStartUs <= v.sourceEndUs && orderedOutput(v)
const video = z.strictObject({
  ...segmentFields, sameRunWithPrev: z.boolean(), trackIndex: natural, cropNorm: rectSchema.optional(),
  transform: z.strictObject({
    scaleX: z.number(), scaleY: z.number(), x: z.number(), y: z.number(), rotationDeg: z.number(),
  }).optional(),
  effects: z.strictObject(effectFields).partial(), speed: z.number().positive().optional(),
}).refine(orderedSegment, '视频片段区间无效')
const audio = z.strictObject({
  ...segmentFields, startSample: natural, endSample: natural, fadeInUs: natural, fadeOutUs: natural,
  skipFadeIn: z.boolean(), skipFadeOut: z.boolean(), volumeDb: z.number(),
  muted: z.boolean().optional(), speed: z.number().positive().optional(), voiceDenoise: z.boolean().optional(),
  duckingKeyframes: z.strictObject({ outputTimeUs: natural, gainDb: z.number() }).array().optional(),
}).refine(v => orderedSegment(v) && v.startSample <= v.endSample, '音频片段区间无效')
const subtitle = z.strictObject({
  cueId: id, clipId: id, wordIds: id.array(), ...outputRange, text: z.string(),
  words: z.strictObject({ wordId: id, text: z.string(), ...outputRange }).refine(orderedOutput).array(),
  styleId: id, speakerId: id.optional(),
}).refine(orderedOutput, '字幕区间无效')
const timeline = z.strictObject({
  projectId: id, intentRevision: natural, totalDurationUs: natural, fpsRate: rateSchema,
  sampleRate: positiveInt, width: positiveInt, height: positiveInt, aspect: aspectSchema,
  videoSegments: video.array(), audioSegments: audio.array(), subtitles: subtitle.array(),
  overlays: overlaySchema.safeExtend(outputRange).refine(orderedOutput).array(),
  seams: seamSchema.extend({ outputTimeUs: natural }).array(),
  warnings: z.strictObject({
    code: id, message: z.string().optional(), seamId: id.optional(), outputTimeUs: natural.optional(),
    actualMarginUs: natural.optional(), overlayId: id.optional(),
  }).array(),
})
export type CompiledVideoSegment = Contract<typeof video>
export type CompiledAudioSegment = Contract<typeof audio>
export type SubtitleCue = Contract<typeof subtitle>
export type CompiledTimeline = Contract<typeof timeline>
export const parseCompiledVideoSegment = (input: unknown) => decode(video, input)
export const parseCompiledAudioSegment = (input: unknown) => decode(audio, input)
export const parseSubtitleCue = (input: unknown) => decode(subtitle, input)
export const parseCompiledTimeline = (input: unknown) => decode(timeline, input)
