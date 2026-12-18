// SPDX-License-Identifier: MPL-2.0
import {
  exportRegexRulesJson, mergeRegexRulesUpdate, readRegexRulesSettings, resolveEffectiveRegexPacks,
  validateRegexRulesImport, type RegexRulePack, type RegexRulesSettings, type RegexRulesImportResult,
} from '@shared/regex'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { loadConfig, updateConfig } from './config-store'

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function getRegexRules(): RegexRulesSettings {
  return readRegexRulesSettings(loadConfig(['regexRules']).regexRules)
}

// Overlay the executable projection with the source JSON. An omitted known field is
// removable, whereas an opaque field or a quarantined sibling survives other edits.
function preserveFields(previous: unknown, known: unknown, incoming: unknown): unknown {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming
  const source = record(previous), projected = record(known)
  const future = Object.entries(source).filter(([key]) => !Object.hasOwn(projected, key))
  return Object.fromEntries([...future, ...Object.entries(incoming).map(([key, value]) => [
    key, key === 'rules' && Array.isArray(value)
      ? replaceEntries(source.rules, projected.rules, value)
      : preserveFields(source[key], projected[key], value),
  ])])
}

function replaceEntries(raw: unknown, known: unknown, incoming: readonly unknown[]): unknown[] {
  const previous = Array.isArray(raw) ? raw : []
  const byId = new Map(previous.map((item: unknown) => [record(item).id, item]))
  const projected = new Map((Array.isArray(known) ? known : []).map((item: unknown) => [record(item).id, item]))
  const incomingIds = new Set(incoming.map(item => record(item).id))
  return [
    ...incoming.map(item => preserveFields(byId.get(record(item).id), projected.get(record(item).id), item)),
    ...previous.filter((item: unknown) => !projected.has(record(item).id) && !incomingIds.has(record(item).id)),
  ]
}

export function previewRegexRulesUpdate(current: unknown, rawPatch: unknown): RegexRulesSettings {
  const previous = readRegexRulesSettings(current)
  const patch = record(rawPatch)
  const next = mergeRegexRulesUpdate(previous.document, {
    packs: patch.packs, upsertPacks: patch.upsertPacks, removePackIds: patch.removePackIds,
  })
  const stored: unknown[] = Array.isArray(previous.document.packs) ? previous.document.packs : []
  const originals = new Map<string, unknown>()
  const isolated: unknown[] = []
  const removed = new Set<unknown>(Array.isArray(patch.removePackIds) ? patch.removePackIds : [])
  for (const entry of stored) {
    const id = record(entry).id
    const name = record(entry).name
    if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim() || originals.has(id.trim())) {
      if (!removed.has(id)) isolated.push(entry)
    } else originals.set(id.trim(), entry)
  }
  const incoming = new Map<string, unknown>()
  for (const [replace, list] of [[true, patch.packs], [false, patch.upsertPacks]] as const) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      const { id, name } = record(entry)
      if (typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim()) {
        if (replace && incoming.has(id.trim())) isolated.push(entry)
        else incoming.set(id.trim(), entry)
      } else if (!removed.has(id) && !isolated.includes(entry)) isolated.push(entry)
    }
  }
  const canonical = readRegexRulesSettings(next).packs
  const packs = canonical.map(pack => incoming.has(pack.id)
    ? preserveFields(originals.get(pack.id), previous.packs.find(item => item.id === pack.id), incoming.get(pack.id))
    : originals.get(pack.id) ?? pack)
  for (const key of ['builtinOverrides', 'pluginOverrides'] as const) {
    if (!Object.hasOwn(patch, key) || patch[key] === undefined) {
      if (Object.hasOwn(previous.document, key)) next[key] = previous.document[key]
      continue
    }
    const overrides = new Map(Object.entries(record(previous.document[key])))
    for (const [id, entry] of Object.entries(record(patch[key]))) {
      if (entry === null) overrides.delete(id)
      else {
        const merged = { ...record(overrides.get(id)), ...record(entry) }
        if (record(entry).scope === null) delete merged.scope
        overrides.set(id, merged)
      }
    }
    next[key] = Object.fromEntries(overrides)
  }
  const editsPacks = Array.isArray(patch.packs) || Array.isArray(patch.upsertPacks) && patch.upsertPacks.length > 0 || removed.size > 0
  next.packs = editsPacks ? [...packs, ...isolated] : previous.document.packs
  return readRegexRulesSettings(next)
}

export function updateRegexRules(patch: unknown): RegexRulesSettings {
  const config = updateConfig(current => ({ regexRules: previewRegexRulesUpdate(current.regexRules, patch).document }))
  return readRegexRulesSettings(config.regexRules)
}

export const validateRegexRulesImportJson = (json: unknown): RegexRulesImportResult => validateRegexRulesImport(json)

export function importRegexRules(json: unknown): RegexRulesImportResult {
  const result = validateRegexRulesImportJson(json)
  if (!result.ok) return result
  const { packs, builtinOverrides, pluginOverrides, ...fields } = result.settings.document
  const config = updateConfig(current => {
    const existing = readRegexRulesSettings(current.regexRules).document
    const document = previewRegexRulesUpdate(existing, { upsertPacks: packs }).document
    return { regexRules: { ...document, ...record(preserveFields(existing, undefined, fields)),
      packs: document.packs,
      builtinOverrides: { ...record(builtinOverrides), ...record(document.builtinOverrides) },
      pluginOverrides: { ...record(pluginOverrides), ...record(document.pluginOverrides) },
    } }
  })
  return { ...result, settings: readRegexRulesSettings(config.regexRules) }
}

export function exportRegexRules(packIds?: unknown): string {
  const ids = Array.isArray(packIds) ? packIds.filter((id): id is string => typeof id === 'string') : undefined
  return exportRegexRulesJson(getRegexRules(), ids)
}

export function resolveHostEffectiveRegexPacks(options?: { safeMode?: boolean }, settings = getRegexRules()): readonly RegexRulePack[] {
  const safeMode = options?.safeMode || loadConfig(['appearance']).appearance?.customizationSafeMode === true
  const plugins = safeMode ? [] : getExtensionManager().readWorkbenchInstallations().flatMap(({ id, installed, enabled, manifest }) =>
    installed && enabled ? (manifest.contributes.regexRulePacks ?? []).map(pack => ({ pluginId: id, pluginName: manifest.name, pack })) : [])
  return resolveEffectiveRegexPacks(settings, plugins)
}
