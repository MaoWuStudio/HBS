// SPDX-License-Identifier: MPL-2.0
import {
  nativeImageOperations, GEMINI_IMAGE_ASPECT_RATIO_VALUES, GEMINI_IMAGE_SIZE_VALUES, IMAGE_OUTPUT_FORMAT_VALUES, OPENAI_IMAGE_QUALITY_VALUES,
  googleVideoProtocol, supportedGeminiImageSizes, supportsGeminiExtremeAspectRatios, supportsGeminiImageBackground,
  type ModalitySettingsSnapshotDto,
} from './modalityRouting'

export type ParameterKind = 'image' | 'video'
type Target = { readonly channelId: string; readonly model: string }
type Scalar = string | number | boolean
type Values = Record<string, Scalar | null>
/** Absence inherits. null deliberately leaves the decision to the model (including local registration defaults). */
export type GenerationParameters = readonly (Target & { readonly values: Readonly<Values> })[]
type Level = 'global' | 'agent' | 'created' | 'session'
export type GenerationParameterSource = Level | 'call' | 'local' | 'auto' | 'protocol'
type Settings = Pick<ModalitySettingsSnapshotDto, 'imageGeneration' | 'videoGeneration'> | null | undefined
type Profile = { imageGenerationParameters?: unknown; videoGenerationParameters?: unknown } | null | undefined

function record(value: unknown): value is Readonly<Record<string, unknown>> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function id(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value && !/[\0\r\n]/u.test(value)
}
const matches = (a: Target, b: Target) => a.channelId === b.channelId && a.model === b.model

/** Only offer defaults that this adapter can actually encode. One-shot fields stay on the tool. */
export function generationParameterFields(kind: ParameterKind, { channelId, model }: Target): string[] {
  if (channelId === 'meta_muse') return kind === 'image' ? ['size', 'outputFormat'] : ['aspectRatio', 'durationSec', 'resolution']
  const local = channelId.startsWith('local-')
  if (kind === 'image') {
    if (channelId === 'qwen') return ['size', 'outputFormat', 'background']
    if (channelId === 'google') return ['aspectRatio', 'imageSize', 'outputFormat', ...(supportsGeminiImageBackground(model) ? ['background'] : [])]
    if (channelId.startsWith('plugin:')) return ['size', 'quality', 'outputFormat']
    return ['size', 'quality', 'outputFormat', 'background', ...(local ? ['seed'] : [])]
  }
  const omni = googleVideoProtocol(channelId, model) === 'omni'
  return ['aspectRatio', 'durationSec', 'resolution', ...(!omni ? ['generateAudio'] : []), ...(local ? ['seed'] : [])]
}

export function isGenerationParameter(key: string, value: unknown): boolean {
  switch (key) {
    case 'durationSec': return typeof value === 'number' && Number.isFinite(value) && (value > 0 || value === -1)
    case 'seed': return Number.isSafeInteger(value)
    case 'generateAudio': return typeof value === 'boolean'
    case 'quality': return OPENAI_IMAGE_QUALITY_VALUES.some(v => v === value)
    case 'background': return value === 'auto' || value === 'opaque' || value === 'transparent'
    case 'imageSize': return GEMINI_IMAGE_SIZE_VALUES.some(v => v === value)
    case 'outputFormat': return IMAGE_OUTPUT_FORMAT_VALUES.some(v => v === value)
    case 'size': return value === 'auto' || typeof value === 'string' && /^[1-9]\d*x[1-9]\d*$/u.test(value)
    case 'aspectRatio': return value === 'adaptive' || typeof value === 'string' && /^[1-9]\d*:[1-9]\d*$/u.test(value)
    case 'resolution': return id(value) && /^[a-z0-9_.×-]+$/iu.test(value)
    default: return false
  }
}

export function generationParameterIssue(kind: ParameterKind, target: Target, values: Readonly<Record<string, unknown>>) {
  const fields = generationParameterFields(kind, target)
  const { channelId, model } = target
  const ark = channelId === 'volcengine'
  const seedance = ark && /^(?:doubao-)?seedance-2[-.](0|5)(?:-(flash|mini|fast))?(?:-|$)/iu.exec(model)
  const omni = googleVideoProtocol(channelId, model) === 'omni'
  for (const [key, value] of Object.entries(values)) {
    if (!fields.includes(key)) return key
    if (value === null) continue
    if (!isGenerationParameter(key, value)) return key
    // GIF and SVG are project-specific requests and must participate in routing before defaults apply.
    if (key === 'outputFormat' && (value === 'gif' || value === 'svg')) return key
    if (key === 'imageSize' && !supportedGeminiImageSizes(model).some(x => x === value)) return key
    if (key === 'aspectRatio' && typeof value === 'string') {
      if (kind === 'image' && (!GEMINI_IMAGE_ASPECT_RATIO_VALUES.some(v => v === value)
        || ['1:4','4:1','1:8','8:1'].includes(value) && !supportsGeminiExtremeAspectRatios(model))) return key
      if (channelId === 'meta_muse' && !['16:9','9:16','4:3','3:4','1:1','21:9'].includes(value)) return key
      if (omni && !['16:9','9:16'].includes(value)) return key
      if (ark && !['16:9','4:3','1:1','3:4','9:16','21:9','adaptive'].includes(value)) return key
    }
    if (key === 'durationSec' && typeof value === 'number') {
      if (channelId === 'meta_muse' && (!Number.isInteger(value) || value < 4 || value > 30)) return key
      if (!ark && value === -1) return key
      if (omni && (!Number.isInteger(value) || value < 3 || value > 15)) return key
      if (ark && (!Number.isSafeInteger(value) || seedance && value !== -1 && (value < 4 || value > (seedance[1] === '5' ? 30 : 15)))) return key
    }
    if (key === 'resolution' && typeof value === 'string') {
      if (channelId === 'meta_muse' && value.toLowerCase() !== '720p') return key
      if (omni && !['360p','720p','1080p','4k'].includes(value.toLowerCase())) return key
      if (ark && !(seedance && seedance[2] ? ['480p','720p'] : ['480p','720p','1080p','4k']).includes(value.toLowerCase())) return key
    }
  }
}

/** Strict on writes. A malformed saved entry must not disable the other models or be forwarded to a provider. */
export function readGenerationParameters(kind: ParameterKind, raw: unknown, strict = false): GenerationParameters {
  const output: GenerationParameters[number][] = []
  const invalid = () => { if (strict) throw new TypeError('generation_parameters_invalid') }
  if (!Array.isArray(raw)) {
    if (raw !== undefined) invalid()
    return output
  }
  for (const row of raw as unknown[]) {
    if (!record(row) || !id(row.channelId) || !id(row.model) || !record(row.values)
      || Object.keys(row).some(k => k !== 'channelId' && k !== 'model' && k !== 'values')) {
      invalid()
      continue
    }
    const target = { channelId: row.channelId, model: row.model }
    if (generationParameterIssue(kind, target, row.values) || output.some(x => matches(x, target))) {
      invalid()
      continue
    }
    output.push({ ...target, values: { ...row.values } as Values })
  }
  return output
}

export function updateGenerationParameters(stored: GenerationParameters, target: Target, values: Readonly<Values>): GenerationParameters {
  const next = stored.filter(x => !matches(x, target))
  if (Object.keys(values).length) next.push({ channelId: target.channelId, model: target.model, values: { ...values } })
  return next
}

function layers(kind: ParameterKind, settings: Settings, profile: Profile) {
  return {
    global: readGenerationParameters(kind, settings?.[kind === 'image' ? 'imageGeneration' : 'videoGeneration']?.parameters),
    agent: readGenerationParameters(kind, profile?.[kind === 'image' ? 'imageGenerationParameters' : 'videoGenerationParameters']),
  }
}

export function captureGenerationParameters(kind: ParameterKind, settings: Settings, profile: Profile, choice: Target | 'auto' | 'off'): GenerationParameters {
  if (choice === 'off') return []
  const { global, agent } = layers(kind, settings, profile)
  const targets = choice === 'auto' ? [...global, ...agent.filter(x => !global.some(y => matches(x, y)))] : [choice]
  return targets.map(({ channelId, model }) => {
    const target = { channelId, model }
    return { ...target, values: { ...global.find(x => matches(x, target))?.values, ...agent.find(x => matches(x, target))?.values } }
  })
}

export function createdGenerationParameters(kind: ParameterKind, metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const defaults = metadata?.generationDefaults
  const raw = record(defaults) && record(defaults.parameters) ? defaults.parameters[kind] : undefined
  return Array.isArray(raw) ? readGenerationParameters(kind, raw) : undefined
}

export function generationParameterState(kind: ParameterKind, target: Target, settings: Settings, profile: Profile,
  metadata: Readonly<Record<string, unknown>> | null | undefined, level: Level) {
  const { global, agent } = layers(kind, settings, profile)
  const defaults = metadata?.generationDefaults
  const snapshot = createdGenerationParameters(kind, metadata)
  const created = snapshot ?? []
  const session = readGenerationParameters(kind, metadata?.[kind + 'GenerationParameters'])
  const values: Values = {}
  const sources: Record<string, GenerationParameterSource> = {}
  const tables = { global, agent, created, session }
  const layer = (source: Level) => {
    const data = tables[source].find(row => matches(row, target))?.values
    for (const [key, value] of Object.entries(data ?? {})) {
      values[key] = value
      sources[key] = source
    }
    return { ...data }
  }
  // A different, explicitly selected target can have its own preferences. Never copy fields from the old model.
  const pinned = Array.isArray(snapshot) && record(defaults) && (defaults[kind] === 'auto' || created.some(x => matches(x, target)))
  if ((level === 'session' || level === 'created') && pinned) {
    if (level === 'session') layer('created')
  } else {
    if (level !== 'global') layer('global')
    if (level === 'session' || level === 'created') layer('agent')
  }
  const own = layer(level)
  return { values, sources, own, stored: tables[level] }
}

export interface GeneratedImageFile {
  name: string
  width?: number
  height?: number
  sizeMismatch?: boolean
  expectedWidth?: number
  expectedHeight?: number
}

export function isImageOutputName(name: unknown): name is string {
  return typeof name === 'string' && /^(?:layers\.svg|preview\.png|(?:upscale|layer)-\d+\.png|image-\d+\.(?:png|jpeg|webp|gif|svg))$/u.test(name)
}

function imageFile(value: unknown): GeneratedImageFile[] {
  if (!record(value) || !isImageOutputName(value.name)) return []
  const file: GeneratedImageFile = { name: value.name }
  for (const key of ['width', 'height', 'expectedWidth', 'expectedHeight'] as const) {
    const n = value[key]
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) file[key] = n
  }
  if (value.sizeMismatch === true) file.sizeMismatch = true
  return [file]
}

export interface GenerationRecord {
  readonly kind: ParameterKind | 'model3d' | 'audio'
  readonly channelId: string
  readonly model?: string | undefined
  readonly modelSource: GenerationParameterSource
  readonly parameters: Readonly<Record<string, Scalar>>
  readonly sources: Readonly<Record<string, GenerationParameterSource>>
  readonly inputs?: readonly string[] | undefined
  readonly result?: {
    sampleRate?: number; channels?: number; billableMs?: number
    inputImageCount?: number; outputImageCount?: number
    mimeType?: string | undefined; width?: number | undefined; height?: number | undefined; durationSec?: number | undefined
    stepId?: string; recovered?: boolean; partial?: boolean; upstreamError?: boolean
    expected?: number; files?: GeneratedImageFile[]; missing?: string[]
  } | undefined
}

function isSource(value: unknown): value is GenerationParameterSource {
  return value === 'global' || value === 'agent' || value === 'created' || value === 'session'
    || value === 'call' || value === 'local' || value === 'auto' || value === 'protocol'
}
function traceValue(key: string, value: unknown): value is Scalar {
  if (key === 'kind') return value === 'sfx' || value === 'ambience' || value === 'instrumental'
  if (key === 'steps' || key === 'n' || key === 'numFrames') return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  if (key === 'guidanceScale') return typeof value === 'number' && Number.isFinite(value)
  if (key === 'operation') return nativeImageOperations.some(op => value === op)
  if (key === 'layerCount') return typeof value === 'number' && Number.isInteger(value) && value >= 3 && value <= 6
  if (key === 'deliveredFiles') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
  if (key === 'frameCount' || key === 'frameDurationMs' || key === 'fps' || key === 'faceCount') return typeof value === 'number' && Number.isFinite(value)
  if (key === 'pbr' || key === 'consistentEdit') return typeof value === 'boolean'
  if (key === 'mode') return value === 'geometry' || value === 'textured'
  if (key === 'textureResolution') return value === '2k' || value === '4k' || value === '8k'
  if (key === 'thinkingLevel') return typeof value === 'string' && ['minimal','low','medium','high'].includes(value)
  return isGenerationParameter(key, value)
}

/** Host receipt projection only. Never copy prompts, path arguments, credentials, URLs, file bytes or raw responses. */
export function readGenerationRecord(raw: unknown): GenerationRecord | undefined {
  if (!record(raw) || !id(raw.channelId) || !isSource(raw.modelSource)
    || !record(raw.parameters) || !record(raw.sources) || !['image','video','model3d','audio'].some(k => k === raw.kind)) return
  const parameters: Record<string, Scalar> = {}
  const sources: Record<string, GenerationParameterSource> = {}
  for (const [key, value] of Object.entries(raw.parameters)) {
    const source = raw.sources[key]
    if (!traceValue(key, value) || !isSource(source)) continue
    parameters[key] = value
    sources[key] = source
  }
  const result: NonNullable<GenerationRecord['result']> = {}
  if (record(raw.result)) {
    const { mimeType } = raw.result
    if (raw.kind === 'image') {
      for (const key of ['inputImageCount', 'outputImageCount'] as const) {
        const count = raw.result[key]
        if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) result[key] = count
      }
      const { stepId, recovered, partial, upstreamError, files, missing, expected } = raw.result
      if (typeof stepId === 'string' && /^[a-f0-9]{64}$/u.test(stepId)) result.stepId = stepId
      if (recovered === true && result.stepId) result.recovered = true
      if (partial === true) result.partial = true
      if (upstreamError === true) result.upstreamError = true
      if (typeof expected === 'number' && Number.isSafeInteger(expected) && expected > 0) result.expected = expected
      if (Array.isArray(files)) result.files = files.flatMap(imageFile)
      if (Array.isArray(missing)) result.missing = missing.filter(isImageOutputName)
    }
    if (mimeType === 'application/zip') result.mimeType = mimeType
    else if (id(mimeType) && /^(?:(?:image|video|audio)\/[\w.+-]+|model\/gltf-binary)$/u.test(mimeType)) result.mimeType = mimeType
    for (const k of ['durationSec','width','height','sampleRate','channels','billableMs'] as const) {
      const v = raw.result[k]
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) result[k] = v
    }
  }
  const inputs = Array.isArray(raw.inputs) ? raw.inputs.filter((v: unknown): v is string => typeof v === 'string'
    && /^(?:firstFrame|lastFrame|sourceImage|mask|markup|reference\d*|referenceVideo\d+|referenceAudio\d+|previousVideo|front|back|left|right|top|bottom|left_front|right_front)$/u.test(v)) : []
  const safe = (s: unknown) => id(s) && !/[:/]{2}|[?&#\\]/u.test(s) && !/^(?:sk-|bearer\s)/iu.test(s)
  if (!safe(raw.channelId)) return
  return { kind: raw.kind as GenerationRecord['kind'], channelId: raw.channelId, modelSource: raw.modelSource, parameters, sources,
    ...(id(raw.model) && safe(raw.model) && { model: raw.model }), ...(inputs.length && { inputs }),
    ...(Object.keys(result).length && { result }) }
}
