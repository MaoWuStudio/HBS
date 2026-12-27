// SPDX-License-Identifier: MPL-2.0
import { isIP } from 'node:net'
import { isGeminiTranscribe1Model, isHunyuan3dModel, supportsVertexTranscribe1 } from '@shared/contracts/modalityRouting'
import { createHash } from 'node:crypto'
import { compareModelPreference, projectCatalogSelection, primaryCatalog, referenceOnly } from '@shared/providers/catalogSelection'
import { decideModel, isChatCatalogModel, type DirectoryCapability, type DirectoryItem } from '@shared/providers/modelDirectory'
import { resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { isRetiringModel, resolveProviderModelCatalogEnabledIds } from '@shared/providers/providerModelCatalog'
import type { ModelTier } from '@shared/providers/auxiliaryRouting'
import { storedAuxiliarySettings } from '../../config/stored-capability-routes'
import type { ApiProviderConfig, AppConfig } from '../../config/config-store'
import { resolveSavedModelCapabilities } from '../capabilities/model-input-capabilities'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { generationCapabilities } from '../local/generation-models'
import { approvedReference, executableSources } from './model-admission'
import { currentProviderModelCatalogService, type ProviderModelCatalogSource } from './provider-model-catalog'
import { isTrustedMaintainedCatalogRoute } from './maintained-model-catalog'
import { describeSource, displayScope, mergeDirectoryRows, sourceKey } from './directory-projection'

function origin(provider: string, source: ProviderModelCatalogSource): DirectoryItem['source'] {
  const { baseUrl, oauthConfigured, capabilityRoute } = source.config
  if (!oauthConfigured && !capabilityRoute?.protocolAdapterId && isLoopbackProviderEndpoint(baseUrl)) return 'local'
  if (isTrustedMaintainedCatalogRoute({ providerId: provider, selectedBaseUrl: baseUrl })) return 'official'
  try {
    const host = new URL(baseUrl ?? '').hostname
    if (isIP(host.replace(/^\[|\]$/gu, '')) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[(?:fc|fd|fe80))/.test(host)) return 'lan'
  } catch { /* Only a parsed endpoint can be local. */ }
  return 'remote'
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function modelTargetId(provider: string, settings: ApiProviderConfig, sources: ProviderModelCatalogSource[]) {
  const endpoints = [...new Set(sources.map(s => s.config.capabilityRoute?.baseUrl ?? s.config.baseUrl ?? ''))].sort()
  return (model: string) => fingerprint([provider, model, endpoints, settings.protocolAdapterId, settings.localRuntime?.engine])
}

// Desktop registration is optional. Headless readers never start an extension runtime.
let readMediaProviders: (() => DirectoryItem[]) | undefined
export function registerDirectoryMedia(reader: () => DirectoryItem[]) {
  readMediaProviders = reader
  return () => { if (readMediaProviders === reader) readMediaProviders = undefined }
}

export { executableSources } from './model-admission'

export function excludedDiscoveryCredentials(provider: string, channel: ApiProviderConfig) {
  if (!currentProviderModelCatalogService()
    || (channel.keyRotationMode !== 'round_robin' && channel.keyRotationMode !== 'failover')) return []
  const all = buildProviderModelSources(provider, channel)
  const usable = new Set(executableSources(provider, channel, all))
  return all.flatMap(entry => !usable.has(entry) && entry.config.credentialIdentity ? [entry.config.credentialIdentity] : [])
}

/** Match is deterministic, independent of discovery order. Explicit targets bypass ranking. */
export function rankedAutomaticModels(config: Pick<AppConfig, 'providers'>, items: readonly DirectoryItem[]) {
  const score = (item: DirectoryItem) => {
    const channel = config.providers[item.provider]
    return channel?.modelPolicy?.favorites?.includes(item.model) ? 2 : channel?.defaultModel === item.model ? 1 : 0
  }
  return items.filter(item => item.available && item.automatic).sort((a, b) =>
    score(b) - score(a) || a.provider.localeCompare(b.provider)
    || compareModelPreference(a.provider, { id: a.model, capabilities: a.capabilities }, { id: b.model, capabilities: b.capabilities }))
}

/** This is the only projection for bindings and auxiliary tasks. No discovery, leases or pool writes. */
export function readModelDirectory(config: Pick<AppConfig, 'providers'>, onlyProvider?: string): DirectoryItem[] {
  const rows: DirectoryItem[] = []
  for (const [provider, settings] of Object.entries(config.providers)) {
    if (onlyProvider && provider !== onlyProvider) continue
    if (settings.localRuntimeUnavailable) continue
    const all = buildProviderModelSources(provider, settings)
    const sources = executableSources(provider, settings, all)
    const targetId = modelTargetId(provider, settings, sources)
    if (settings.localRuntime?.engine === 'generation') {
      const local = sources.length > 0 && sources.every(s => origin(provider, s) === 'local')
      for (const [model, options] of Object.entries(settings.localRuntime.generationModels ?? {})) {
        const issue = !local ? 'no_endpoint' : !options.enabled ? 'model_disabled' : undefined
        rows.push({
          provider, model, label: options.name ?? model, source: 'local', thinkingTiers: [],
          targetId: targetId(model),
          identity: fingerprint([provider, model, sources.map(s => sourceKey(provider, s)).sort(), settings.localRuntime.generationProtocol,
            settings.localRuntime.managedPackage, settings.localRuntime.packageSource, options]),
          capabilities: generationCapabilities(options), ...decideModel(settings, model, issue),
        })
      }
      continue
    }
    const owner = currentProviderModelCatalogService()
    const catalog = owner?.snapshot(provider, all)
    const entries = new Map(catalog?.models.map(model => [model.id, model]))
    if (!catalog) for (const source of sources) mergeDirectoryRows(entries, describeSource(provider, source, [], null, false))
    const fallback = !catalog && settings.modelPolicy?.selection && settings.modelAllowlistMode !== 'explicit'
      ? projectCatalogSelection(provider, [...entries.values()], settings.modelPolicy, sources.every(s => primaryCatalog(provider, s.config.baseUrl)), settings.defaultModel)
      : undefined
    const enabled = new Set(fallback?.enabled ?? (sources.length ? catalog?.enabledModelIds : undefined) ?? resolveProviderModelCatalogEnabledIds({
      models: [...entries.values()], configuredModelIds: settings.modelAllowlist, modelAllowlistMode: settings.modelAllowlistMode,
      retainedModelIds: settings.defaultModel ? [settings.defaultModel] : [],
    }))
    const scopes = sources.map(source => sourceKey(provider, source)).sort()
    const evidenceScopes = scopes.map(displayScope)
    const transcribeScopes = provider === 'google-vertex'
      ? sources.filter(s => supportsVertexTranscribe1(s.config.baseUrl)).map(s => displayScope(sourceKey(provider, s)))
      : undefined
    const types = new Set(sources.map(source => origin(provider, source)))
    const transport = types.size === 1 ? [...types][0] : 'remote'
    // A loopback API gateway alone says nothing about where inference runs.
    const source = transport === 'local' && !settings.localRuntime ? 'remote' : transport
    const missing = all.some(s => s.error === 'provider_endpoint_invalid') ? 'no_endpoint' : 'no_credentials'
    const favorites = new Set(settings.modelPolicy?.favorites)
    const ids = [...enabled]
    if (favorites.size) ids.sort((a, b) => Number(favorites.has(b)) - Number(favorites.has(a)))
    for (const model of ids) {
      const entry = entries.get(model)
      const origins = entry?.origins ?? []
      const transcribe = transcribeScopes && isGeminiTranscribe1Model(model)
      const requiredScopes = transcribe ? transcribeScopes : evidenceScopes
      const incomplete = entry?.incompleteScope || origins.length && requiredScopes.some(scope => !origins.some(evidence => evidence.scope === scope))
      const issue = !sources.length ? missing
        : !requiredScopes.length ? 'unsupported_location'
        : entry?.availability === 'removed' ? 'model_removed' : incomplete ? 'credential_scope_mismatch' : undefined
      const caps = new Set<DirectoryCapability>(entry?.capabilities ?? (isChatCatalogModel({ id: model }) ? ['chat'] : []))
      if (transcribe || isHunyuan3dModel(provider, model)) caps.delete('chat')
      const overrides = sources.map(s => resolveSavedModelCapabilities(settings, s.config.capabilityRoute?.baseUrl ?? s.config.baseUrl, model))
      for (const [key, flag] of [['image', 'vision'], ['strictJson', 'structured'], ['tools', 'tools']] as const) {
        if (overrides.some(value => value[key] === 'unsupported')) caps.delete(flag)
        else if (overrides.length && overrides.every(value => value[key] === 'supported')) caps.add(flag)
      }
      const tierSets = !caps.has('chat') ? [] : sources.map(s => {
        const capability = resolveReasoningCapability({ backendType: 'native_agent', apiProvider: provider, model,
          endpoint: s.config.baseUrl, modelCapability: entry?.reasoningCapability })
        const off = capability.minimumTier === undefined && capability.offMode !== 'unsupported'
        return [...(off ? ['off'] : []), ...capability.supportedTiers]
      })
      const thinkingTiers = tierSets[0]?.filter(tier => tierSets.every(tiers => tiers.includes(tier))) ?? []
      const isKnownCloudModel = Boolean(
        entry?.ollamaCloud
        || (settings.localRuntime && /[-:]cloud$/iu.test(model.trim().replace(/:latest$/iu, ''))),
      )
      rows.push({
        provider, model, label: entry?.displayName ?? model, source: isKnownCloudModel ? 'remote' : source,
        targetId: targetId(model),
        identity: fingerprint([provider, model, scopes, entry?.modelVersion, settings.modelProtocols?.[model], overrides,
          origins.filter(e => e.version && e.evidence !== 'observation').map(e => e.version).sort()]),
        capabilities: [...caps], thinkingTiers, ...decideModel(settings, model, issue),
        ...((entry?.availability === 'stale' || isKnownCloudModel || entry && (catalog?.dynamicSelection && isRetiringModel(entry)
          || referenceOnly(entry) && !approvedReference(settings, model, provider, catalog?.direct))) && { automatic: false }),
        ...(entry?.maxOutputTokens !== undefined && { maxOutputTokens: entry.maxOutputTokens }),
        ...(entry?.contextWindow !== undefined && { contextWindow: entry.contextWindow }),
      })
    }
  }
  if (readMediaProviders && (!onlyProvider || onlyProvider.startsWith('plugin:'))) {
    try { rows.push(...readMediaProviders().filter(item => !onlyProvider || item.provider === onlyProvider)) }
    catch { /* An unavailable plugin registry must not disable independent API channels. */ }
  }
  return rows
}

export function resolveModelTier(config: Pick<AppConfig, 'providers' | 'auxiliaryRouting'>, tier: ModelTier, directory?: readonly DirectoryItem[]) {
  const target = storedAuxiliarySettings(config.auxiliaryRouting).modelTiers?.[tier]
  if (!target) return
  const choices = (directory ?? readModelDirectory(config, target.provider))
    .filter(row => row.provider === target.provider && row.model === target.modelId)
  if (choices.length !== 1) return
  const item = choices[0]
  if (item?.available && item.capabilities.includes('chat')) return { provider: target.provider, model: target.modelId }
}
