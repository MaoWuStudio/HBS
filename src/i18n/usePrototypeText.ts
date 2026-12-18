// SPDX-License-Identifier: MPL-2.0
import { useCallback } from 'react'
import type { TranslationParams } from '@shared/i18n/core'
import { translateSourceText } from '@shared/i18n/sourceText'
import { useI18n } from './I18nProvider'

export type PrototypeText = (sourceUiLiteral: string, params?: TranslationParams) => string

/** Call only for authored UI copy. User names, files, messages and document bodies pass through unchanged. */
export function usePrototypeText(): PrototypeText {
  const { locale, runtimeLocale, t } = useI18n()
  const activeLocale = runtimeLocale ?? locale
  return useCallback((source, params) => translateSourceText(source, t, params, activeLocale), [activeLocale, t])
}
