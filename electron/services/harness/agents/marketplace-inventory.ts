// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry } from '@shared/assets/assetContracts'
import { normalizeMarketplaceEndpoint, type PluginMarketplaceCatalogEntry } from '@shared/extensions/pluginMarketplaceCatalog'
import { getActiveMarketplaceCatalogEntries } from '../../extensions/marketplace-catalog-service'

// Only public catalog metadata survives between assemblies. Same-content refreshes retain this key.
const indexes = new WeakMap<readonly PluginMarketplaceCatalogEntry[], Map<string, string[]>>()
function catalogIndex() {
  const entries = getActiveMarketplaceCatalogEntries()
  let index = indexes.get(entries)
  if (!index) {
    index = new Map()
    for (const entry of entries) {
      const keys = entry.packageIds.map(id => 'package:' + id.toLowerCase())
      if (entry.source.kind === 'mcp-http') keys.push('endpoint:' + normalizeMarketplaceEndpoint(entry.source.url))
      for (const key of keys) {
        const matched = index.get(key) ?? []
        matched.push(entry.id)
        index.set(key, matched)
      }
    }
    indexes.set(entries, index)
  }
  return index
}

/** Reuse this assembly's already-admitted inventory. Keep only public catalog identities.
 * Never inspect a server, load credentials, or project an arbitrary local service name. */
export function marketplaceInventory(assets: readonly AssetInventoryEntry[], selected: readonly string[], excluded: readonly unknown[]) {
  const selectedIds = new Set(selected), hiddenIds = new Set(excluded)
  const result: Record<string, 'mounted' | 'installed' | 'hidden'> = Object.create(null)
  for (const { asset, scope } of assets) {
    if (scope !== 'profile' || asset.kind !== 'mcp-server') continue
    const owner = asset.metadata?.extensionPackageId
    const key = typeof owner === 'string' && asset.metadata?.readonly === true && asset.metadata.extensionId
      ? 'package:' + owner.toLowerCase()
      : asset.transport === 'http' && asset.url && !asset.metadata?.extensionId ? 'endpoint:' + normalizeMarketplaceEndpoint(asset.url) : undefined
    if (!key) continue
    const status = !asset.enabled || hiddenIds.has(asset.id) ? 'hidden' : selectedIds.has(asset.id) ? 'mounted' : 'installed'
    for (const id of catalogIndex().get(key) ?? []) {
      if (result[id] === 'mounted' || (result[id] === 'installed' && status === 'hidden')) continue
      result[id] = status
    }
  }
  return result
}
