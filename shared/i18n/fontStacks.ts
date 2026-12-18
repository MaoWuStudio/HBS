// SPDX-License-Identifier: MPL-2.0
import { isAppLocale, normalizeLocale, type AppLocale } from './core'

const EMOJI_AND_SYMBOL_FALLBACK = "'Segoe UI Emoji', 'Segoe UI Symbol', 'Apple Color Emoji', 'Apple Symbols', 'Noto Color Emoji'"

const UI_FALLBACK_BY_LOCALE: Readonly<Record<AppLocale, string>> = {
  'zh-CN': `'Inter', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', -apple-system, BlinkMacSystemFont, ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'zh-TW': `'Inter', 'Segoe UI', 'PingFang TC', 'Microsoft JhengHei UI', 'Microsoft JhengHei', -apple-system, BlinkMacSystemFont, ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'ja-JP': `'Inter', 'Segoe UI', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Yu Gothic UI', 'Meiryo', -apple-system, BlinkMacSystemFont, ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'ko-KR': `'Inter', 'Segoe UI', 'Apple SD Gothic Neo', 'Malgun Gothic', -apple-system, BlinkMacSystemFont, ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'en-US': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'fr-FR': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'de-DE': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'es-ES': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'ru-RU': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'pt-BR': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
  'it-IT': `'Inter', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', 'Yu Gothic UI', 'Malgun Gothic', ${EMOJI_AND_SYMBOL_FALLBACK}, sans-serif`,
}

const MONO_CJK_BY_LOCALE: Readonly<Record<AppLocale, string>> = {
  'zh-CN': "'PingFang SC', 'Microsoft YaHei UI'",
  'zh-TW': "'PingFang TC', 'Microsoft JhengHei UI'",
  'ja-JP': "'Hiragino Sans', 'Yu Gothic UI'",
  'ko-KR': "'Apple SD Gothic Neo', 'Malgun Gothic'",
  'en-US': "'PingFang SC', 'Microsoft YaHei UI'",
  'fr-FR': "'PingFang SC', 'Microsoft YaHei UI'",
  'de-DE': "'PingFang SC', 'Microsoft YaHei UI'",
  'es-ES': "'PingFang SC', 'Microsoft YaHei UI'",
  'ru-RU': "'PingFang SC', 'Microsoft YaHei UI'",
  'pt-BR': "'PingFang SC', 'Microsoft YaHei UI'",
  'it-IT': "'PingFang SC', 'Microsoft YaHei UI'",
}

function resolveFontLocale(localeOrTag: string = 'zh-CN'): AppLocale {
  if (isAppLocale(localeOrTag)) return localeOrTag
  const normalized = normalizeLocale(localeOrTag)
  if (normalized) return normalized
  if (/^yue(?:-|$)/iu.test(localeOrTag.trim())) return 'zh-TW'
  if (/^wuu(?:-|$)/iu.test(localeOrTag.trim())) return 'zh-CN'
  return 'en-US'
}

export function resolveUiFontFallbackStack(localeOrTag: string = 'zh-CN'): string {
  const resolved = resolveFontLocale(localeOrTag)
  return UI_FALLBACK_BY_LOCALE[resolved]
}

export function resolveMonoFontFallbackStack(localeOrTag: string = 'zh-CN'): string {
  const resolved = resolveFontLocale(localeOrTag)
  const cjk = MONO_CJK_BY_LOCALE[resolved]
  return `'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Consolas', ${cjk}, ${EMOJI_AND_SYMBOL_FALLBACK}, monospace`
}
