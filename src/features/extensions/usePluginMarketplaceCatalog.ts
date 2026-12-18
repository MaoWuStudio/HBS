// SPDX-License-Identifier: MPL-2.0

import { useCallback, useEffect, useState } from 'react'
import {
  PLUGIN_MARKETPLACE_CATALOG,
  type PluginMarketplaceCatalogEntry,
} from '@shared/extensions/pluginMarketplaceCatalog'
import type { PluginMarketplaceCatalogSnapshot } from '@shared/extensions/pluginMarketplaceCatalogSchema'

export interface UsePluginMarketplaceCatalogResult {
  readonly entries: readonly PluginMarketplaceCatalogEntry[]
  readonly snapshot: PluginMarketplaceCatalogSnapshot | null
  readonly refreshing: boolean
  readonly refresh: () => Promise<PluginMarketplaceCatalogSnapshot | null>
}

export function usePluginMarketplaceCatalog(): UsePluginMarketplaceCatalogResult {
  const [snapshot, setSnapshot] = useState<PluginMarketplaceCatalogSnapshot | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    let active = true
    const host = window.workbench
    const read = host?.extensionsMarketplaceRead
    if (typeof read === 'function') {
      void read()
        .then(result => {
          if (active && result.ok) setSnapshot(result.value)
        })
        .catch(() => undefined)
    }
    const unsubscribe = host?.onExtensionsMarketplaceChanged?.(next => {
      if (active) setSnapshot(next)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  const refresh = useCallback(async (): Promise<PluginMarketplaceCatalogSnapshot | null> => {
    const fn = window.workbench?.extensionsMarketplaceRefresh
    if (typeof fn !== 'function') return snapshot
    setRefreshing(true)
    try {
      const result = await fn()
      if (result.ok) {
        setSnapshot(result.value)
        return result.value
      }
      return null
    } catch {
      return null
    } finally {
      setRefreshing(false)
    }
  }, [snapshot])

  return {
    entries: snapshot?.entries ?? (window.workbench?.extensionsMarketplaceRead ? [] : PLUGIN_MARKETPLACE_CATALOG),
    snapshot,
    refreshing,
    refresh,
  }
}
