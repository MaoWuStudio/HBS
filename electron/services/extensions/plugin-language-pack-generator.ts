// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { EN_US_MESSAGES, type TranslationKey } from '@shared/i18n/catalogs/en-US'
import { ZH_CN_MESSAGES } from '@shared/i18n/catalogs/zh-CN'
import { PERMISSION_UI_MESSAGES } from '@shared/i18n/catalogs/permissionUiMessages'
import { APPROVAL_USAGE_UI_MESSAGES } from '@shared/i18n/catalogs/approvalUsageUiMessages'
import { BROWSER_SERVICE_COPY } from '@shared/i18n/catalogs/browserServiceMessages'
import { AGENT_TOOLS_ENGLISH } from '@shared/i18n/catalogs/agentToolsMessages'
import type { AppLocale } from '@shared/i18n/core'

export interface LanguagePackTranslationUnit {
  readonly id: string
  readonly en: string
  readonly zh: string
  readonly placeholders: readonly string[]
}

export interface LanguagePackBatchTranslateInput {
  readonly locale: string
  readonly label: string
  readonly instructions?: string
  readonly batchIndex: number
  readonly totalBatches: number
  readonly units: readonly LanguagePackTranslationUnit[]
  readonly signal: AbortSignal
}

export type LanguagePackBatchTranslator = (
  input: LanguagePackBatchTranslateInput,
) => Promise<Readonly<Record<string, string>>>

const ENDONYM_KEYS: Readonly<Record<string, string>> = {
  'settings.languageChinese': '简体中文',
  'settings.languageTraditionalChinese': '繁體中文',
  'settings.languageEnglish': 'English',
  'settings.languageJapanese': '日本語',
  'settings.languageKorean': '한국어',
  'settings.languageFrench': 'Français',
  'settings.languageGerman': 'Deutsch',
  'settings.languageSpanish': 'Español',
  'settings.languageRussian': 'Русский',
  'settings.languagePortuguese': 'Português',
  'settings.languageItalian': 'Italiano',
}

export function extractLanguagePackPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{\{([^}]+)\}\}/g)]
    .map((match) => match[1]!.trim())
    .sort()
}

function samePlaceholders(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function isCleanTranslatedText(text: string): boolean {
  if (!text || text.includes('\0') || text.includes('\ufffd')) return false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(i + 1)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

export function inferLanguagePackFallbackLocale(locale: string, explicit?: AppLocale): AppLocale {
  if (explicit) return explicit
  const lower = locale.trim().toLowerCase()
  if (lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') {
    return 'zh-TW'
  }
  if (lower.startsWith('zh') || lower.startsWith('yue') || lower.startsWith('wuu')) {
    return 'zh-CN'
  }
  return 'en-US'
}

function collectDeferredSourcePairs(): ReadonlyMap<string, string> {
  const pairs = new Map<string, string>()
  for (const [en, zh] of Object.values(PERMISSION_UI_MESSAGES)) pairs.set(zh, en)
  for (const [en, zh] of Object.values(APPROVAL_USAGE_UI_MESSAGES)) pairs.set(zh, en)
  for (const [zh, en] of Object.values(BROWSER_SERVICE_COPY)) pairs.set(zh, en)
  for (const [zh, en] of Object.entries(AGENT_TOOLS_ENGLISH)) pairs.set(zh, en)
  return pairs
}

export interface AuthorFullLanguagePackOptions {
  readonly slug: string
  readonly sourcePath: string
  readonly locale: string
  readonly label: string
  readonly name?: string
  readonly description?: string
  readonly fallbackLocale?: AppLocale
  readonly instructions?: string
  readonly version?: string
  readonly batchSize?: number
  readonly concurrency?: number
  readonly pluginSourceTables?: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly signal: AbortSignal
  readonly translateBatch: LanguagePackBatchTranslator
}

export interface AuthorFullLanguagePackResult {
  readonly fallbackLocale: AppLocale
  readonly translatedKeys: number
  readonly totalKeys: number
}

export async function authorFullLanguagePackDirectory(
  options: AuthorFullLanguagePackOptions,
): Promise<AuthorFullLanguagePackResult> {
  const fallbackLocale = inferLanguagePackFallbackLocale(options.locale, options.fallbackLocale)
  const batchSize = Math.max(1, options.batchSize ?? 280)
  const concurrency = Math.max(1, options.concurrency ?? 6)

  const pairToUnitId = new Map<string, string>()
  const units: LanguagePackTranslationUnit[] = []
  const registerUnit = (en: string, zh: string): string => {
    const pairKey = `${en}\0${zh}`
    const existing = pairToUnitId.get(pairKey)
    if (existing) return existing
    const id = `u${String(units.length).padStart(4, '0')}`
    pairToUnitId.set(pairKey, id)
    units.push({ id, en, zh, placeholders: extractLanguagePackPlaceholders(en) })
    return id
  }

  const keyUnitMap = new Map<TranslationKey, string>()
  const catalogKeys = Object.keys(EN_US_MESSAGES) as TranslationKey[]
  for (const key of catalogKeys) {
    if (key in ENDONYM_KEYS) continue
    const en = EN_US_MESSAGES[key]
    const zh = ZH_CN_MESSAGES[key] ?? en
    keyUnitMap.set(key, registerUnit(en, zh))
  }

  const deferredPairs = collectDeferredSourcePairs()
  const deferredUnitMap = new Map<string, { id: string; en: string }>()
  for (const [zh, en] of deferredPairs.entries()) {
    deferredUnitMap.set(zh, { id: registerUnit(en, zh), en })
  }

  const pluginUnitMaps = new Map<string, Map<string, { id: string; en: string }>>()
  for (const [pluginKey, enMap] of Object.entries(options.pluginSourceTables ?? {})) {
    if (!/^[a-zA-Z0-9._-]+$/u.test(pluginKey)) continue
    const map = new Map<string, { id: string; en: string }>()
    for (const [zh, en] of Object.entries(enMap)) {
      map.set(zh, { id: registerUnit(en, zh), en })
    }
    if (map.size > 0) {
      pluginUnitMaps.set(pluginKey, map)
    }
  }

  const batches: LanguagePackTranslationUnit[][] = []
  for (let i = 0; i < units.length; i += batchSize) {
    batches.push(units.slice(i, i + batchSize))
  }

  const translatedUnits = new Map<string, string>()
  let cursor = 0
  const runWorker = async (): Promise<void> => {
    while (true) {
      options.signal.throwIfAborted()
      const index = cursor
      cursor += 1
      if (index >= batches.length) return
      const batch = batches[index]!
      let result: Readonly<Record<string, string>> | undefined
      let lastError: unknown
      for (let attempt = 0; attempt < 2; attempt += 1) {
        options.signal.throwIfAborted()
        try {
          result = await options.translateBatch({
            locale: options.locale,
            label: options.label,
            instructions: options.instructions,
            batchIndex: index,
            totalBatches: batches.length,
            units: batch,
            signal: options.signal,
          })
          break
        } catch (error) {
          lastError = error
          if (options.signal.aborted) throw error
        }
      }
      if (!result) {
        throw lastError instanceof Error ? lastError : new Error('language_pack_translation_failed')
      }
      for (const unit of batch) {
        const candidate = result[unit.id]
        if (
          typeof candidate === 'string'
          && isCleanTranslatedText(candidate)
          && samePlaceholders(unit.placeholders, extractLanguagePackPlaceholders(candidate))
        ) {
          translatedUnits.set(unit.id, candidate)
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, batches.length)) }, () => runWorker()),
  )
  options.signal.throwIfAborted()

  const uiMessages: Record<string, string> = {}
  let translatedKeys = 0
  for (const key of catalogKeys) {
    if (key in ENDONYM_KEYS) {
      uiMessages[key] = ENDONYM_KEYS[key]!
      translatedKeys += 1
      continue
    }
    const unitId = keyUnitMap.get(key)
    let value = unitId ? translatedUnits.get(unitId) : undefined
    if (value !== undefined) {
      if (key.startsWith('composer.command.') && key.endsWith('.aliases')) {
        value = value
          .split(/[|,、，;；]+/u)
          .map((item) => item.replace(/^\/+/u, '').trim())
          .filter(Boolean)
          .join('|')
      }
      uiMessages[key] = value
      translatedKeys += 1
    }
  }

  const sourceOverrides: Record<string, string> = {}
  for (const [zh, { id }] of deferredUnitMap.entries()) {
    const value = translatedUnits.get(id)
    if (value !== undefined) {
      sourceOverrides[zh] = value
    }
  }

  const packRelDir = `language-packs/${options.locale}`
  const packDir = path.join(options.sourcePath, 'language-packs', options.locale)
  await fs.mkdir(packDir, { recursive: true })

  const pluginMessagesManifest: Record<string, string> = {}
  if (pluginUnitMaps.size > 0) {
    await fs.mkdir(path.join(packDir, 'plugins'), { recursive: true })
    for (const [pluginKey, unitMap] of pluginUnitMaps.entries()) {
      const pluginTable: Record<string, string> = {}
      for (const [zh, { id }] of unitMap.entries()) {
        const value = translatedUnits.get(id)
        if (value !== undefined) {
          pluginTable[zh] = value
        }
      }
      const relPath = `${packRelDir}/plugins/${pluginKey}.json`
      await fs.writeFile(path.join(options.sourcePath, relPath), `${JSON.stringify(pluginTable, null, 2)}\n`, 'utf8')
      pluginMessagesManifest[pluginKey] = relPath
    }
  }

  await fs.writeFile(path.join(packDir, 'ui-messages.json'), `${JSON.stringify(uiMessages, null, 2)}\n`, 'utf8')
  await fs.writeFile(path.join(packDir, 'source-overrides.json'), `${JSON.stringify(sourceOverrides, null, 2)}\n`, 'utf8')

  const displayName = options.name?.trim() || `${options.label} 语言包`
  const description = options.description?.trim() || `HBS 全量界面与工作面插件语言包（${options.label} / ${options.locale}）`
  const manifestDoc = {
    $schema: AGENT_PLUGIN_SCHEMA,
    name: `local.${options.slug}`,
    version: options.version ?? '0.1.0',
    description,
    extensions: {
      'com.hongbaoshu': {
        schemaVersion: 1,
        displayName,
        contributes: {
          languagePacks: [
            {
              id: options.locale,
              label: options.label,
              fallbackLocale,
              messages: `${packRelDir}/ui-messages.json`,
              sourceOverrides: `${packRelDir}/source-overrides.json`,
              ...(Object.keys(pluginMessagesManifest).length > 0 ? { pluginMessages: pluginMessagesManifest } : {}),
            },
          ],
        },
      },
    },
  }
  await fs.writeFile(path.join(options.sourcePath, 'plugin.json'), `${JSON.stringify(manifestDoc, null, 2)}\n`, 'utf8')

  return {
    fallbackLocale,
    translatedKeys,
    totalKeys: catalogKeys.length,
  }
}
