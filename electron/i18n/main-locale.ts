// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import { createTranslator, detectAppLocale, ensureLocaleMessagesLoaded, isAppLocale, type AppLocale } from '@shared/i18n/core'
import { loadLocalePreference } from '../services/config/config-store'

export function getMainLocale(): AppLocale {
  let locale: AppLocale = detectAppLocale(app.getPreferredSystemLanguages?.() ?? app.getLocale?.() ?? 'zh-CN')
  try {
    const preference = loadLocalePreference()
    if (isAppLocale(preference)) locale = preference
  } catch {
    // Fall back to OS locale when config is unreadable during early boot.
  }
  return locale
}

export function getMainTranslator() {
  const locale = getMainLocale()
  void ensureLocaleMessagesLoaded(locale).catch(() => {})
  return createTranslator(locale)
}
