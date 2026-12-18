// SPDX-License-Identifier: MPL-2.0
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
  kind: 'image' | 'image-edit' | 'video' | 'model3d'
  enabled: boolean
  size?: string
  resolution?: string
  mode?: 'textured' | 'geometry'
  seed?: number
  /** Pin the configured size, resolution or surface mode. Seed is a default. */
  locked?: boolean
}

export function readLocalGenerationModels(value: unknown, protocol: 'openai' | 'model3d'): Record<string, LocalGenerationModel> {
  const invalid = (): never => { throw new Error('local_model_options_invalid') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return Object.fromEntries(Object.entries(value).map(([id, entry]: [string, unknown]) => {
    if (!id.trim() || id !== id.trim() || /[\0\r\n]/u.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return invalid()
    const { kind, name, enabled, size, resolution, mode, seed, locked, ...other } = entry as Record<string, unknown>
    if (Object.keys(other).length || typeof enabled !== 'boolean'
      || (kind !== 'image' && kind !== 'image-edit' && kind !== 'video' && kind !== 'model3d')
      || (kind === 'model3d') !== (protocol === 'model3d')) return invalid()
    const model: LocalGenerationModel = { kind, enabled }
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
      if (kind === 'model3d' || typeof seed !== 'number' || !Number.isSafeInteger(seed)) return invalid()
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
  generationProtocol?: 'openai' | 'model3d'
  generationModels?: Record<string, LocalGenerationModel>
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

export interface LocalRuntimeSnapshot {
  status: 'online' | 'offline' | 'stopped' | 'disabled' | 'unknown'
  owned: boolean
  models: LocalRuntimeModel[]
  version?: string
  error?: string
  downloads?: LocalDownload[]
  verified?: boolean
  /** Only returned by the desktop program picker. */
  executable?: string
}

export type LocalRuntimeRequest =
  | { action: 'chooseGenerationProgram' }
  | { action: 'detect'; baseUrl: string }
  | ({ provider: string; baseUrl: string } & (
    | { action: 'read' | 'refresh' | 'start' | 'stop' }
    | { action: 'pull'; model: string; showInChat?: boolean }
    | { action: 'cancel' | 'load' | 'release' | 'verify'; model: string }
    | { action: 'saveOptions'; model: string; options: LocalModelOptions }
    | { action: 'saveGenerationModel'; model: string; options: LocalGenerationModel }
  ))

export const LOCAL_RUNTIME_CHANNEL = 'providers:local-runtime'
