// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { decode, fraction, id, natural } from './schema.ts'
import { spineSchema } from './spine.ts'
import type { Contract } from './schema.ts'

export const aspectSchema = z.enum(['16:9', '9:16', '9:16_dual', '4:3', '1:1'])
const seamKind = z.enum(['hard', 'j_cut', 'l_cut', 'dissolve', 'ai_bridge'])
export const seamSchema = z.strictObject({
  seamId: id, leftClipId: id, rightClipId: id, kind: seamKind, offsetUs: z.int(),
  preGuardUs: natural, postGuardUs: natural, bridgeAssetId: id.optional(), sfxAssetId: id.optional(),
})
export const effectFields = {
  lutId: id.nullable(), lutIntensity: fraction, exposure: z.number(), contrast: z.number(),
  temperature: z.number(), cameraPreset: id, zoomScale: z.number().positive(),
  chromaKey: z.strictObject({ color: id, similarity: fraction, blend: fraction }).optional(),
  dualScreenSplitRatio: fraction.optional(),
}
const clip = z.strictObject({
  clipId: id, assetId: id, sourceStartUs: natural, sourceEndUs: natural,
  speed: z.number().positive(), volumeDb: z.number(), muted: z.boolean(), voiceDenoise: z.boolean(),
  ...effectFields, status: z.enum(['ready', 'generating', 'placeholder']), generationJobId: id.optional(),
  fadeInUs: natural.optional(), fadeOutUs: natural.optional(),
}).refine(v => v.sourceStartUs <= v.sourceEndUs, '片段源区间无效')
export const overlaySchema = z.strictObject({
  overlayId: id, kind: z.enum(['broll', 'motion_card', 'quote_highlight', 'image']),
  anchorStartWordId: id, anchorEndWordId: id, fallbackStartUs: natural, fallbackEndUs: natural,
  assetId: id.optional(), motionCardId: id.optional(), fitMode: z.enum(['trim', 'slow_0_8x', 'split_pair']),
  fadeInUs: natural, fadeOutUs: natural,
}).refine(v => v.fallbackStartUs <= v.fallbackEndUs, '覆叠区间无效')
const bgmTrack = z.strictObject({
  assetId: id, startUs: natural, endUs: natural, volumeDb: z.number(),
}).refine(v => v.startUs <= v.endUs, '背景音轨区间无效')
export const intentSchema = z.strictObject({
  projectId: id, revision: natural, aspect: aspectSchema, recipeId: id, boundSubjectIds: id.array(),
  spineSource: spineSchema, removedWordIds: id.array(), clips: clip.array(), seams: seamSchema.array(),
  overlays: overlaySchema.array(), bgmTracks: bgmTrack.array(), captionStyle: id,
  loudnessTargetLufs: z.literal(-16), bgmDuckingDb: z.literal(-12),
  chapters: z.strictObject({ chapterId: id, title: z.string(), startUs: natural }).array(),
})

export type AspectPreset = Contract<typeof aspectSchema>
export type SeamTransitionKind = Contract<typeof seamKind>
export type SeamSpec = Contract<typeof seamSchema>
export type TimelineSegmentSource = Contract<typeof clip>
export type WordAnchoredBrollOverlay = Contract<typeof overlaySchema>
export type EditIntent = Contract<typeof intentSchema>
export const parseAspectPreset = (input: unknown) => decode(aspectSchema, input)
export const parseSeamTransitionKind = (input: unknown) => decode(seamKind, input)
export const parseSeamSpec = (input: unknown) => decode(seamSchema, input)
export const parseTimelineSegmentSource = (input: unknown) => decode(clip, input)
export const parseWordAnchoredBrollOverlay = (input: unknown) => decode(overlaySchema, input)
export const parseEditIntent = (input: unknown) => decode(intentSchema, input)
