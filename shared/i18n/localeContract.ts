// SPDX-License-Identifier: MPL-2.0
export const SUPPORTED_APP_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ru-RU',
  'pt-BR',
  'it-IT',
] as const

export type AppLocale = (typeof SUPPORTED_APP_LOCALES)[number]

const SUPPORTED_LOCALE_SET = new Set<string>(SUPPORTED_APP_LOCALES)

export function isAppLocale(value: unknown): value is AppLocale {
  return typeof value === 'string' && SUPPORTED_LOCALE_SET.has(value)
}

export const EXTENSION_LOCALE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u
