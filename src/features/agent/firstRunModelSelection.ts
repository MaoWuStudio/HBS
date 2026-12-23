// SPDX-License-Identifier: MPL-2.0
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { primaryCatalog, projectCatalogSelection, referenceOnly } from '@shared/providers/catalogSelection'
import { initialCatalogPreset } from '@shared/providers/catalogRecommendations'
import { decideModel, isChatCatalogModel, type ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { resolveProviderModelCatalogSelectionMode, type ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'

function isDirect(provider: string, config: RendererApiProviderConfig, catalog?: ProviderModelCatalogSnapshot) {
  if (config.baseUrlUnavailable || config.protocolAdapterIdUnavailable) return false
  if (catalog?.direct !== undefined) return catalog.direct
  const active = config.keyRotationMode === 'round_robin' || config.keyRotationMode === 'failover' ? undefined : config.activeApiKeyId
  const keys = config.apiKeys.filter(key => key.enabled && (!active || key.id === active))
  return keys.length ? keys.every(key => primaryCatalog(provider, key.baseUrl || config.baseUrl, config.protocolAdapterId))
    : primaryCatalog(provider, config.baseUrl, config.protocolAdapterId)
}

export function singleChatDeployment(catalog: ProviderModelCatalogSnapshot | undefined, policy?: ProviderModelPolicy) {
  if (catalog?.status !== 'ready' || policy?.disabled) return
  const deployments = catalog.models.filter(row => !referenceOnly(row) && !row.incompleteScope && !row.ollamaCloud
    && row.availability !== 'removed' && row.availability !== 'stale' && row.lifecycle !== 'retired' && isChatCatalogModel(row))
  const id = deployments.length === 1 ? deployments[0]?.id : undefined
  if (id && !policy?.hidden?.includes(id) && decideModel({ modelPolicy: policy }, id).automatic) return id
}

export function firstRunPolicy(provider: string, config: RendererApiProviderConfig, catalog?: ProviderModelCatalogSnapshot): ProviderModelPolicy | undefined {
  if (config.modelAllowlistUnavailable || catalog?.selectionMode === 'explicit'
    || resolveProviderModelCatalogSelectionMode(config.modelAllowlist, config.modelAllowlistMode) === 'explicit') return
  if (config.modelPolicy?.selection) return config.modelPolicy
  const direct = isDirect(provider, config, catalog)
  return { ...config.modelPolicy, selection: { preset: initialCatalogPreset(provider, direct) } }
}

export function firstRunModelSelection(
  provider: string, config: RendererApiProviderConfig, catalog?: ProviderModelCatalogSnapshot,
) {
  const policy = firstRunPolicy(provider, config, catalog)
  const rows = catalog?.models ?? []
  const saved = config.defaultModel
  const direct = isDirect(provider, config, catalog)
  const enabled = policy
    ? projectCatalogSelection(provider, rows, policy, direct, saved).enabled
    : [...new Set(config.modelAllowlist ?? catalog?.enabledModelIds ?? [])]
  // Enabling a deployment never selects it as the user's chat model.
  const single = policy && !direct && !config.modelPolicy?.selection && !enabled.length && singleChatDeployment(catalog, policy)
  if (single) enabled.push(single)
  const existing = saved && enabled.includes(saved) && isChatCatalogModel(rows.find(row => row.id === saved) ?? { id: saved })
  return { enabled, defaultId: existing ? saved : '' }
}
