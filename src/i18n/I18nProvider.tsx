// SPDX-License-Identifier: MPL-2.0
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import {
  createTranslator,
  detectAppLocale,
  ensureLocaleMessagesLoaded,
  getExtensionLanguagePack,
  isExtensionLocalePreference,
  isLocaleMessagesLoaded,
  isLocalePreference,
  parseExtensionLocalePreference,
  registerExtensionLanguagePack,
  resolveBaseAppLocale,
  setActiveExtensionLocalePreference,
  subscribeLocaleMessagesLoaded,
  unregisterExtensionLanguagePack,
  type AppLocale,
  type LocalePreference,
  type RuntimeLocale,
  type TranslationKey,
  type TranslationParams,
} from '@shared/i18n/core'
import { translateSourceText } from '@shared/i18n/sourceText'

interface I18nContextValue {
  locale: AppLocale
  runtimeLocale: RuntimeLocale
  systemLocale: AppLocale
  languageTag: string
  localePreference: LocalePreference
  setLocalePreference: (localePreference: LocalePreference) => Promise<void>
  t: (key: TranslationKey, params?: TranslationParams) => string
}

const FALLBACK_LOCALE: AppLocale = 'zh-CN'
let activeRuntimeLocale: RuntimeLocale = FALLBACK_LOCALE

export function getActiveRuntimeLocale(): RuntimeLocale {
  if (typeof document !== 'undefined' && document.documentElement?.lang) {
    return activeRuntimeLocale === FALLBACK_LOCALE
      ? detectAppLocale(document.documentElement.lang)
      : activeRuntimeLocale
  }
  return activeRuntimeLocale
}

export function translateActiveUiText(source: string, params?: TranslationParams): string {
  const locale = getActiveRuntimeLocale()
  return translateSourceText(source, createTranslator(locale), params, locale)
}

const FALLBACK_I18N_CONTEXT: I18nContextValue = {
  locale: FALLBACK_LOCALE,
  runtimeLocale: FALLBACK_LOCALE,
  systemLocale: FALLBACK_LOCALE,
  languageTag: FALLBACK_LOCALE,
  localePreference: 'system',
  setLocalePreference: async () => undefined,
  t: createTranslator(FALLBACK_LOCALE),
}

const I18nContext = createContext<I18nContextValue>(FALLBACK_I18N_CONTEXT)

function detectRendererLocale(preferredSystemLanguages?: readonly string[] | null): AppLocale {
  if (Array.isArray(preferredSystemLanguages) && preferredSystemLanguages.length > 0) {
    return detectAppLocale(preferredSystemLanguages)
  }

  if (typeof navigator === 'undefined') {
    return 'en-US'
  }

  if (navigator.languages?.length) {
    return detectAppLocale(navigator.languages)
  }

  return detectAppLocale(navigator.language)
}

export function I18nProvider({ children }: PropsWithChildren) {
  const [localePreference, setLocalePreferenceState] = useState<LocalePreference>('system')
  const [hostSystemLanguages, setHostSystemLanguages] = useState<readonly string[] | null>(null)
  const [installedExtensions, setInstalledExtensions] = useState<readonly InstalledExtension[] | null>(null)
  const [catalogEpoch, setCatalogEpoch] = useState(0)
  const revision = useRef(0)

  useEffect(() => {
    let disposed = false
    const requestedRevision = revision.current

    window.workbench?.getSystemLanguages?.()
      .then((languages) => {
        if (disposed || !Array.isArray(languages)) return
        const normalized = languages.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        if (normalized.length > 0) {
          setHostSystemLanguages(normalized)
        }
      })
      .catch(() => {})

    window.workbench?.getLocalePreference?.()
      .then((preference) => {
        if (!disposed && revision.current === requestedRevision && isLocalePreference(preference)) {
          setLocalePreferenceState(preference)
        }
      })
      .catch(() => {})

    window.workbench?.extensionsList?.()
      .then((result) => {
        if (!disposed && result.ok) {
          setInstalledExtensions(result.value.extensions)
        }
      })
      .catch(() => {})

    const stopSettings = window.workbench?.onSettingsChanged?.((event) => {
      const next = event.values.localePreference
      if (!isLocalePreference(next)) return
      revision.current += 1
      setLocalePreferenceState(next)
    })

    const stopExtensions = window.workbench?.onExtensionsChanged?.((snapshot) => {
      if (!disposed) {
        setInstalledExtensions(snapshot.extensions)
      }
    })

    const unsubscribeCatalog = subscribeLocaleMessagesLoaded(() => {
      if (!disposed) setCatalogEpoch((value) => value + 1)
    })

    return () => {
      disposed = true
      stopSettings?.()
      stopExtensions?.()
      unsubscribeCatalog()
    }
  }, [])

  const parsedExtensionPref = useMemo(
    () => parseExtensionLocalePreference(localePreference),
    [localePreference],
  )
  const enabledExtensionPackMeta = useMemo(() => {
    if (!parsedExtensionPref || installedExtensions === null) return null
    const owner = installedExtensions.find(
      (ext) => ext.id === parsedExtensionPref.extensionId && ext.enabled,
    )
    if (!owner) return null
    const pack = owner.contributes.languagePacks?.find(
      (entry) => entry.id === parsedExtensionPref.packId,
    )
    return pack ? { extensionId: owner.id, pack } : null
  }, [installedExtensions, parsedExtensionPref])

  useEffect(() => {
    if (!isExtensionLocalePreference(localePreference)) return
    if (installedExtensions !== null && !enabledExtensionPackMeta) {
      unregisterExtensionLanguagePack(localePreference)
      return
    }
    if (!enabledExtensionPackMeta) return

    let cancelled = false
    const pref = localePreference
    const { extensionId, pack } = enabledExtensionPackMeta
    void (async () => {
      const response = await window.workbench?.extensionsReadLanguagePack?.({
        extensionId,
        packId: pack.id,
      })
      if (cancelled || !response?.ok) return
      const loaded = response.value
      await ensureLocaleMessagesLoaded(loaded.fallbackLocale).catch(() => {})
      if (cancelled) return
      registerExtensionLanguagePack({
        preference: pref,
        extensionId: loaded.extensionId,
        packId: loaded.packId,
        label: loaded.label,
        fallbackLocale: loaded.fallbackLocale,
        messages: loaded.messages,
        sourceOverrides: loaded.sourceOverrides,
        pluginMessages: loaded.pluginMessages,
      })
    })()

    return () => {
      cancelled = true
    }
  }, [enabledExtensionPackMeta, installedExtensions, localePreference])

  void catalogEpoch
  const activeExtPack = isExtensionLocalePreference(localePreference)
    && (installedExtensions === null || enabledExtensionPackMeta !== null)
    ? getExtensionLanguagePack(localePreference)
    : undefined

  const systemLocale: AppLocale = useMemo(
    () => detectRendererLocale(hostSystemLanguages),
    [hostSystemLanguages],
  )

  const runtimeLocale: RuntimeLocale = localePreference === 'system'
    ? systemLocale
    : isExtensionLocalePreference(localePreference)
      ? activeExtPack
        ? localePreference
        : enabledExtensionPackMeta?.pack.fallbackLocale ?? systemLocale
      : localePreference

  const locale: AppLocale = resolveBaseAppLocale(runtimeLocale)
  const languageTag = activeExtPack ? activeExtPack.packId : locale

  useLayoutEffect(() => {
    activeRuntimeLocale = runtimeLocale
    setActiveExtensionLocalePreference(activeExtPack ? activeExtPack.preference : null)
    if (typeof document !== 'undefined') {
      document.documentElement.lang = languageTag
    }
  }, [activeExtPack, languageTag, runtimeLocale])

  useEffect(() => {
    if (!isLocaleMessagesLoaded(locale)) {
      void ensureLocaleMessagesLoaded(locale).catch(() => {})
    }
  }, [locale])

  const value = useMemo<I18nContextValue>(() => {
    void catalogEpoch
    return {
      locale,
      runtimeLocale,
      systemLocale,
      languageTag,
      localePreference,
      setLocalePreference: async (nextPreference) => {
        const pendingRevision = ++revision.current
        if (isExtensionLocalePreference(nextPreference)) {
          const parsed = parseExtensionLocalePreference(nextPreference)
          if (parsed) {
            const response = await window.workbench?.extensionsReadLanguagePack?.({
              extensionId: parsed.extensionId,
              packId: parsed.packId,
            }).catch(() => undefined)
            if (response?.ok) {
              await ensureLocaleMessagesLoaded(response.value.fallbackLocale).catch(() => {})
              registerExtensionLanguagePack({
                preference: nextPreference,
                extensionId: response.value.extensionId,
                packId: response.value.packId,
                label: response.value.label,
                fallbackLocale: response.value.fallbackLocale,
                messages: response.value.messages,
                sourceOverrides: response.value.sourceOverrides,
                pluginMessages: response.value.pluginMessages,
              })
            }
          }
        } else {
          const targetLocale = nextPreference === 'system' ? systemLocale : nextPreference
          if (!isLocaleMessagesLoaded(targetLocale)) {
            await ensureLocaleMessagesLoaded(targetLocale).catch(() => {})
          }
        }
        if (revision.current !== pendingRevision) return
        setLocalePreferenceState(nextPreference)
        try {
          await window.workbench?.setLocalePreference?.(nextPreference)
        } catch {
          if (revision.current === pendingRevision) setLocalePreferenceState(localePreference)
        }
      },
      t: createTranslator(runtimeLocale),
    }
  }, [catalogEpoch, languageTag, locale, localePreference, runtimeLocale, systemLocale])

  return (
    <I18nContext.Provider value={value}>
      {children}
    </I18nContext.Provider>
  )
}

export function useI18n() {
  return useContext(I18nContext)
}
