// SPDX-License-Identifier: MPL-2.0
import { META_IMAGE } from '../providers/capabilities/meta'
import { readGenerationParameters, type GenerationParameters, type ParameterKind } from './generationParameters'
import {
  DEFAULT_GOOGLE_IMAGE_MODEL, DEFAULT_OPENAI_IMAGE_MODEL, QWEN_IMAGE, isHunyuan3dModel, isRetiredOpenAIImageModel,
  normalizeImageGenerationExecutionPreference, normalizeAudioExecution, normalizeModel3dExecution, SEED_AUDIO_MODEL, normalizeModalityModelId,
  videoExecutionForChannel, type ModalitySettingsSnapshotDto, type ModalitySettingsUpdatePayload,
} from './modalityRouting'

export const generationKinds = ['image', 'video', 'model3d', 'audio'] as const
export type GenerationKind = typeof generationKinds[number]
export type GenerationChoice = 'auto' | 'off' | { channelId: string; model: string }
export type GenerationDefaults = Partial<Record<GenerationKind, GenerationChoice>> & {
  parameters?: Partial<Record<ParameterKind, GenerationParameters>>
}
type RouteKey = `${GenerationKind}GenerationRoute`
type GenerationSource = Partial<Record<RouteKey | 'imageGenerationExecution', unknown>>
type Global = Pick<ModalitySettingsSnapshotDto, 'imageGeneration' | 'videoGeneration' | 'model3dGeneration' | 'audioGeneration'>

const keyOf = (kind: GenerationKind): RouteKey => `${kind}GenerationRoute`
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && !!value && value === value.trim() && !/[\0\r\n]/u.test(value)

/** Shared by renderer patches, configure_agent and saved settings. Never guess a channel from a model name. */
export function parseGenerationChoice(kind: GenerationKind, value: unknown): GenerationChoice {
  if (value === 'auto' || value === 'off') return value
  if (record(value) && Object.keys(value).every(k => k === 'channelId' || k === 'model')) {
    const { channelId, model } = value
    if (identifier(channelId) && identifier(model) && channelId !== 'auto' && channelId !== 'off' &&
      channelId.length <= 128 && model.length <= 256 &&
      (kind === 'image' ? !isRetiredOpenAIImageModel(model)
        : kind === 'audio' ? normalizeAudioExecution(channelId) && (channelId !== 'volcengine' || model === SEED_AUDIO_MODEL)
          : kind === 'video' || (normalizeModel3dExecution(channelId) &&
          (channelId !== 'tencent_hunyuan' || isHunyuan3dModel(channelId, model))))) return { channelId, model }
  }
  throw new TypeError('generation_route_invalid')
}

export function generationOverride(kind: GenerationKind, value: GenerationChoice | null): Partial<Record<RouteKey, GenerationChoice | null>> {
  return { [keyOf(kind)]: value === null ? null : parseGenerationChoice(kind, value) }
}

export function validateGenerationOverrides(value: Readonly<Record<string, unknown>>): void {
  for (const kind of generationKinds) {
    if (kind === 'image' || kind === 'video') readGenerationParameters(kind, value[kind + 'GenerationParameters'], true)
    const raw = value[keyOf(kind)]
    if (raw != null) parseGenerationChoice(kind, raw)
  }
}

/** The explicit channel always accompanies its model, even for protocols using a family-level execution flag. */
export function generationUpdate(kind: GenerationKind, value: GenerationChoice): ModalitySettingsUpdatePayload {
  const choice = parseGenerationChoice(kind, value)
  if (typeof choice === 'string') return { [kind + 'Generation']: { execution: choice, channelId: null } }
  const { channelId, model } = choice
  if (kind === 'video') return { videoGeneration: { execution: videoExecutionForChannel(channelId), channelId, model } }
  if (kind === 'audio') return { audioGeneration: { execution: normalizeAudioExecution(channelId)!, channelId, model } }
  if (kind === 'model3d') return { model3dGeneration: { execution: normalizeModel3dExecution(channelId)!, channelId, model } }
  return { imageGeneration: { execution: normalizeImageGenerationExecutionPreference(channelId) ?? 'openai', channelId,
    ...(channelId === 'qwen' ? { qwenModel: model } : channelId === 'meta_muse' ? { metaModel: model }
      : channelId === 'google' ? { googleModel: model } : { openaiModel: model }) } }
}

function imageChoice(global: Global | null, raw: unknown): GenerationChoice {
  const image = global?.imageGeneration
  const execution = normalizeImageGenerationExecutionPreference(raw) ?? 'auto'
  if (execution === 'off' || execution === 'auto') return execution
  if (execution === 'meta_muse') return { channelId: execution, model: normalizeModalityModelId(image?.metaModel, META_IMAGE) }
  if (execution === 'qwen') return { channelId: execution, model: normalizeModalityModelId(image?.qwenModel, QWEN_IMAGE) }
  if (execution === 'google') return { channelId: 'google', model: normalizeModalityModelId(image?.googleModel, DEFAULT_GOOGLE_IMAGE_MODEL) }
  // Older fixed relay routes used execution=openai with a distinct channelId.
  const relay = execution === 'openai' && image?.execution === 'openai' && image.channelId
  const same = !image || image.execution === execution || image.channelId === execution
  return { channelId: relay || execution, model: normalizeModalityModelId(
    same || execution === 'openai' && (!image?.channelId || image.channelId === 'google') ? image?.openaiModel : undefined,
    execution === 'openai' ? DEFAULT_OPENAI_IMAGE_MODEL : '') }
}

function globalChoice(kind: GenerationKind, global: Global | null): GenerationChoice {
  if (kind === 'image') return imageChoice(global, global?.imageGeneration.execution)
  const setting = kind === 'audio' ? global?.audioGeneration : kind === 'video' ? global?.videoGeneration : global?.model3dGeneration
  if (!setting) return 'auto'
  if (setting.execution === 'off') return 'off'
  if (kind !== 'video' && setting.execution === 'auto') return 'auto'
  const channelId = setting.channelId || setting.execution
  if (channelId === 'auto') return 'auto'
  // An old fixed service may pick its own model. Do not turn that choice into cross-channel auto.
  return { channelId, model: setting.model ?? '' }
}

function saved(kind: GenerationKind, value: unknown): GenerationChoice | undefined {
  if (value == null) return undefined
  try { return parseGenerationChoice(kind, value) }
  catch { return 'off' } // Preserve unreadable settings on disk and never send to a different target.
}

export function generationScope(
  kind: GenerationKind, settings: Global | null, profile: GenerationSource | null | undefined,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
) {
  const key = keyOf(kind)
  const global = validStoredTarget(kind, globalChoice(kind, settings))
  const legacy = (source: GenerationSource | undefined | null) =>
    kind === 'image' && source?.[key] === undefined && source?.imageGenerationExecution !== undefined
      ? validStoredTarget(kind, imageChoice(settings, source.imageGenerationExecution)) : undefined
  const selected = saved(kind, profile?.[key]) ?? legacy(profile)
  const agent = selected ?? global
  const defaults = metadata?.generationDefaults
  const created = record(defaults) ? saved(kind, defaults[kind]) : undefined
  const override = saved(kind, metadata?.[key])
  const prior = created === undefined ? legacy(metadata) : undefined
  const session = override ?? created ?? prior ?? agent
  const sessionSource = override !== undefined ? 'override' : created !== undefined ? 'created'
    : prior !== undefined ? 'legacy' : 'agent'
  // Keep historical per-scope off/auto semantics only for pre-snapshot legacy image preferences.
  const agentBlocked = global === 'off' && legacy(profile) === undefined
  const sessionBlocked = (agentBlocked || agent === 'off') && (prior === undefined || profile?.[key] !== undefined)
    || (created !== undefined || override !== undefined) && global === 'off'
  return { global, agent, agentInherited: selected === undefined, session, sessionSource, created, agentBlocked, sessionBlocked } as const
}

function validStoredTarget(kind: GenerationKind, choice: GenerationChoice): GenerationChoice {
  if (typeof choice === 'string' || !choice.model) return choice
  return saved(kind, choice) ?? 'off'
}
