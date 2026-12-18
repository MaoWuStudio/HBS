// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react'
import type { ExtensionI18nCatalog, ExtensionsSnapshot, InstalledExtension, RetainedExtension } from '@shared/extensions/extensionContracts'
import { localizeInstalledExtension } from '@shared/extensions/extensionLocalization'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'

interface ExtensionRegistryValue {
  extensions: readonly InstalledExtension[]
  retained: readonly RetainedExtension[]
  loading: boolean
  error: string | null
  unavailableInstallations: number
  subscribed: boolean
  refresh: () => Promise<void>
}
const empty: ExtensionRegistryValue = {
  extensions: [],
  retained: [],
  loading: false,
  error: null,
  unavailableInstallations: 0,
  subscribed: false,
  refresh: async () => {},
}
const RegistryContext = createContext(empty)

function sanitizeExtensionI18n(rawI18n: unknown): ExtensionI18nCatalog | undefined {
  if (!rawI18n || typeof rawI18n !== 'object' || Array.isArray(rawI18n)) return undefined
  const sanitized: Record<string, Record<string, string>> = {}
  let hasLocale = false
  for (const [localeKey, bundle] of Object.entries(rawI18n as Record<string, unknown>)) {
    if (
      !localeKey
      || localeKey === '__proto__'
      || localeKey === 'constructor'
      || localeKey === 'prototype'
      || !bundle
      || typeof bundle !== 'object'
      || Array.isArray(bundle)
    ) {
      continue
    }
    const cleanBundle: Record<string, string> = {}
    let hasMessage = false
    for (const [msgKey, msgVal] of Object.entries(bundle as Record<string, unknown>)) {
      if (msgKey === '__proto__' || msgKey === 'constructor' || msgKey === 'prototype') continue
      if (typeof msgVal === 'string') {
        cleanBundle[msgKey] = msgVal
        hasMessage = true
      }
    }
    if (hasMessage) {
      sanitized[localeKey] = cleanBundle
      hasLocale = true
    }
  }
  return hasLocale ? sanitized : undefined
}

export function ExtensionRegistryProvider({ children }: PropsWithChildren) {
  const { locale } = useI18n()
  const [rawExtensions, setExtensions] = useState<readonly InstalledExtension[]>([])
  const extensions = useMemo(
    () =>
      rawExtensions.map((extension) => {
        const rawCatalog = (extension as { i18n?: unknown }).i18n
        const cleanI18n = sanitizeExtensionI18n(rawCatalog)
        const safeExtension: InstalledExtension = {
          ...extension,
          i18n: cleanI18n,
        }
        try {
          return localizeInstalledExtension(safeExtension, locale)
        } catch {
          return { ...extension, i18n: undefined }
        }
      }),
    [rawExtensions, locale],
  )
  const [retained, setRetained] = useState<readonly RetainedExtension[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [unavailableInstallations, setUnavailableInstallations] = useState(0)
  const generation = useRef(0)
  useEffect(() => {
    if (loading || error) return
    const state = useWorkbenchStore.getState()
    for (const [surface, view] of Object.entries(state.workbenchPanel.extensionViews ?? {})) {
      if (!extensions.some((extension) => extension.id === view.extensionId && extension.enabled && extension.contributes.apps.some((app) => app.id === view.appId))) {
        state.closeWorkbenchSurface(surface as `extension:${string}`)
      }
    }
  }, [extensions, loading, error])
  const refresh = useCallback(async () => {
    const epoch = ++generation.current
    const host = window.workbench
    if (!host?.extensionsList) { setLoading(false); return }
    try {
      const result = await host.extensionsList()
      if (epoch !== generation.current) return
      if (result.ok) {
        setExtensions(result.value.extensions); setRetained(result.value.retained ?? [])
        setUnavailableInstallations(result.value.unavailableInstallations ?? 0); setError(null)
      }
      else setError(result.error.message)
    } catch { if (epoch === generation.current) setError('无法读取已安装扩展，请重试。') }
    finally { if (epoch === generation.current) setLoading(false) }
  }, [])
  useEffect(() => {
    const onSnapshot = (snapshot: ExtensionsSnapshot) => {
      generation.current += 1
      setExtensions(snapshot.extensions); setRetained(snapshot.retained ?? [])
      setUnavailableInstallations(snapshot.unavailableInstallations ?? 0); setLoading(false); setError(null)
    }
    const unsubscribe = window.workbench?.onExtensionsChanged?.(onSnapshot)
    const releaseNotice = window.workbench?.onExtensionsNotice?.(notice => useWorkbenchStore.getState().addToast(notice))
    void refresh()
    return () => { generation.current += 1; unsubscribe?.(); releaseNotice?.() }
  }, [refresh])
  return <RegistryContext.Provider value={{ extensions, retained, loading, error, unavailableInstallations, subscribed: true, refresh }}>{children}</RegistryContext.Provider>
}

export function useInstalledExtensions() { return useContext(RegistryContext) }

export function extensionAppPath(extensionId: string, appId: string) {
  return `/apps/${encodeURIComponent(extensionId)}/${encodeURIComponent(appId)}`
}

export function resolveExtensionIconUrl(
  extension: Pick<InstalledExtension, 'iconUrl' | 'iconDarkUrl'> | null | undefined,
  isDark: boolean,
): string | undefined {
  if (!extension) return undefined
  return isDark && extension.iconDarkUrl ? extension.iconDarkUrl : extension.iconUrl
}
