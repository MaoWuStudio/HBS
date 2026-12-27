// SPDX-License-Identifier: MPL-2.0
import { capabilityPlan, type AuxiliarySettings, type AuxiliaryTarget } from '@shared/providers/auxiliaryRouting'

export const modelOperations = {
  chat: 'text.generate', image: 'image.generate', 'image-edit': 'image.edit', video: 'video.generate',
  audio: 'audio.generate', model3d: 'model3d.generate', stt: 'speech.transcribe', tts: 'speech.synthesize', live: 'speech.live',
} as const
export type ModelPurpose = keyof typeof modelOperations
export const mediaTools = {
  image: 'generate_image', 'image-edit': 'generate_image', video: 'generate_video', audio: 'generate_audio', model3d: 'generate_3d', stt: 'transcribe_media',
} as const
export type MediaPurpose = keyof typeof mediaTools
export function media(purpose: ModelPurpose): purpose is MediaPurpose { return Object.hasOwn(mediaTools, purpose) }

export function mediaPurpose(name: string, args: Readonly<Record<string, unknown>>) {
  const editing = !!(Array.isArray(args.sourceImages) && args.sourceImages.length || args.mask || args.markup)
  return (Object.keys(mediaTools) as MediaPurpose[]).find(p => mediaTools[p] === name
    && (p !== 'image' && p !== 'image-edit' || (p === 'image-edit') === editing))
}

export function modelAccessPlan(settings: AuxiliarySettings, metadata: Readonly<Record<string, unknown>>,
  purpose: ModelPurpose, original?: AuxiliaryTarget) {
  const installationId = typeof metadata.extensionInstallationId === 'string' ? metadata.extensionInstallationId : '@chat'
  return capabilityPlan(settings, { capability: modelOperations[purpose], installationId,
    ...(media(purpose) && { taskId: mediaTools[purpose] }) }, original)
}
