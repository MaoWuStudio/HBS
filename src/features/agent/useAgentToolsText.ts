// SPDX-License-Identifier: MPL-2.0
import { AGENT_TOOLS_ENGLISH } from '@shared/i18n/catalogs/agentToolsMessages'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { useCallback } from 'react'

export function useAgentToolsText(): PrototypeText {
  const { locale, runtimeLocale, t } = useI18n()
  const activeLocale = runtimeLocale ?? locale
  const fallback = usePrototypeText()
  return useCallback((source, params) => {
    const enFallback = AGENT_TOOLS_ENGLISH[source]
    if (enFallback !== undefined) {
      return translateDeferredSourceText(activeLocale, source, enFallback, t, params)
    }
    return fallback(source, params)
  }, [activeLocale, fallback, t])
}
