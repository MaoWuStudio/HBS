// SPDX-License-Identifier: MPL-2.0
import { audioKinds, MANAGED_AUDIO_MAX_SEED, type AudioKind } from './localModelCatalog'
import { readLocalMediaOperation, type LocalMediaOperation } from './localMedia'
export const DEFAULT_MODEL_IDLE_MINUTES = 5
export type ModelPackageId = string
export type GenerationProtocol = 'openai' | 'model3d' | 'audio' | 'live' | 'comfyui'
export type ModelPackagePhase = 'missing' | 'environment' | 'code' | 'weights' | 'verifying' | 'ready' | 'failed' | 'cancelled'
export interface ModelPackageState {
  phase: ModelPackagePhase
  completed?: number
  total?: number
  error?: string
  imported?: boolean
  dependency?: string
  reusedBytes?: number
  sandbox?: string
}

/** Desktop control plane. Model identifiers are scoped to a saved loopback endpoint. */
export interface LocalModelOptions {
  preload?: boolean
  /** Seconds. Omit to inherit the daemon setting, 0 releases, -1 keeps resident. */
  keepAlive?: number
  numCtx?: number
  temperature?: number
  topP?: number
  topK?: number
  frequencyPenalty?: number
  presencePenalty?: number
  repeatPenalty?: number
  seed?: number
}

/** IDs are exact service identifiers. An image-edit endpoint also accepts text prompts. */
export interface LocalGenerationModel {
  name?: string
  kind: 'image' | 'image-edit' | 'video' | 'model3d' | 'audio' | 'live'
  enabled: boolean
  /** Omit for the service's existing compatible routes. */
  media?: LocalMediaOperation
  /** Input declaration from the service's draft catalog, used until the saved channel has a catalog. */
  inputModalities?: readonly string[]
  audioKinds?: AudioKind[]
  size?: string
  resolution?: string
  mode?: 'textured' | 'geometry'
  seed?: number
  /** Pin the configured size, resolution or surface mode. Seed is a default. */
  locked?: boolean
}

/** Existing compatible channels may already host workflows. A dedicated ComfyUI service must never fall back to HTTP generation. */
export function acceptsGenerationModel(protocol: GenerationProtocol, model: Pick<LocalGenerationModel, 'kind' | 'media'>) {
  const workflow = model.media?.protocol === 'comfyui'
  if (model.kind === 'live' || protocol === 'live') return protocol === 'live' && model.kind === 'live' && !model.media
  if (protocol === 'comfyui') return workflow
  if (protocol === 'openai') return workflow || model.kind === 'image' || model.kind === 'image-edit' || model.kind === 'video'
  return model.kind === protocol
}

export function readLocalGenerationModels(value: unknown, protocol: GenerationProtocol, managed = false): Record<string, LocalGenerationModel> {
  const invalid = (): never => { throw new Error('local_model_options_invalid') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return Object.fromEntries(Object.entries(value).map(([id, entry]: [string, unknown]) => {
    if (!id.trim() || id !== id.trim() || /[\0\r\n]/u.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return invalid()
    const { kind, name, enabled, inputModalities, size, resolution, mode, seed, locked, media, audioKinds: kinds, ...other } = entry as Record<string, unknown>
    if (Object.keys(other).length || typeof enabled !== 'boolean'
      || (kind !== 'image' && kind !== 'image-edit' && kind !== 'video' && kind !== 'audio' && kind !== 'model3d' && kind !== 'live')) return invalid()
    const model: LocalGenerationModel = { kind, enabled }
    if (media !== undefined) model.media = readLocalMediaOperation(media, kind)
    if (!acceptsGenerationModel(protocol, model)) return invalid()
    if (inputModalities !== undefined) {
      if (kind !== 'live' || !Array.isArray(inputModalities)
        || !inputModalities.every((item: unknown): item is string => typeof item === 'string' && !!item.trim() && !/[\0\r\n]/u.test(item))) return invalid()
      model.inputModalities = [...new Set(inputModalities)]
    }
    if (kinds !== undefined) {
      if (kind !== 'audio' || !Array.isArray(kinds) || !kinds.length || kinds.some(k => !audioKinds.includes(k))) return invalid()
      model.audioKinds = [...new Set<AudioKind>(kinds)]
    }
    if (name !== undefined) {
      if (typeof name !== 'string' || /[\0\r\n]/u.test(name)) return invalid()
      if (name.trim()) model.name = name.trim()
    }
    if (size !== undefined) {
      if ((kind !== 'image' && kind !== 'image-edit') || typeof size !== 'string' || !/^[1-9]\d*x[1-9]\d*$/u.test(size)) return invalid()
      model.size = size
    }
    if (resolution !== undefined) {
      if (kind !== 'video' || typeof resolution !== 'string' || !resolution.trim() || /[\0\r\n]/u.test(resolution)) return invalid()
      model.resolution = resolution.trim()
    }
    if (mode !== undefined) {
      if (kind !== 'model3d' || (mode !== 'geometry' && mode !== 'textured')) return invalid()
      model.mode = mode
    }
    if (seed !== undefined) {
      if (kind === 'model3d' || typeof seed !== 'number' || !Number.isSafeInteger(seed)
        || kind === 'audio' && (seed < 0 || managed && seed > MANAGED_AUDIO_MAX_SEED)) return invalid()
      model.seed = seed
    }
    if (locked !== undefined) {
      if (typeof locked !== 'boolean') return invalid()
      model.locked = locked
    }
    return [id, model]
  }))
}

export interface LocalRuntimeSettings {
  engine: 'ollama' | 'compatible' | 'generation'
  generationProtocol?: GenerationProtocol
  generationModels?: Record<string, LocalGenerationModel>
  managedPackage?: ModelPackageId
  /** Optional compatible weight set, bound to this package's engine. */
  packageSource?: string
  idleMinutes?: number
  startup: 'connect' | 'manual' | 'on-demand' | 'app'
  executable?: string
  modelDirectory?: string
  models?: Record<string, LocalModelOptions>
}

export interface LocalRuntimeModel {
  name: string
  size?: number
  quantization?: string
  digest?: string
  loaded?: boolean
  sizeVram?: number
  expiresAt?: string
  contextLength?: number
  cloud?: boolean
}

export interface LocalDownload {
  model: string
  status: 'downloading' | 'completed' | 'cancelled' | 'failed'
  completed?: number
  total?: number
  error?: string
}

export interface LibraryItem {
  id: string
  model: string
  installed: boolean
  imported: boolean
  weightBytes: number
  usedBy: string[]
  sharedWith?: string[]
  base?: string
  estimateMiB: number
}
export interface ModelLibrary {
  root: string
  items: LibraryItem[]
  weights: number
  dependencies: number
  cache: number
  remainingSource?: string
}
export interface ModelSchedule {
  budgetMiB: number
  device?: { total: number; free: number }
  active: number
  queued: number
  reservedMiB: number
  loaded: string[]
  waiting: string[]
  releases: number
  busy: boolean
}
export type LibraryAction =
  | { op: 'inspect' | 'schedule' | 'migrate' | 'cleanCache' | 'releaseIdle' }
  | { op: 'setBudget'; budgetMiB: number }
  | { op: 'uninstall'; id: string }

export interface LocalHardware {
  platform: string
  arch: string
  cpu: string
  ram: number
  freeDisk: number
  gpu?: { total: number; free: number; name: string; compute?: number }
  budgetMiB: number
}
export interface ModelCandidate {
  descriptor?: import('./localModelCatalog').PackageDescriptor
  repository: string
  name: string
  kind?: string
  license?: string
  downloads?: number
  packageId?: string
  estimateMiB?: number
  engine?: string
  promptLanguage?: string
  basePackage?: string
  baseWeightBytes?: number
  weightBytes?: number
  fit?: 'ready' | 'unknown' | 'limited' | 'unsupported'
  reason?: string
  revision?: string
}
export interface ModelDiscovery {
  hardware: LocalHardware
  items: ModelCandidate[]
  error?: string
}
export type DiscoveryRequest = { action: 'discover'; query?: string; repository?: string; hub?: 'huggingface.co' | 'modelscope.cn'; kind?: string }

export interface LocalRuntimeSnapshot {
  liveCapabilities?: import('./localLiveVoice').LocalLiveCapabilities
  recovery?: 'sequential_offload'
  discovery?: ModelDiscovery
  library?: ModelLibrary
  schedule?: ModelSchedule
  maintenance?: boolean
  queuedRequests?: number
  status: 'online' | 'offline' | 'stopped' | 'disabled' | 'unknown'
  owned: boolean
  models: LocalRuntimeModel[]
  version?: string
  error?: string
  downloads?: LocalDownload[]
  modelPackage?: ModelPackageState
  activeRequests?: number
  releaseAt?: number
  verified?: boolean
  /** Only returned by the desktop program picker. */
  executable?: string
}

export type LocalRuntimeRequest =
  | DiscoveryRequest
  | ({ action: 'library' } & LibraryAction)
  | { action: 'chooseGenerationProgram' }
  | { action: 'detect'; baseUrl: string }
  | ({ provider: string; baseUrl: string } & (
    | { action: 'installPackage' | 'importPackage' | 'cancelPackage' }
    | { action: 'read' | 'refresh' | 'start' | 'stop' }
    | { action: 'probeLive'; model: string }
    | { action: 'pull'; model: string; showInChat?: boolean }
    | { action: 'cancel' | 'load' | 'release' | 'verify'; model: string }
    | { action: 'saveOptions'; model: string; options: LocalModelOptions }
    | { action: 'saveGenerationModel'; model: string; options: LocalGenerationModel }
  ))

export const LOCAL_RUNTIME_CHANNEL = 'providers:local-runtime'
