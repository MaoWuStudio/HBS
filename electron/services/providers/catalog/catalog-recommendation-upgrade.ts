// SPDX-License-Identifier: MPL-2.0
import { initialCatalogPreset } from '@shared/providers/catalogRecommendations'
import { projectCatalogSelection } from '@shared/providers/catalogSelection'
import { resolveProviderModelCatalogSelectionMode, type ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import type { ApiProviderConfig } from '../../config/config-store'

/** Apply once to a saved official channel, never to previews or partial discovery. */
export function supplementCatalog(settings: ApiProviderConfig, snapshot: ProviderModelCatalogSnapshot): ApiProviderConfig | undefined {
  const policy = settings.modelPolicy
  if (settings.catalogRecommendationsApplied || settings.authType === 'oauth' || settings.localRuntime || settings.localRuntimeUnavailable
    || settings.modelAllowlistUnavailable || settings.modelPolicyUnavailable || policy?.disabled || policy?.selection?.preset === 'recommended'
    || settings.protocolAdapterId || snapshot.draft || snapshot.status !== 'ready' || snapshot.updatedAt == null
    || initialCatalogPreset(snapshot.provider, snapshot.direct === true) !== 'recommended') return

  const fixed = resolveProviderModelCatalogSelectionMode(settings.modelAllowlist, settings.modelAllowlistMode) === 'explicit'
  const current = new Set(fixed ? settings.modelAllowlist : snapshot.enabledModelIds)
  if (!current.size) return
  const selection = policy?.selection
  const { generated } = projectCatalogSelection(snapshot.provider, snapshot.models,
    { selection: { preset: 'recommended', excluded: selection?.excluded } }, true)
  if (!generated.size || current.size >= generated.size) return
  const additions = [...generated].filter(id => !current.has(id))
  const next: ApiProviderConfig = { ...settings, catalogRecommendationsApplied: true }
  if (fixed) {
    next.modelAllowlist = [...current, ...additions]
  } else if (selection) {
    // Keep existing subscriptions and their exclusions. Only new items are retained.
    next.modelPolicy = { ...policy, selection: { ...selection, pinned: [...new Set([...selection.pinned ?? [], ...additions])] } }
  } else {
    // Legacy implicit membership can include deployments outside the curated lineup.
    next.modelPolicy = { ...policy, selection: { preset: 'recommended', pinned: [...current].filter(id => !generated.has(id)) } }
  }
  return next
}
