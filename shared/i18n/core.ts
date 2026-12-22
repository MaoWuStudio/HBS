// SPDX-License-Identifier: MPL-2.0
import { EN_US_MESSAGES, type TranslationKey } from './catalogs/en-US'
import { ZH_CN_MESSAGES } from './catalogs/zh-CN'
import { isAppLocale, type AppLocale } from './localeContract'

export { isAppLocale, SUPPORTED_APP_LOCALES, type AppLocale } from './localeContract'

export type ExtensionLocalePreference = `ext:${string}:${string}`
export type RuntimeLocale = AppLocale | ExtensionLocalePreference
export type LocalePreference = 'system' | AppLocale | ExtensionLocalePreference

type TranslationParams = Record<string, string | number>
type PartialCatalog = Readonly<Record<string, string | undefined>>
type SourceOverrides = Readonly<Record<string, string>>

export interface RegisteredExtensionLanguagePack {
  readonly preference: ExtensionLocalePreference
  readonly extensionId: string
  readonly packId: string
  readonly label: string
  readonly fallbackLocale: AppLocale
  readonly messages: PartialCatalog
  readonly sourceOverrides?: SourceOverrides
  readonly pluginMessages?: Readonly<Record<string, Readonly<Record<string, string>>>>
}

interface LoadedLocaleBundle {
  readonly messages: PartialCatalog
  readonly sourceOverrides?: SourceOverrides
}

const EXTENSION_LOCALE_PREF_RE = /^ext:([A-Za-z0-9_-]+):([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*)$/u

const MESSAGES: Partial<Record<AppLocale, PartialCatalog>> = {
  'en-US': EN_US_MESSAGES,
  'zh-CN': ZH_CN_MESSAGES,
}

const SOURCE_OVERRIDES = new Map<AppLocale, SourceOverrides>()
const EXTENSION_PACKS = new Map<ExtensionLocalePreference, RegisteredExtensionLanguagePack>()
let activeExtensionPreference: ExtensionLocalePreference | null = null
const pendingLoads = new Map<AppLocale, Promise<void>>()
const loadListeners = new Set<(locale: RuntimeLocale) => void>()

export type { TranslationKey, TranslationParams }

export function isExtensionLocalePreference(value: unknown): value is ExtensionLocalePreference {
  return typeof value === 'string' && EXTENSION_LOCALE_PREF_RE.test(value)
}

export function formatExtensionLocalePreference(
  extensionId: string,
  packId: string,
): ExtensionLocalePreference {
  return `ext:${extensionId}:${packId}`
}

export function parseExtensionLocalePreference(
  value: unknown,
): { readonly extensionId: string; readonly packId: string } | null {
  if (typeof value !== 'string') return null
  const match = EXTENSION_LOCALE_PREF_RE.exec(value)
  if (!match) return null
  return { extensionId: match[1]!, packId: match[2]! }
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || isAppLocale(value) || isExtensionLocalePreference(value)
}

export function normalizeLocalePreference(
  raw: unknown,
  fallback: LocalePreference = 'system',
): LocalePreference {
  return isLocalePreference(raw) ? raw : fallback
}

export function resolveBaseAppLocale(locale: RuntimeLocale): AppLocale {
  if (isAppLocale(locale)) return locale
  const pack = EXTENSION_PACKS.get(locale)
  if (pack) return pack.fallbackLocale
  const parsed = parseExtensionLocalePreference(locale)
  if (parsed) {
    const inferred = normalizeLocale(parsed.packId)
    if (inferred) return inferred
    if (/^(?:yue|wuu)/iu.test(parsed.packId)) return 'zh-CN'
  }
  return 'en-US'
}

export function isChineseLocale(locale: RuntimeLocale): boolean {
  if (isExtensionLocalePreference(locale)) {
    const parsed = parseExtensionLocalePreference(locale)
    if (parsed && /^(?:zh|yue|wuu)(?:-|$)/iu.test(parsed.packId)) return true
    return isChineseLocale(resolveBaseAppLocale(locale))
  }
  return locale === 'zh-CN' || locale === 'zh-TW'
}

export function resolveLocaleFallbackChain(locale: RuntimeLocale): readonly AppLocale[] {
  const base = resolveBaseAppLocale(locale)
  if (base === 'zh-TW') return ['zh-TW', 'zh-CN', 'en-US']
  if (base === 'zh-CN') return ['zh-CN', 'en-US']
  if (base === 'en-US') return ['en-US']
  return [base, 'en-US']
}

export function pickByLocale<T>(
  locale: RuntimeLocale,
  table: Readonly<{ 'en-US': T; 'zh-CN': T } & Partial<Record<AppLocale, T>>>,
): T {
  for (const candidate of resolveLocaleFallbackChain(locale)) {
    const entry = table[candidate]
    if (entry !== undefined) return entry
  }
  return table['en-US']
}

export function normalizeLocale(input?: string | null): AppLocale | null {
  if (!input) return null

  const cleaned = input.trim().replaceAll('_', '-').split('.')[0]?.toLowerCase() ?? ''
  if (!cleaned) return null

  const subtags = cleaned.split('-').filter(Boolean)
  const primary = subtags[0]
  if (!primary) return null

  if (primary === 'zh') {
    const isTraditional = subtags.some(
      (tag) => tag === 'hant' || tag === 'tw' || tag === 'hk' || tag === 'mo',
    )
    return isTraditional ? 'zh-TW' : 'zh-CN'
  }
  if (primary === 'en') return 'en-US'
  if (primary === 'ja') return 'ja-JP'
  if (primary === 'ko') return 'ko-KR'
  if (primary === 'fr') return 'fr-FR'
  if (primary === 'de') return 'de-DE'
  if (primary === 'es') return 'es-ES'
  if (primary === 'ru') return 'ru-RU'
  if (primary === 'pt') return 'pt-BR'
  if (primary === 'it') return 'it-IT'
  return null
}

export function detectAppLocale(input?: readonly string[] | string | null): AppLocale {
  if (Array.isArray(input)) {
    for (const candidate of input) {
      const normalized = normalizeLocale(candidate)
      if (normalized) {
        return normalized
      }
    }
    return 'en-US'
  }

  return normalizeLocale(typeof input === 'string' ? input : null) ?? 'en-US'
}

export function isLocaleMessagesLoaded(locale: RuntimeLocale): boolean {
  if (isExtensionLocalePreference(locale)) {
    const pack = EXTENSION_PACKS.get(locale)
    return Boolean(pack && MESSAGES[pack.fallbackLocale] !== undefined)
  }
  return MESSAGES[locale] !== undefined
}

export function registerLocaleSourceOverrides(
  locale: AppLocale,
  overrides: SourceOverrides,
): void {
  const existing = SOURCE_OVERRIDES.get(locale)
  SOURCE_OVERRIDES.set(locale, existing ? { ...existing, ...overrides } : overrides)
}

export function getLocaleSourceOverride(locale: RuntimeLocale, source: string): string | undefined {
  if (isExtensionLocalePreference(locale)) {
    const pack = EXTENSION_PACKS.get(locale)
    const extOverride = pack?.sourceOverrides?.[source]
    if (extOverride !== undefined) return extOverride
    return SOURCE_OVERRIDES.get(pack?.fallbackLocale ?? resolveBaseAppLocale(locale))?.[source]
  }
  return SOURCE_OVERRIDES.get(locale)?.[source]
}

export function registerExtensionLanguagePack(pack: RegisteredExtensionLanguagePack): void {
  EXTENSION_PACKS.set(pack.preference, pack)
  for (const listener of loadListeners) listener(pack.preference)
}

export function unregisterExtensionLanguagePack(preference: ExtensionLocalePreference): void {
  const existed = EXTENSION_PACKS.delete(preference)
  if (activeExtensionPreference === preference) {
    activeExtensionPreference = null
  }
  if (existed) {
    for (const listener of loadListeners) listener(preference)
  }
}

export function getExtensionLanguagePack(
  preference: ExtensionLocalePreference,
): RegisteredExtensionLanguagePack | undefined {
  return EXTENSION_PACKS.get(preference)
}

export function setActiveExtensionLocalePreference(
  preference: ExtensionLocalePreference | null,
): void {
  activeExtensionPreference = preference
}

export function getActiveExtensionPluginMessages(
  packageId?: string | null,
): Readonly<Record<string, string>> | null {
  if (!activeExtensionPreference || !packageId) return null
  const pack = EXTENSION_PACKS.get(activeExtensionPreference)
  if (!pack?.pluginMessages) return null
  const shortSlug = packageId.startsWith('hbs.') ? packageId.slice('hbs.'.length) : packageId
  return pack.pluginMessages[shortSlug] ?? pack.pluginMessages[packageId] ?? null
}

export function registerLocaleMessages(
  locale: AppLocale,
  messages: PartialCatalog,
  sourceOverrides?: SourceOverrides,
): void {
  MESSAGES[locale] = messages
  if (sourceOverrides) {
    registerLocaleSourceOverrides(locale, sourceOverrides)
  }
  for (const listener of loadListeners) listener(locale)
}

export function subscribeLocaleMessagesLoaded(listener: (locale: RuntimeLocale) => void): () => void {
  loadListeners.add(listener)
  return () => {
    loadListeners.delete(listener)
  }
}

async function importLocaleCatalog(locale: AppLocale): Promise<LoadedLocaleBundle> {
  switch (locale) {
    case 'en-US':
      return { messages: EN_US_MESSAGES }
    case 'zh-CN':
      return { messages: ZH_CN_MESSAGES }
    case 'zh-TW': {
      const mod = await import('./catalogs/zh-TW')
      return { messages: mod.ZH_TW_MESSAGES, sourceOverrides: mod.ZH_TW_SOURCE_OVERRIDES }
    }
    case 'ja-JP': {
      const mod = await import('./catalogs/ja-JP')
      return { messages: mod.JA_JP_MESSAGES, sourceOverrides: mod.JA_JP_SOURCE_OVERRIDES }
    }
    case 'ko-KR': {
      const mod = await import('./catalogs/ko-KR')
      return { messages: mod.KO_KR_MESSAGES, sourceOverrides: mod.KO_KR_SOURCE_OVERRIDES }
    }
    case 'fr-FR': {
      const mod = await import('./catalogs/fr-FR')
      return { messages: mod.FR_FR_MESSAGES, sourceOverrides: mod.FR_FR_SOURCE_OVERRIDES }
    }
    case 'de-DE': {
      const mod = await import('./catalogs/de-DE')
      return { messages: mod.DE_DE_MESSAGES, sourceOverrides: mod.DE_DE_SOURCE_OVERRIDES }
    }
    case 'es-ES': {
      const mod = await import('./catalogs/es-ES')
      return { messages: mod.ES_ES_MESSAGES, sourceOverrides: mod.ES_ES_SOURCE_OVERRIDES }
    }
    case 'ru-RU': {
      const mod = await import('./catalogs/ru-RU')
      return { messages: mod.RU_RU_MESSAGES, sourceOverrides: mod.RU_RU_SOURCE_OVERRIDES }
    }
    case 'pt-BR': {
      const mod = await import('./catalogs/pt-BR')
      return { messages: mod.PT_BR_MESSAGES, sourceOverrides: mod.PT_BR_SOURCE_OVERRIDES }
    }
    case 'it-IT': {
      const mod = await import('./catalogs/it-IT')
      return { messages: mod.IT_IT_MESSAGES, sourceOverrides: mod.IT_IT_SOURCE_OVERRIDES }
    }
  }
}

export function ensureLocaleMessagesLoaded(locale: RuntimeLocale): Promise<void> {
  const target = resolveBaseAppLocale(locale)
  if (MESSAGES[target] !== undefined) return Promise.resolve()
  const existing = pendingLoads.get(target)
  if (existing) return existing

  const task = Promise.all([importLocaleCatalog(target), import('./catalogs/mediaCaptureMessages')])
    .then(([bundle, { MEDIA_CAPTURE_MESSAGES }]) => {
      registerLocaleMessages(target, { ...bundle.messages, ...(target === 'zh-CN' || target === 'en-US' ? {} : MEDIA_CAPTURE_MESSAGES[target]) }, bundle.sourceOverrides)
    })
    .finally(() => {
      pendingLoads.delete(target)
    })
  pendingLoads.set(target, task)
  return task
}

export function interpolateTranslation(template: string, params?: TranslationParams): string {
  if (!params) return template
  return Object.entries(params).reduce((result, [paramKey, value]) => {
    return result.replaceAll(`{{${paramKey}}}`, String(value))
  }, template)
}

export function translate(
  locale: RuntimeLocale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  let template: string | undefined
  if (isExtensionLocalePreference(locale)) {
    template = EXTENSION_PACKS.get(locale)?.messages[key]
  }
  if (template === undefined) {
    for (const candidate of resolveLocaleFallbackChain(locale)) {
      const found = MESSAGES[candidate]?.[key]
      if (found !== undefined) {
        template = found
        break
      }
    }
  }
  return interpolateTranslation(template ?? key, params)
}

export function createTranslator(locale: RuntimeLocale) {
  return (key: TranslationKey, params?: TranslationParams) => translate(locale, key, params)
}
