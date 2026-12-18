// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { ProviderModelCatalogRequest, ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import { useWorkbenchStore } from '@/store'

const catalogs = new Map<string, ProviderModelCatalogSnapshot>()
const revisions = new Map<string, number>()
const listeners = new Set<() => void>()
let disconnect: (() => void) | undefined

function publish(snapshot: ProviderModelCatalogSnapshot) {
  if (snapshot.draft) return
  if (!snapshot.dynamicSelection && snapshot.selectionMode === 'implicit') {
    const state = useWorkbenchStore.getState()
    const prefix = `api_${snapshot.provider}::`
    const selected = state.selectedModel.startsWith(prefix) ? [state.selectedModel.slice(prefix.length)] : []
    const enabledModelIds = [...new Set([
      ...(snapshot.enabledModelIds ?? []), ...(catalogs.get(snapshot.provider)?.enabledModelIds ?? []),
      ...state.availableModels.filter((model) => model.id.startsWith(prefix)).map((model) => model.modelId),
      ...selected,
    ])]
    snapshot = { ...snapshot, enabledModelIds,
      models: snapshot.models.map((model) => ({ ...model, catalogDefaultEnabled: enabledModelIds.includes(model.id) })) }
  }
  catalogs.set(snapshot.provider, snapshot)
  revisions.set(snapshot.provider, (revisions.get(snapshot.provider) ?? 0) + 1)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!disconnect) disconnect = window.workbench?.onProviderModelCatalogChanged?.(publish)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      disconnect?.()
      disconnect = undefined
    }
  }
}

/** Settings and manager consume the same saved Host source as models:fetch-all. */
export function useProviderModelCatalog(provider: string | undefined, initial: 'cached' | 'background' = 'background') {
  const catalog = useSyncExternalStore(subscribe, () => provider ? catalogs.get(provider) : undefined)
  const refresh = useCallback(async (force = true) => {
    if (!provider || !window.workbench?.readProviderModelCatalog) return undefined
    const revision = revisions.get(provider) ?? 0
    const result = await window.workbench.readProviderModelCatalog({ provider, force, ...(!force && initial === 'cached' && { cachedOnly: true }) })
    if ((revisions.get(provider) ?? 0) === revision) publish(result)
    return result
  }, [provider, initial])
  useEffect(() => {
    const revision = provider ? revisions.get(provider) ?? 0 : 0
    let active = true
    void refresh(false).catch(() => {
      if (!active || !provider || (revisions.get(provider) ?? 0) !== revision) return
      const previous = catalogs.get(provider)
      publish({ provider, models: previous?.models ?? [], updatedAt: previous?.updatedAt ?? null,
        checkedAt: Date.now(), status: previous && previous.updatedAt !== null ? 'stale' : 'error',
        reason: 'Model catalog is unavailable.' })
    })
    return () => { active = false }
  }, [provider, refresh])
  const preview = useCallback((draft: NonNullable<ProviderModelCatalogRequest['draft']>) => {
    if (!provider) return Promise.reject(new Error('A provider is required.'))
    return window.workbench.readProviderModelCatalog({ provider, draft, force: true })
  }, [provider])
  const testConnection = useCallback((draft?: ProviderModelCatalogRequest['draft']) => {
    if (!provider) return Promise.reject(new Error('A provider is required.'))
    return window.workbench.testProviderConnection({ provider, ...(draft === undefined ? {} : { draft }) })
  }, [provider])
  return { catalog, refresh, preview, testConnection }
}
