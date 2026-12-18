// SPDX-License-Identifier: MPL-2.0
import { useCallback } from 'react'
import type { TranslationParams } from '@shared/i18n/core'
import { BROWSER_SERVICE_COPY } from '@shared/i18n/catalogs/browserServiceMessages'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'

const english = Object.fromEntries(Object.values(BROWSER_SERVICE_COPY).map(([source, translated]) => [source, translated]))
/** Loaded with Browser settings/attention, keeping feature copy outside the initial Chat closure. */
export function useBrowserServiceText() {
  const fallback = usePrototypeText(), { locale, runtimeLocale, t } = useI18n()
  const activeLocale = runtimeLocale ?? locale
  return useCallback((source: string, params?: TranslationParams) => {
    const enFallback = english[source]
    if (enFallback !== undefined) return translateDeferredSourceText(activeLocale, source, enFallback, t, params)
    return fallback(source, params)
  }, [activeLocale, fallback, t])
}
