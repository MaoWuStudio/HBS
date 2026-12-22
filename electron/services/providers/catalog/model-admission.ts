// SPDX-License-Identifier: MPL-2.0
import { isGeminiTranscribe1Model } from '@shared/contracts/modalityRouting'
import { referenceOnly } from '@shared/providers/catalogSelection'
import { automaticModalityTarget, type AutomaticPurpose } from '@shared/providers/modelDefaults'
import type { DirectoryCapability } from '@shared/providers/modelDirectory'
import { decideModel } from '@shared/providers/modelDirectory'
import { isRetiringModel } from '@shared/providers/providerModelCatalog'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import type { ProviderModelCatalogService, ProviderModelCatalogSource } from './provider-model-catalog'

// Keep the configuration reader independent of discovery transports and provider runtimes.
let hostCatalog: ProviderModelCatalogService | undefined
export function installProviderModelCatalogService(value: ProviderModelCatalogService) {
  hostCatalog = value
  return () => { if (hostCatalog === value) hostCatalog = undefined }
}
export function currentProviderModelCatalogService() { return hostCatalog }

export function catalogScope(settings: ApiProviderConfig) {
  const pool = settings.keyRotationMode === 'round_robin' || settings.keyRotationMode === 'failover'
  const active = settings.authType === 'oauth' ? settings.activeOAuthCredentialId : settings.activeApiKeyId
  return { pool, active }
}

export function selectCatalogSources(provider: string, all: ProviderModelCatalogSource[],
  policy?: ProviderModelCatalogSource['scopePolicy'], owner = currentProviderModelCatalogService()) {
  const eligible = all.filter(s => !s.error && (policy?.pool || !policy?.active || s.config.credentialIdentity === policy.active))
  return policy?.pool && owner ? owner.healthySources(provider, eligible) : eligible
}

export function executableSources(provider: string, settings: ApiProviderConfig, all: ProviderModelCatalogSource[]) {
  return selectCatalogSources(provider, all, catalogScope(settings))
}

export function approvedReference(channel: ApiProviderConfig, model: string) {
  return channel.modelPolicy?.selection?.pinned?.includes(model) || channel.defaultModel === model
    || (channel.modelAllowlistMode !== 'implicit' && channel.modelAllowlist?.includes(model))
}

/** A synchronous, per-operation view. Never cache this across dispatches. */
export function providerAdmission(provider: string, channel: ApiProviderConfig) {
  const snapshot = hostCatalog?.executableSnapshot(provider, channel)
  const enabled = new Set(snapshot?.enabledModelIds)
  const byId = new Map(snapshot?.models.map(row => [row.id, row]))
  const dynamic = channel.modelPolicy?.selection && channel.modelAllowlistMode !== 'explicit'
    && (channel.modelAllowlistMode === 'implicit' || !channel.modelAllowlist?.length)
  function resolve(purpose: AutomaticPurpose, preset: string) {
    if (purpose === 'live' && channel.modelAllowlistMode === 'explicit' && !decide(preset, purpose).automatic) {
      return automaticModalityTarget(provider, purpose, preset, snapshot?.models ?? [],
        new Set(channel.modelAllowlist), channel.modelPolicy, 'explicit') ?? preset
    }
    if (!dynamic || !snapshot?.dynamicSelection) return preset
    return automaticModalityTarget(provider, purpose, preset, snapshot.models, enabled, channel.modelPolicy) ?? preset
  }
  function decide(model: string, purpose?: DirectoryCapability) {
    const row = byId.get(model)
    const permitted = !dynamic || (snapshot?.dynamicSelection ? enabled.has(model)
      : channel.defaultModel === model || channel.modelPolicy?.selection?.pinned?.includes(model))
    const issue = snapshot && !snapshot.sourceCount ? 'no_credentials'
      : snapshot?.unsupportedRegion && isGeminiTranscribe1Model(model) ? 'unsupported_location'
      : row?.availability === 'removed' ? 'model_removed'
      : row?.incompleteScope ? 'credential_scope_mismatch'
      : !permitted ? 'model_not_allowed'
      : purpose && row?.capabilities && !row.capabilities.includes(purpose) && (purpose === 'chat' || !referenceOnly(row))
        ? 'unsupported_capability' : undefined
    const unverified = row && (row.availability === 'stale' || row.ollamaCloud || referenceOnly(row) && !approvedReference(channel, model)
      || dynamic && isRetiringModel(row)
      || purpose && row.capabilities && !row.capabilities.includes(purpose))
    return { ...decideModel(channel, model, issue), ...(unverified && { automatic: false }) }
  }
  return { resolve, decide }
}

export function automaticProviderModel(provider: string, channel: ApiProviderConfig | undefined,
  purpose: AutomaticPurpose, preset: string) {
  if (!channel || purpose !== 'live' && (!channel.modelPolicy?.selection || channel.modelAllowlistMode === 'explicit')) return preset
  return providerAdmission(provider, channel).resolve(purpose, preset)
}

/** Re-evaluate the policy against the current credential pool without a network read.
 * A model ID supplied by a caller never contributes to its own authorization. */
export function decideProviderModel(provider: string, settings: ApiProviderConfig, model: string, purpose?: DirectoryCapability) {
  if (!hostCatalog && !settings.modelPolicy?.selection) return decideModel(settings, model)
  return providerAdmission(provider, settings).decide(model, purpose)
}
