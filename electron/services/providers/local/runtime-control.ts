// SPDX-License-Identifier: MPL-2.0
import { isEnginePackage, packageById } from '@shared/contracts/localModelCatalog'
import { readLocalGenerationModels, type LocalRuntimeSettings, type LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import type { ProviderConfigUpdate } from '@shared/contracts/providerConfig'
import { resolveProviderModelCatalogSelectionMode } from '@shared/providers/providerModelCatalog'
import { decideModel } from '@shared/providers/modelDirectory'
import { loadConfig, saveConfigOrThrow, type ApiProviderConfig } from '../../config/config-store'
import { currentProviderModelCatalogService } from '../catalog/provider-model-catalog'
import { buildProviderModelSources } from '../catalog/provider-model-catalog-sources'
import { generationProgram, localEndpoint, ollamaRoot, readLocalRequest } from './runtime-options'
import { desktopOllama } from './desktop-ollama'
import { verifyLocalModel } from './ollama-management'
import { discoverModels } from './model-discovery'
import { resolveRecipe } from './model-engines'
import { controlModelLibrary, managedModel } from './managed-models'
import { controlGenerationService, generationBusy } from './generation-service'

const external: LocalRuntimeSettings = { engine: 'ollama', startup: 'connect' }

function checkBinding(channel: ApiProviderConfig | undefined, baseUrl: string) {
  if (!channel || channel.authType === 'oauth' || channel.protocolAdapterId || localEndpoint(channel.baseUrl) !== baseUrl) {
    throw new Error('local_endpoint_changed')
  }
  return channel
}

function refreshCatalog(provider: string, channel: ApiProviderConfig) {
  const catalog = currentProviderModelCatalogService()
  if (!catalog || channel.modelPolicy?.disabled) return
  const sources = buildProviderModelSources(provider, channel)
  void catalog.read(provider, sources, {
    force: true, waitForRefresh: false,
    modelAllowlistMode: resolveProviderModelCatalogSelectionMode(channel.modelAllowlist, channel.modelAllowlistMode),
  }).catch(() => {})
}

function downloaded(provider: string, baseUrl: string, model: string, show: boolean, changed: () => void) {
  // Re-read instead of applying the policy that existed when the download began.
  const config = loadConfig()
  const channel = checkBinding(config.providers[provider], baseUrl)
  if (channel.localRuntime?.engine !== 'ollama' || channel.modelPolicyUnavailable || channel.modelAllowlistUnavailable) {
    throw new Error('local_endpoint_changed')
  }
  const hidden = new Set(channel.modelPolicy?.hidden)
  if (show) {
    hidden.delete(model)
    if (resolveProviderModelCatalogSelectionMode(channel.modelAllowlist, channel.modelAllowlistMode) === 'explicit') {
      channel.modelAllowlist = [...new Set([...(channel.modelAllowlist ?? []), model])]
    }
  } else if (!channel.modelAllowlist?.includes(model)) hidden.add(model)
  channel.modelPolicy = { ...channel.modelPolicy, hidden: [...hidden] }
  saveConfigOrThrow(config, { id: provider, persistApiKeys: false })
  changed()
  refreshCatalog(provider, channel)
}

/** Only the pinned desktop settings page can set the launch policy. No process is adopted on startup. */
export function startConfiguredRuntimes() {
  for (const [id, channel] of Object.entries(loadConfig().providers)) {
    const settings = channel.localRuntime
    if (settings?.engine === 'generation' && settings.startup === 'app' && typeof channel.baseUrl === 'string') {
      void controlGenerationService(id, channel.baseUrl, 'start').catch(() => {})
      continue
    }
    if (settings?.engine !== 'ollama' || channel.modelPolicy?.disabled || channel.protocolAdapterId || channel.authType === 'oauth') continue
    if (settings.startup !== 'app' && !Object.values(settings.models ?? {}).some(row => row.preload)) continue
    void desktopOllama.startup(ollamaRoot(channel.baseUrl), settings).catch(() => {
      // Keep the channel editable when the daemon is absent. Explicit start returns the actionable error.
    })
  }
}

export function checkRuntimeChange(input: ProviderConfigUpdate, prior?: ApiProviderConfig) {
  if (prior?.localRuntime?.engine === 'generation' && generationBusy(input.provider)
    && (input.localRuntime && (input.localRuntime.engine !== 'generation' || input.localRuntime.managedPackage !== prior.localRuntime.managedPackage
      || input.localRuntime.packageSource !== prior.localRuntime.packageSource)
      || input.baseUrl !== undefined && input.baseUrl !== prior.baseUrl
      || input.modelPolicy?.disabled || input.protocolAdapterId || input.authType === 'oauth')) throw new Error('local_generation_busy')
  if (prior?.localRuntime?.engine !== 'ollama') return
  const root = ollamaRoot(prior.baseUrl)
  if ((input.localRuntime && input.localRuntime.engine !== 'ollama'
    || input.baseUrl !== undefined && input.baseUrl !== prior.baseUrl
    || input.modelPolicy?.disabled || input.protocolAdapterId || input.authType === 'oauth')
    && (desktopOllama.owns(root) || desktopOllama.busy(root))) throw new Error('ollama_busy')
}

export async function controlLocalRuntime(raw: unknown, changed: () => void): Promise<LocalRuntimeSnapshot> {
  const request = readLocalRequest(raw)
  if (request.action === 'discover') {
    return { status: 'unknown', owned: false, models: [], discovery: await discoverModels(request, new AbortController().signal) }
  }
  if (request.action === 'library') {
    const configured = request.op === 'schedule' ? [] : Object.values(loadConfig().providers).flatMap(channel => {
      const settings = channel.localRuntime
      if (isEnginePackage(settings?.managedPackage) && !packageById(settings.managedPackage)) return []
      return settings?.managedPackage ? [resolveRecipe(settings.managedPackage, settings)] : []
    })
    return controlModelLibrary(request, configured, changed)
  }
  if (request.action === 'chooseGenerationProgram') {
    const { dialog } = await import('electron')
    const selected = await dialog.showOpenDialog({
      properties: ['openFile'],
      ...(process.platform === 'win32' && { filters: [{ name: 'EXE', extensions: ['exe'] }] }),
    })
    return { status: 'unknown', owned: false, models: [],
      ...(!selected.canceled && selected.filePaths[0] && { executable: generationProgram(selected.filePaths[0]) }) }
  }
  if (request.action === 'detect') return desktopOllama.execute(ollamaRoot(request.baseUrl), external, request)
  const config = loadConfig()
  const { provider, baseUrl } = request
  const channel = checkBinding(config.providers[provider], baseUrl)
  if (channel.modelPolicy?.disabled && request.action !== 'stop' && request.action !== 'cancelPackage' && request.action !== 'cancel') {
    return { status: 'disabled', owned: false, models: [] }
  }
  const settings = channel.localRuntime ?? { engine: 'compatible', startup: 'connect' }
  if (request.action === 'probeLive') {
    const { probeLocalLive } = await import('../../voice/local-live-probe')
    const liveCapabilities = await probeLocalLive(provider, request.model, loadConfig)
    return { status: 'unknown', owned: false, models: [], liveCapabilities }
  }
  if (settings.engine === 'generation') {
    if (isEnginePackage(settings.managedPackage) && !packageById(settings.managedPackage)) {
      return { status: 'disabled', models: [], owned: false, error: 'model_engine_unavailable' }
    }
    if (request.action === 'saveGenerationModel' && settings.generationProtocol) {
      const update = readLocalGenerationModels({ [request.model]: request.options }, settings.generationProtocol, !!settings.managedPackage)
      if (settings.managedPackage && (!Object.hasOwn(settings.generationModels ?? {}, request.model) || request.options.audioKinds || request.options.media)) {
        throw new Error('local_model_options_invalid')
      }
      const generationModels = { ...settings.generationModels, ...update }
      channel.localRuntime = { ...settings, generationModels }
      saveConfigOrThrow(config, { id: provider, persistApiKeys: false })
      changed()
      return { status: 'unknown', owned: false, models: Object.keys(generationModels).map(name => ({ name })) }
    }
    if (settings.managedPackage) {
      return managedModel(settings.managedPackage, settings).control(request.action, provider, settings, () => {
        const current = checkBinding(loadConfig().providers[provider], baseUrl)
        if (current.modelPolicy?.disabled || current.localRuntime?.managedPackage !== settings.managedPackage
          || current.localRuntime?.packageSource !== settings.packageSource) throw new Error('local_endpoint_changed')
      }, changed)
    }
    if (request.action === 'read' || request.action === 'refresh' || request.action === 'start' || request.action === 'stop') {
      return controlGenerationService(provider, baseUrl, request.action)
    }
    throw new Error('local_runtime_invalid_request')
  }
  if (request.action === 'saveGenerationModel') throw new Error('local_endpoint_changed')
  if (request.action === 'installPackage' || request.action === 'importPackage' || request.action === 'cancelPackage') throw new Error('local_runtime_invalid_request')
  if (request.action === 'saveOptions') {
    const { model, options } = request
    if (settings.engine !== 'ollama' && Object.keys(options).some(k => k !== 'temperature' && k !== 'topP')) {
      throw new Error('local_model_options_unsupported')
    }
    const models: Record<string, typeof options> = Object.assign(Object.create(null), settings.models)
    delete models[model.endsWith(':latest') ? model.slice(0, -7) : model + ':latest']
    if (Object.keys(options).length) models[model] = options
    else delete models[model]
    channel.localRuntime = { ...settings, models }
    saveConfigOrThrow(config, { id: provider, persistApiKeys: false })
    changed()
    if (settings.engine === 'compatible') return { status: 'unknown', owned: false, models: [] }
    return desktopOllama.execute(ollamaRoot(baseUrl), channel.localRuntime, { action: 'read', baseUrl, provider })
  }
  if (settings.engine !== 'ollama') throw new Error('ollama_local_endpoint_required')
  const root = ollamaRoot(baseUrl)
  if (request.action === 'pull') {
    const previous = await desktopOllama.execute(root, settings, { action: 'read', provider, baseUrl })
    const tag = request.model.replace(/:latest$/iu, '')
    if (previous.models.some(item => item.name.replace(/:latest$/iu, '') === tag)) throw new Error('ollama_model_exists')
  }
  if (request.action === 'verify') {
    if (!decideModel(channel, request.model).available) throw new Error('model_not_allowed')
    const result = await verifyLocalModel(root, request.model, undefined, settings)
    const snapshot = await desktopOllama.execute(root, settings, { action: 'detect', baseUrl })
    return { ...snapshot, verified: result.verification.ok }
  }
  const snapshot = await desktopOllama.execute(root, settings, request, request.action === 'pull'
    ? model => downloaded(provider, baseUrl, model, request.showInChat === true, changed) : undefined)
  if (snapshot.status === 'online' && (request.action === 'refresh' || request.action === 'start')) refreshCatalog(provider, channel)
  return snapshot
}
