// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { localRealtimeUrl } from '@shared/contracts/localLiveVoice'
import { isEnginePackage, modelRepository, packageById } from '@shared/contracts/localModelCatalog'
import { DEFAULT_MODEL_IDLE_MINUTES, readLocalGenerationModels, type LocalModelOptions, type LocalRuntimeRequest, type LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import type { ProviderConfigUpdate } from '@shared/contracts/providerConfig'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function localEndpoint(value: unknown): string {
  if (typeof value !== 'string' || !isLoopbackProviderEndpoint(value)) throw new Error('local_endpoint_invalid')
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('local_endpoint_invalid')
  }
  return url.origin + url.pathname.replace(/\/+$/u, '')
}

/** Catalog discovery, generation and recovery must all use the registered loopback path. */
export function matchesGenerationService(channel: ApiProviderConfig, endpoint: unknown) {
  if (channel.localRuntime?.engine !== 'generation') return true
  try { return localEndpoint(endpoint) === localEndpoint(channel.baseUrl) }
  catch { return false }
}

/** Never infer a native API from the port or strip arbitrary reverse proxy paths. */
export function ollamaRoot(value: unknown): string {
  const endpoint = localEndpoint(value)
  const url = new URL(endpoint)
  if (url.pathname !== '/' && url.pathname !== '/v1') throw new Error('ollama_endpoint_invalid')
  return url.origin
}

export function localOptionsFor(settings: LocalRuntimeSettings, id: string) {
  const models = settings.models ?? {}
  const alias = id.endsWith(':latest') ? id.slice(0, -7) : id + ':latest'
  return Object.hasOwn(models, id) ? models[id] : Object.hasOwn(models, alias) ? models[alias] : undefined
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.includes('\0')) {
    throw new Error('local_runtime_invalid_id')
  }
  return value
}

export function generationProgram(value: unknown) {
  const program = identifier(value)
  if (!path.isAbsolute(program) || process.platform === 'win32' && !/^[a-z]:[\\/].+\.exe$/iu.test(program)) {
    throw new Error('local_generation_program_invalid')
  }
  return program
}

const numericKeys = ['keepAlive', 'numCtx', 'temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'repeatPenalty', 'seed'] as const

function modelOptions(value: unknown): LocalModelOptions {
  if (!record(value)) throw new Error('local_model_options_invalid')
  const result: LocalModelOptions = {}
  for (const key of numericKeys) {
    const n = value[key]
    if (n === undefined) continue
    if (typeof n !== 'number' || !Number.isFinite(n)
      || (key === 'keepAlive' && (!Number.isSafeInteger(n) || n < -1))
      || (key === 'numCtx' || key === 'topK') && (!Number.isSafeInteger(n) || n < 1)
      || (key === 'temperature' || key === 'repeatPenalty') && n < 0
      || key === 'seed' && !Number.isSafeInteger(n)
      || key === 'topP' && (n < 0 || n > 1)) throw new Error('local_model_options_invalid')
    result[key] = n
  }
  if (value.preload !== undefined && typeof value.preload !== 'boolean') throw new Error('local_model_options_invalid')
  if (value.preload === true) {
    if (result.keepAlive === 0) throw new Error('local_preload_requires_residency')
    result.preload = true
  }
  return result
}

function runtimeSettings(value: unknown, baseUrl: unknown): LocalRuntimeSettings {
  if (!record(value)) throw new Error('local_settings_invalid')
  const { engine, startup } = value
  if (engine !== 'ollama' && engine !== 'compatible' && engine !== 'generation'
    || startup !== 'connect' && startup !== 'manual' && startup !== 'on-demand' && startup !== 'app'
    || engine === 'compatible' && startup !== 'connect') throw new Error('local_settings_invalid')
  const endpoint = localEndpoint(baseUrl)
  if (engine === 'ollama') {
    if (endpoint !== ollamaRoot(endpoint) + '/v1') throw new Error('ollama_endpoint_invalid')
    if (startup !== 'connect' && !endpoint.startsWith('http://')) throw new Error('ollama_start_endpoint_invalid')
  }
  const result: LocalRuntimeSettings = { engine, startup }
  if (engine === 'generation') {
    if (value.packageSource !== undefined && value.managedPackage === undefined) throw new Error('local_settings_invalid')
    const protocol = value.generationProtocol === 'moss' ? 'audio' : value.generationProtocol
    if (protocol === 'live' && !localRealtimeUrl(baseUrl)) throw new Error('local_endpoint_invalid')
    if (protocol !== 'openai' && protocol !== 'audio' && protocol !== 'model3d' && protocol !== 'live' && protocol !== 'comfyui') throw new Error('local_settings_invalid')
    result.generationProtocol = protocol
    if (value.generationModels !== undefined) result.generationModels = readLocalGenerationModels(value.generationModels, protocol, value.managedPackage !== undefined)
    if (value.managedPackage !== undefined) {
      const idle = value.idleMinutes ?? DEFAULT_MODEL_IDLE_MINUTES
      const known = packageById(value.managedPackage)
      // A disabled or removed engine must not cause loss of its saved channel on an unrelated edit.
      const saved = Object.entries(result.generationModels ?? {})
      const descriptor = known ?? (isEnginePackage(value.managedPackage) && saved.length === 1
        ? { id: value.managedPackage, model: saved[0][0], kind: saved[0][1].kind, protocol } : undefined)
      if (protocol === 'live' || protocol === 'comfyui') throw new Error('local_settings_invalid')
      if (isEnginePackage(value.managedPackage) && value.packageSource !== undefined) throw new Error('local_settings_invalid')
      if (!descriptor || protocol !== descriptor.protocol || startup !== 'on-demand' || value.executable !== undefined
        || typeof idle !== 'number' || !Number.isInteger(idle) || idle < 0 || idle > 1440) throw new Error('local_settings_invalid')
      result.managedPackage = descriptor.id
      result.idleMinutes = idle
      if (value.packageSource !== undefined) {
        if (typeof value.packageSource !== 'string' || value.packageSource !== 'local' && value.packageSource !== 'file' && !modelRepository(value.packageSource)) {
          throw new Error('local_settings_invalid')
        }
        result.packageSource = value.packageSource
      }
      result.generationModels ??= { [descriptor.model]: { kind: descriptor.kind, enabled: true } }
      const entries = Object.entries(result.generationModels)
      if (entries.length !== 1 || entries[0][1].kind !== descriptor.kind || entries[0][1].audioKinds || entries[0][1].media
        || !result.packageSource && entries[0][0] !== descriptor.model
        || result.packageSource && (entries[0][0].includes('..') || /[:\\\s]/u.test(entries[0][0]) || entries[0][0].startsWith('/'))) throw new Error('local_settings_invalid')
    } else if (startup !== 'connect') result.executable = generationProgram(value.executable)
    return result
  }
  if (engine === 'ollama') {
    if (value.executable) {
      const exe = identifier(value.executable)
      if (!path.isAbsolute(exe) || !/^ollama(?:\.exe)?$/iu.test(path.basename(exe))) throw new Error('ollama_executable_invalid')
      result.executable = exe
    }
    if (value.modelDirectory) {
      const directory = identifier(value.modelDirectory)
      if (!path.isAbsolute(directory)) throw new Error('ollama_model_directory_invalid')
      result.modelDirectory = directory
    }
  }
  if (value.models !== undefined) {
    if (!record(value.models)) throw new Error('local_model_options_invalid')
    result.models = Object.fromEntries(Object.entries(value.models).map(([id, prefs]) => [identifier(id), modelOptions(prefs)]))
  }
  return result
}

export function storedLocalRuntime(value: unknown, endpoint: unknown): Pick<ApiProviderConfig, 'localRuntime' | 'localRuntimeUnavailable'> {
  if (value === undefined) return {}
  try { return { localRuntime: runtimeSettings(value, endpoint) } }
  catch { return { localRuntimeUnavailable: true } }
}

export function applyLocalRuntimeUpdate(next: ApiProviderConfig, previous: ApiProviderConfig | undefined, update: ProviderConfigUpdate) {
  const moved = previous && previous.baseUrl !== next.baseUrl
  if (update.localRuntime === undefined) {
    if (moved || next.authType === 'oauth' || next.protocolAdapterId) delete next.localRuntime
    return
  }
  if (next.authType === 'oauth' || next.protocolAdapterId) throw new Error('local_service_protocol_conflict')
  const settings = runtimeSettings(update.localRuntime, next.baseUrl)
  // Model edits have their own operation so an older service dialog cannot roll them back.
  const prior = !moved && previous?.localRuntime
  if (prior && prior.engine === 'generation' && settings.engine === 'generation'
    && prior.managedPackage === settings.managedPackage && prior.packageSource === settings.packageSource
    && prior.generationProtocol === settings.generationProtocol && prior.generationModels && !update.localRuntime.generationModels) {
    settings.generationModels = prior.generationModels
  }
  if (prior && prior.engine === settings.engine && prior.models) settings.models = prior.models
  else delete settings.models
  next.localRuntime = settings
  delete next.localRuntimeUnavailable
}

export function readLocalRequest(value: unknown): LocalRuntimeRequest {
  if (!record(value)) throw new Error('local_runtime_invalid_request')
  if (value.action === 'discover') {
    if (value.hub !== undefined && value.hub !== 'huggingface.co' && value.hub !== 'modelscope.cn') throw new Error('model_repository_invalid')
    return { action: 'discover', ...(value.hub && { hub: value.hub }),
      ...(value.kind !== undefined && { kind: identifier(value.kind) }),
      ...(value.repository !== undefined && { repository: identifier(value.repository) }),
      ...(value.query !== undefined && { query: identifier(value.query) }) }
  }
  if (value.action === 'library') {
    const { op, budgetMiB } = value
    if (op === 'inspect' || op === 'schedule' || op === 'migrate' || op === 'cleanCache' || op === 'releaseIdle') {
      return { action: 'library', op }
    }
    if (op === 'setBudget' && typeof budgetMiB === 'number' && Number.isSafeInteger(budgetMiB) && budgetMiB >= 0) {
      return { action: 'library', op, budgetMiB }
    }
    if (op === 'uninstall') return { action: 'library', op, id: identifier(value.id) }
    throw new Error('local_runtime_invalid_request')
  }
  if (value.action === 'chooseGenerationProgram') return { action: value.action }
  const baseUrl = localEndpoint(value.baseUrl)
  const action = value.action
  if (action === 'detect') return { action, baseUrl }
  const provider = identifier(value.provider)
  if (action === 'installPackage' || action === 'importPackage' || action === 'cancelPackage') return { action, provider, baseUrl }
  if (action === 'read' || action === 'refresh' || action === 'start' || action === 'stop') return { provider, baseUrl, action }
  const model = identifier(value.model)
  if (action === 'probeLive') return { action, provider, baseUrl, model }
  if (action === 'saveGenerationModel') {
    const kind = record(value.options) && value.options.kind
    const protocol = kind === 'live' ? 'live' : kind === 'audio' ? 'audio' : kind === 'model3d' ? 'model3d' : 'openai'
    const options = readLocalGenerationModels({ [model]: value.options }, protocol)[model]!
    return { provider, baseUrl, action, model, options }
  }
  if (action === 'saveOptions') return { provider, baseUrl, action, model, options: modelOptions(value.options) }
  if (action === 'pull') return { provider, baseUrl, action, model, showInChat: value.showInChat === true }
  if (action === 'load' || action === 'release' || action === 'cancel' || action === 'verify') return { provider, baseUrl, action, model }
  throw new Error('local_runtime_invalid_request')
}
