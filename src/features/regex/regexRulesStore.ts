// SPDX-License-Identifier: MPL-2.0
import { useMemo, useSyncExternalStore } from 'react'
import {
  exportRegexRulesJson,
  mergeRegexRulesUpdate,
  readRegexRulesSettings,
  resolveEffectiveRegexPacks,
  validateRegexRulesImport,
  type PluginContributedRegexPackInput,
  type RegexRulePack,
  type RegexRulesImportResult,
  type RegexRulesSettings,
  type RegexRulesUpdate,
  type RegexRulesWorkbenchApi,
} from '@shared/regex'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'

const LOCAL_FALLBACK_STORAGE_KEY = 'hbs.regexRules.v1'

export interface RegexRulesStoreSnapshot {
  readonly settings: RegexRulesSettings
  readonly loaded: boolean
  readonly busy: boolean
  readonly backendConnected: boolean
  readonly error: string | null
}

function getRegexRulesBridge(): Partial<RegexRulesWorkbenchApi> | null {
  if (typeof window === 'undefined') return null
  const candidate = (window as unknown as { workbench?: unknown }).workbench
  if (!candidate || typeof candidate !== 'object') return null
  const bridge = candidate as Partial<RegexRulesWorkbenchApi>
  return typeof bridge.getRegexRules === 'function' ? bridge : null
}

function readLocalFallbackSettings(): RegexRulesSettings {
  if (typeof window === 'undefined') return readRegexRulesSettings(undefined)
  try {
    const raw = window.localStorage.getItem(LOCAL_FALLBACK_STORAGE_KEY)
    if (!raw) return readRegexRulesSettings(undefined)
    return readRegexRulesSettings(JSON.parse(raw) as unknown)
  } catch {
    return readRegexRulesSettings(undefined)
  }
}

function writeLocalFallbackDocument(document: Record<string, unknown>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(LOCAL_FALLBACK_STORAGE_KEY, JSON.stringify(document))
  } catch {
    // Ignore storage quota errors in fallback mode.
  }
}

let state: RegexRulesStoreSnapshot = Object.freeze({
  settings: readLocalFallbackSettings(),
  loaded: false,
  busy: false,
  backendConnected: false,
  error: null,
})

let initialized = false
let unsubscribeHost: (() => void) | null = null
const listeners = new Set<() => void>()

function publish(next: RegexRulesStoreSnapshot): void {
  state = Object.freeze(next)
  for (const listener of [...listeners]) {
    listener()
  }
}

function ensureInitialized(): void {
  if (initialized) return
  initialized = true
  const bridge = getRegexRulesBridge()
  if (!bridge || typeof bridge.getRegexRules !== 'function') {
    publish({
      settings: readLocalFallbackSettings(),
      loaded: true,
      busy: false,
      backendConnected: false,
      error: null,
    })
    return
  }

  if (typeof bridge.onRegexRulesChanged === 'function') {
    unsubscribeHost?.()
    unsubscribeHost = bridge.onRegexRulesChanged((settings) => {
      publish({
        settings: readRegexRulesSettings(settings.document ?? settings),
        loaded: true,
        busy: false,
        backendConnected: true,
        error: null,
      })
    })
  }

  void bridge.getRegexRules()
    .then((settings) => {
      publish({
        settings: readRegexRulesSettings(settings.document ?? settings),
        loaded: true,
        busy: false,
        backendConnected: true,
        error: null,
      })
    })
    .catch((error: unknown) => {
      publish({
        settings: readLocalFallbackSettings(),
        loaded: true,
        busy: false,
        backendConnected: false,
        error: error instanceof Error ? error.message : String(error),
      })
    })
}

function subscribe(listener: () => void): () => void {
  ensureInitialized()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getRegexRulesStoreSnapshot(): RegexRulesStoreSnapshot {
  ensureInitialized()
  return state
}

export function useRegexRulesSnapshot(): RegexRulesStoreSnapshot {
  return useSyncExternalStore(subscribe, getRegexRulesStoreSnapshot, getRegexRulesStoreSnapshot)
}

export function extractPluginRegexPackInputs(
  extensions: readonly InstalledExtension[],
  safeMode = false,
): readonly PluginContributedRegexPackInput[] {
  if (safeMode) return []
  const items: PluginContributedRegexPackInput[] = []
  for (const extension of extensions) {
    if (!extension.enabled) continue
    const packs = extension.contributes.regexRulePacks
    if (!packs?.length) continue
    for (const pack of packs) {
      items.push({ pluginId: extension.id, pluginName: extension.name, pack })
    }
  }
  return items
}

export function getEffectiveRegexPacksSnapshot(
  extensions: readonly InstalledExtension[] = [],
  safeMode = false,
): readonly RegexRulePack[] {
  const snapshot = getRegexRulesStoreSnapshot()
  return resolveEffectiveRegexPacks(
    snapshot.settings,
    extractPluginRegexPackInputs(extensions, safeMode),
  )
}

export function useEffectiveRegexPacks(): readonly RegexRulePack[] {
  const snapshot = useRegexRulesSnapshot()
  const { extensions } = useInstalledExtensions()
  const safeMode = Boolean(useThemeOptional()?.customizationSafeMode)
  return useMemo(
    () => resolveEffectiveRegexPacks(snapshot.settings, extractPluginRegexPackInputs(extensions, safeMode)),
    [snapshot.settings, extensions, safeMode],
  )
}

export async function refreshRegexRules(): Promise<RegexRulesSettings> {
  const bridge = getRegexRulesBridge()
  if (!bridge || typeof bridge.getRegexRules !== 'function') {
    const local = readLocalFallbackSettings()
    publish({ ...state, settings: local, loaded: true, busy: false, backendConnected: false, error: null })
    return local
  }
  publish({ ...state, busy: true, error: null })
  try {
    const next = readRegexRulesSettings((await bridge.getRegexRules()).document)
    publish({ settings: next, loaded: true, busy: false, backendConnected: true, error: null })
    return next
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    publish({ ...state, busy: false, error: message })
    return state.settings
  }
}

export async function saveRegexRulesUpdate(patch: RegexRulesUpdate): Promise<RegexRulesSettings> {
  const bridge = getRegexRulesBridge()
  if (bridge && typeof bridge.updateRegexRules === 'function') {
    publish({ ...state, busy: true, error: null })
    try {
      const saved = await bridge.updateRegexRules(patch)
      const normalized = readRegexRulesSettings(saved.document ?? saved)
      publish({ settings: normalized, loaded: true, busy: false, backendConnected: true, error: null })
      return normalized
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      publish({ ...state, busy: false, error: message })
      throw error
    }
  }

  const nextDoc = mergeRegexRulesUpdate(state.settings.document, patch)
  writeLocalFallbackDocument(nextDoc)
  const normalized = readRegexRulesSettings(nextDoc)
  publish({ settings: normalized, loaded: true, busy: false, backendConnected: false, error: null })
  return normalized
}

export async function importRegexRulesFromJson(jsonText: string): Promise<RegexRulesImportResult> {
  const bridge = getRegexRulesBridge()
  if (bridge && typeof bridge.importRegexRules === 'function') {
    publish({ ...state, busy: true, error: null })
    try {
      const result = await bridge.importRegexRules(jsonText)
      if (result.ok) {
        const normalized = readRegexRulesSettings(result.settings.document ?? result.settings)
        publish({ settings: normalized, loaded: true, busy: false, backendConnected: true, error: null })
      } else {
        publish({ ...state, busy: false, error: result.error })
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      publish({ ...state, busy: false, error: message })
      return { ok: false, error: message }
    }
  }

  const validated = validateRegexRulesImport(jsonText)
  if (!validated.ok) {
    publish({ ...state, error: validated.error })
    return validated
  }
  const merged = mergeRegexRulesUpdate(state.settings.document, {
    upsertPacks: validated.settings.packs,
  })
  writeLocalFallbackDocument(merged)
  const nextSettings = readRegexRulesSettings(merged)
  publish({ settings: nextSettings, loaded: true, busy: false, backendConnected: false, error: null })
  return {
    ok: true,
    settings: nextSettings,
    importedPackCount: validated.importedPackCount,
    importedRuleCount: validated.importedRuleCount,
    format: validated.format,
  }
}

export async function exportRegexRulesToJson(packIds?: readonly string[]): Promise<string> {
  const bridge = getRegexRulesBridge()
  if (bridge && typeof bridge.exportRegexRules === 'function') {
    return bridge.exportRegexRules(packIds)
  }
  return exportRegexRulesJson(state.settings, packIds)
}

export function resetRegexRulesStoreForTests(): void {
  unsubscribeHost?.()
  unsubscribeHost = null
  initialized = false
  state = Object.freeze({
    settings: readLocalFallbackSettings(),
    loaded: false,
    busy: false,
    backendConnected: false,
    error: null,
  })
  for (const listener of [...listeners]) {
    listener()
  }
}
