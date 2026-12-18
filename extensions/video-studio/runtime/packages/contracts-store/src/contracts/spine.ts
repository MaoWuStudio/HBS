// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { decode, id, natural, wordTiming } from './schema.ts'
import type { Contract } from './schema.ts'

const sentence = z.strictObject({
  sentenceId: id, text: z.string(), voiceProfileId: id, styleHint: z.string().optional(),
  mediaAssetId: id, durationUs: natural, breathPauseUs: natural, wordTimings: wordTiming.array().optional(),
})
export const spineSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('video_audio'), assetId: id, hasCameraTrack: z.boolean() }),
  z.strictObject({ kind: z.literal('voiceover_recording'), assetId: id, denoisePreset: z.enum(['studio', 'podcast']).optional() }),
  z.strictObject({ kind: z.literal('chunked_tts'), voiceProfileId: id.optional(), sentences: sentence.array() }),
])
export type NarrativeSpineSource = Contract<typeof spineSchema>
export const parseNarrativeSpineSource = (input: unknown) => decode(spineSchema, input)
