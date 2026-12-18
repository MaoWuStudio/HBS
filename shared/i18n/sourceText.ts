// SPDX-License-Identifier: MPL-2.0
import { ZH_CN_MESSAGES } from './catalogs/zh-CN'
import {
  getLocaleSourceOverride,
  interpolateTranslation,
  isChineseLocale,
  registerLocaleSourceOverrides,
  type RuntimeLocale,
  type TranslationKey,
  type TranslationParams,
} from './core'

const sourceKeys = new Map<string, TranslationKey>()

export { registerLocaleSourceOverrides }

export function rebuildSourceTextLookup(): void {
  sourceKeys.clear()
  const entries = Object.entries(ZH_CN_MESSAGES) as Array<[TranslationKey, string]>
  for (const [key, source] of entries.sort(([left], [right]) => Number(right.startsWith('common.')) - Number(left.startsWith('common.')))) {
    if (typeof source === 'string' && source.length > 0 && !sourceKeys.has(source)) sourceKeys.set(source, key)
  }
}

rebuildSourceTextLookup()

/** Authored UI copy only; user names, files and message bodies must not be translated through this lookup. */
export function translateSourceText(
  source: string,
  translate: (key: TranslationKey, params?: TranslationParams) => string,
  params?: TranslationParams,
  locale?: RuntimeLocale,
): string {
  if (!source) return source
  if (locale) {
    const directOverride = getLocaleSourceOverride(locale, source)
    if (directOverride !== undefined) return interpolateTranslation(directOverride, params)
  }
  const key = sourceKeys.get(source)
  if (key) {
    const translated = translate(key, params)
    if (translated !== key) return translated
  }
  return interpolateTranslation(source, params)
}

/** Translates deferred UI copy that keeps its English/Chinese pair outside the startup Chat catalog. */
export function translateDeferredSourceText(
  locale: RuntimeLocale,
  zhSource: string,
  enFallback: string | undefined,
  translate: (key: TranslationKey, params?: TranslationParams) => string,
  params?: TranslationParams,
): string {
  if (!zhSource) return zhSource
  if (locale === 'zh-CN') return interpolateTranslation(zhSource, params)
  const directOverride = getLocaleSourceOverride(locale, zhSource)
  if (directOverride !== undefined) return interpolateTranslation(directOverride, params)
  const key = sourceKeys.get(zhSource)
  if (key) {
    const translated = translate(key, params)
    if (translated !== key) return translated
  }
  if (enFallback !== undefined && !isChineseLocale(locale)) {
    return interpolateTranslation(enFallback, params)
  }
  return interpolateTranslation(zhSource, params)
}
