// SPDX-License-Identifier: MPL-2.0
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { compareModelPreference, primaryCatalog, projectCatalogSelection, referenceOnly } from '@shared/providers/catalogSelection'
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
  return { ...config.modelPolicy, selection: { preset: direct ? 'current' : 'rules' } }
}

export function firstRunModelSelection(
  provider: string, config: RendererApiProviderConfig, catalog?: ProviderModelCatalogSnapshot,
) {
  const policy = firstRunPolicy(provider, config, catalog)
  const rows = catalog?.models ?? []
  const saved = config.defaultModel
  if (!policy) {
    const enabled = [...new Set(config.modelAllowlist ?? catalog?.enabledModelIds ?? [])]
    const byId = new Map(rows.map(row => [row.id, row]))
    const chat = (id: string) => isChatCatalogModel(byId.get(id) ?? { id })
    return { enabled, defaultId: saved && enabled.includes(saved) && chat(saved) ? saved : enabled.find(chat) ?? '' }
  }
  const direct = isDirect(provider, config, catalog)
  const { enabled } = projectCatalogSelection(provider, rows, policy, direct, saved)
  const allowed = new Set(enabled)
  const chat = rows.filter(row => !referenceOnly(row) && !row.incompleteScope && isChatCatalogModel(row) && row.availability !== 'removed' && row.availability !== 'stale'
    && row.lifecycle !== 'retired' && !row.ollamaCloud && decideModel(config, row.id).automatic && decideModel(config, row.id).visible)
  // A single fresh deployment can be confirmed in the wizard. Do not follow
  // a different deployment when the gateway's catalog changes later.
  const single = !direct && !config.modelPolicy?.selection && !allowed.size && singleChatDeployment(catalog, policy)
  if (single) allowed.add(single)
  const ranked = chat.filter(row => allowed.has(row.id)).sort((a, b) => compareModelPreference(provider, a, b, policy))
  const existing = saved && allowed.has(saved) && isChatCatalogModel(rows.find(row => row.id === saved) ?? { id: saved })
  const defaultId = existing ? saved : ranked[0]?.id ?? ''
  return { enabled: [...allowed], defaultId }
}
