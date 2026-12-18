// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { MANUAL_HOME_PATH, type ManualCatalog } from '@shared/links/appResources'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'

export function manualRoute(path = MANUAL_HOME_PATH, anchor?: string) {
  return '/help?path=' + encodeURIComponent(path) + (anchor ? '#' + encodeURIComponent(anchor) : '')
}

export function dockManual(path: string, anchor?: string) {
  useWorkbenchStore.getState().openWorkbenchSurface('help', { path, anchor, placement: 'docked' })
}

let cached: { owner: typeof window.workbench.listManualCatalog; key: string; result: Promise<ManualCatalog> } | undefined
export function useManualCatalog(enabled = true) {
  const { locale } = useI18n()
  const { extensions } = useInstalledExtensions()
  const docsFingerprint = (extensions ?? [])
    .filter(ext => ext.enabled && ext.contributes.docs?.length)
    .map(ext => `${ext.id}@${ext.generation ?? 0}:${ext.contributes.docs!.length}`)
    .sort()
    .join('|')
  const cacheKey = `${locale}::${docsFingerprint}`
  const [catalog, setCatalog] = useState<ManualCatalog>()
  const [error, setError] = useState('')
  useEffect(() => {
    const owner = window.workbench?.listManualCatalog
    if (!enabled || !owner) return
    let current = true
    if (cached?.owner !== owner || cached.key !== cacheKey) {
      cached = { owner, key: cacheKey, result: owner(locale) }
    }
    const request = cached
    void request.result.then(value => {
      if (value.unavailablePaths?.length && cached === request) cached = undefined
      if (current) { setCatalog(value); setError('') }
    }, reason => {
      if (cached === request) cached = undefined
      if (current) setError(String(reason))
    })
    return () => { current = false }
  }, [cacheKey, enabled, locale])
  return { catalog, error }
}
