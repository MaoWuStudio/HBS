// SPDX-License-Identifier: MPL-2.0
import { useCallback } from 'react'
import { PERMISSION_UI_MESSAGES } from '@shared/i18n/catalogs/permissionUiMessages'
import { translateDeferredSourceText } from '@shared/i18n/sourceText'
import { useI18n } from './I18nProvider'
import { usePrototypeText, type PrototypeText } from './usePrototypeText'

const sources = new Map<string, readonly [string, string]>(Object.values(PERMISSION_UI_MESSAGES).map(pair => [pair[1], pair]))

/** Feature copy follows the same locale and source-text contract without entering the initial Chat bundle. */
export function usePermissionUiText(additional?: ReadonlyMap<string, readonly [string, string]>): PrototypeText {
  const { locale, runtimeLocale, t } = useI18n()
  const activeLocale = runtimeLocale ?? locale
  const common = usePrototypeText()
  return useCallback((source, params) => {
    const pair = additional?.get(source) ?? sources.get(source)
    if (!pair) return common(source, params)
    return translateDeferredSourceText(activeLocale, pair[1], pair[0], t, params)
  }, [activeLocale, additional, common, t])
}
