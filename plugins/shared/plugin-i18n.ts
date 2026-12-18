// SPDX-License-Identifier: MPL-2.0

export type PluginLocale =
  | 'zh-CN'
  | 'zh-TW'
  | 'en-US'
  | 'ja-JP'
  | 'ko-KR'
  | 'fr-FR'
  | 'de-DE'
  | 'es-ES'
  | 'ru-RU'
  | 'pt-BR'
  | 'it-IT'

export const SUPPORTED_PLUGIN_LOCALES: readonly PluginLocale[] = [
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
]

export function resolvePluginLocale(rawLanguage?: string | null): PluginLocale {
  const normalized = (rawLanguage ?? '').trim().replace(/_/g, '-').toLowerCase()
  if (!normalized) return 'zh-CN'
  if (
    normalized === 'zh-tw'
    || normalized === 'zh-hk'
    || normalized === 'zh-mo'
    || normalized.startsWith('zh-hant')
  ) {
    return 'zh-TW'
  }
  if (normalized === 'zh' || normalized.startsWith('zh-')) return 'zh-CN'
  if (normalized === 'ja' || normalized.startsWith('ja-')) return 'ja-JP'
  if (normalized === 'ko' || normalized.startsWith('ko-')) return 'ko-KR'
  if (normalized === 'fr' || normalized.startsWith('fr-')) return 'fr-FR'
  if (normalized === 'de' || normalized.startsWith('de-')) return 'de-DE'
  if (normalized === 'es' || normalized.startsWith('es-')) return 'es-ES'
  if (normalized === 'ru' || normalized.startsWith('ru-')) return 'ru-RU'
  if (normalized === 'pt' || normalized.startsWith('pt-')) return 'pt-BR'
  if (normalized === 'it' || normalized.startsWith('it-')) return 'it-IT'
  return 'en-US'
}

type PluginLocaleLoader = (locale: PluginLocale) => Promise<Readonly<Record<string, string>> | null>

const loadedLocaleTables = new Map<PluginLocale, Readonly<Record<string, string>>>()
const inflightLocaleLoads = new Map<PluginLocale, Promise<void>>()
const localeListeners = new Set<() => void>()
let localeRevision = 0
let customLocaleLoader: PluginLocaleLoader | null = null
let hostEnvironmentOverride: { readonly language: string; readonly messages: Readonly<Record<string, string>> } | null = null

function notifyLocaleListeners(): void {
  localeRevision += 1
  for (const listener of localeListeners) {
    listener()
  }
}

function parsePlainStringRecord(value: unknown): Readonly<Record<string, string>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const table: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      table[key] = entry
    }
  }
  return table
}

export function isPluginLocaleLoaded(locale: PluginLocale): boolean {
  return locale === 'zh-CN' || locale === 'en-US' || loadedLocaleTables.has(locale)
}

export function getPluginLocaleRevision(): number {
  return localeRevision
}

export function subscribePluginLocale(listener: () => void): () => void {
  localeListeners.add(listener)
  return () => {
    localeListeners.delete(listener)
  }
}

export function registerPluginLocaleMessages(
  locale: PluginLocale,
  messages: Readonly<Record<string, string>>,
): void {
  loadedLocaleTables.set(locale, messages)
  notifyLocaleListeners()
}

export function clearPluginLocaleMessagesForTest(): void {
  loadedLocaleTables.clear()
  inflightLocaleLoads.clear()
  customLocaleLoader = null
  hostEnvironmentOverride = null
  notifyLocaleListeners()
}

export function applyPluginEnvironmentLanguageMessages(
  rawLanguage: unknown,
  rawMessages: unknown,
): void {
  const language = typeof rawLanguage === 'string' ? rawLanguage.trim() : ''
  const parsed = parsePlainStringRecord(rawMessages)
  if (language && parsed && Object.keys(parsed).length > 0) {
    hostEnvironmentOverride = { language, messages: parsed }
    notifyLocaleListeners()
    return
  }
  if (hostEnvironmentOverride !== null) {
    hostEnvironmentOverride = null
    notifyLocaleListeners()
  }
}

export function setPluginLocaleLoaderForTest(loader: PluginLocaleLoader | null): void {
  customLocaleLoader = loader
}

async function fetchDefaultPluginLocaleTable(
  locale: PluginLocale,
): Promise<Readonly<Record<string, string>> | null> {
  if (typeof document === 'undefined' || typeof globalThis.fetch !== 'function') return null
  const baseUri = document.baseURI || globalThis.location?.href || ''
  if (!baseUri.startsWith('hbs-extension:')) return null
  const response = await globalThis.fetch(new URL(`i18n/${locale}.json`, baseUri).toString())
  if (!response.ok) return null
  return parsePlainStringRecord(await response.json())
}

/**
 * Lazily loads `ui/i18n/<locale>.json` from the plugin's `hbs-extension:` package root on demand.
 * `zh-CN` and `en-US` stay zero-fetch; failures fall back cleanly without throwing.
 */
export function ensurePluginLocaleLoaded(locale: PluginLocale): Promise<void> {
  if (isPluginLocaleLoaded(locale)) return Promise.resolve()
  const existing = inflightLocaleLoads.get(locale)
  if (existing) return existing

  const pending = (async () => {
    try {
      const loader = customLocaleLoader ?? fetchDefaultPluginLocaleTable
      const table = await loader(locale)
      if (table) {
        registerPluginLocaleMessages(locale, table)
      }
    } catch {
      // Fault-isolated: fallback to English/source when a locale resource is unavailable.
    } finally {
      inflightLocaleLoads.delete(locale)
    }
  })()

  inflightLocaleLoads.set(locale, pending)
  return pending
}

export function translatePluginText(
  rawLanguage: string | null | undefined,
  source: string,
  englishMap: Readonly<Record<string, string>>,
  params?: Readonly<Record<string, string | number>>,
  extraLocaleMap?: Partial<Record<PluginLocale, Readonly<Record<string, string>>>>,
): string {
  let template: string
  const overrideValue = hostEnvironmentOverride?.messages[source]
  if (overrideValue !== undefined) {
    template = overrideValue
  } else {
    const locale = resolvePluginLocale(rawLanguage)
    if (locale === 'zh-CN') {
      template = source
    } else if (locale === 'en-US') {
      template = englishMap[source] ?? source
    } else {
      template =
        extraLocaleMap?.[locale]?.[source]
        ?? loadedLocaleTables.get(locale)?.[source]
        ?? (locale === 'zh-TW' ? source : englishMap[source])
        ?? source
    }
  }

  if (!params) return template
  return Object.entries(params).reduce(
    (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
    template,
  )
}
