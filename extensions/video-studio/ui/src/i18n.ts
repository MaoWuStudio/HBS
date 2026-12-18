// SPDX-License-Identifier: MPL-2.0
import { VIDEO_STUDIO_ENGLISH } from './translations.ts'

export type VideoStudioLocale =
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

export const SUPPORTED_VIDEO_STUDIO_LOCALES: readonly VideoStudioLocale[] = [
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

export function resolveVideoStudioLocale(rawLanguage?: string | null): VideoStudioLocale {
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

type LocaleLoader = (locale: VideoStudioLocale) => Promise<Readonly<Record<string, string>> | null>

let activeLocale: VideoStudioLocale = 'zh-CN'
let hostLanguageMessages: Readonly<Record<string, string>> | null = null
const loadedLocaleTables = new Map<VideoStudioLocale, Readonly<Record<string, string>>>()
const inflightLocaleLoads = new Map<VideoStudioLocale, Promise<void>>()
const localeListeners = new Set<() => void>()
let customLocaleLoader: LocaleLoader | null = null

function notifyLocaleListeners(): void {
  for (const listener of localeListeners) {
    listener()
  }
}

function parseStringRecord(value: unknown): Readonly<Record<string, string>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const table: Record<string, string> = {}
  let count = 0
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      table[key] = entry
      count += 1
    }
  }
  return count > 0 ? table : null
}

async function fetchDefaultLocaleTable(
  locale: VideoStudioLocale,
): Promise<Readonly<Record<string, string>> | null> {
  if (typeof document === 'undefined' || typeof globalThis.fetch !== 'function') return null
  const baseUri = document.baseURI || globalThis.location?.href || ''
  if (!baseUri.startsWith('hbs-extension:')) return null
  const response = await globalThis.fetch(new URL(`i18n/${locale}.json`, baseUri).toString())
  if (!response.ok) return null
  return parseStringRecord(await response.json())
}

export function getVideoStudioLocale(): VideoStudioLocale {
  return activeLocale
}

export function isVideoStudioLocaleLoaded(locale: VideoStudioLocale): boolean {
  return locale === 'zh-CN' || locale === 'en-US' || loadedLocaleTables.has(locale)
}

export function subscribeVideoStudioLocale(listener: () => void): () => void {
  localeListeners.add(listener)
  return () => {
    localeListeners.delete(listener)
  }
}

export function registerVideoStudioLocaleMessages(
  locale: VideoStudioLocale,
  messages: Readonly<Record<string, string>>,
): void {
  loadedLocaleTables.set(locale, messages)
  notifyLocaleListeners()
}

export function setVideoStudioLocaleLoaderForTest(loader: LocaleLoader | null): void {
  customLocaleLoader = loader
}

export function resetVideoStudioI18nForTest(): void {
  activeLocale = 'zh-CN'
  hostLanguageMessages = null
  loadedLocaleTables.clear()
  inflightLocaleLoads.clear()
  customLocaleLoader = null
}

export function ensureVideoStudioLocaleLoaded(locale: VideoStudioLocale): Promise<void> {
  if (isVideoStudioLocaleLoaded(locale)) return Promise.resolve()
  const existing = inflightLocaleLoads.get(locale)
  if (existing) return existing

  const task = (async () => {
    try {
      const loader = customLocaleLoader ?? fetchDefaultLocaleTable
      const table = await loader(locale)
      if (table) {
        registerVideoStudioLocaleMessages(locale, table)
      }
    } catch {
      // Fault-isolated: fall back cleanly to English or source copy.
    } finally {
      inflightLocaleLoads.delete(locale)
    }
  })()

  inflightLocaleLoads.set(locale, task)
  return task
}

export function applyVideoStudioEnvironmentLanguage(
  rawLanguage?: string | null,
  rawMessages?: unknown,
): void {
  const nextLocale = resolveVideoStudioLocale(rawLanguage)
  const nextMessages = parseStringRecord(rawMessages)
  const localeChanged = nextLocale !== activeLocale
  const messagesChanged = JSON.stringify(nextMessages) !== JSON.stringify(hostLanguageMessages)
  activeLocale = nextLocale
  hostLanguageMessages = nextMessages
  if (typeof document !== 'undefined') {
    document.documentElement.lang = nextLocale
  }
  if (localeChanged || messagesChanged) {
    notifyLocaleListeners()
  }
  void ensureVideoStudioLocaleLoaded(nextLocale)
}

export function t(
  source: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  let template: string
  if (hostLanguageMessages && Object.prototype.hasOwnProperty.call(hostLanguageMessages, source)) {
    template = hostLanguageMessages[source]!
  } else if (activeLocale === 'zh-CN') {
    template = source
  } else if (activeLocale === 'en-US') {
    template = VIDEO_STUDIO_ENGLISH[source] ?? source
  } else {
    template =
      loadedLocaleTables.get(activeLocale)?.[source]
      ?? (activeLocale === 'zh-TW' ? source : VIDEO_STUDIO_ENGLISH[source])
      ?? source
  }

  if (!params) return template
  let result = template
  for (const [key, value] of Object.entries(params)) {
    result = result.replaceAll(`{{${key}}}`, String(value))
  }
  return result
}
