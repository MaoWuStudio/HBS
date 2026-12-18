// SPDX-License-Identifier: MPL-2.0
import {
  parseAuxiliarySettings, setConversationChoice, type AuxiliaryChoice, type AuxiliarySettings, type AuxiliarySnapshot,
} from '@shared/providers/auxiliaryRouting'
import { isDeepStrictEqual } from 'node:util'
import { loadConfig, updateConfig, type AppConfig } from './config-store'
import { auxiliaryModels, originalPluginTarget } from '../providers/auxiliary-models'
import { preserveCapabilityRows, preserveConversationScopes, storedAuxiliarySettings } from './stored-capability-routes'

const running = new Set<() => void>()
const listeners = new Set<(predictionChanged: boolean) => void>()
export function onAuxiliarySettingsSaved(listener: (predictionChanged: boolean) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function observeAuxiliaryRun(check: () => void) {
  running.add(check)
  return () => running.delete(check)
}

/** Auxiliary policy changes don't invalidate unrelated Chat or approval leases. */
export function recheckAuxiliaryRuns() {
  for (const check of running) check()
}

// Older profiles keep a dedicated target and per-scope selectors in the
// prediction policy. Reading settings must not rewrite that profile.
function editableSettings(config: Pick<AppConfig, 'auxiliaryRouting' | 'instructionPrediction' | 'runtimeContextPolicy'>) {
  let settings = storedAuxiliarySettings(config.auxiliaryRouting)
  const prediction = config.instructionPrediction
  const dedicated = prediction?.modelSelection
  const original = settings.tasks.prediction
  const legacy = (route?: string): AuxiliaryChoice | undefined => {
    if (route === 'session') return { mode: 'session' }
    if (route === 'auxiliary') return original.mode === 'original' ? { mode: 'inherit' } : original
    if (route === 'dedicated' && dedicated) return { mode: 'model', target: { provider: dedicated.provider, modelId: dedicated.model } }
  }
  const global = legacy(prediction?.policy?.route) ?? (original.mode === 'original' ? legacy('dedicated') : undefined)
  if (global) settings = setConversationChoice(settings, 'prediction', '', global)
  for (const [key, value] of Object.entries(prediction?.overrides ?? {})) {
    if (key.startsWith('plugin:') || settings.scopes?.[key]?.prediction) continue
    const selection = legacy(value.route)
    if (selection) settings = setConversationChoice(settings, 'prediction', key, selection)
  }
  const summary = config.runtimeContextPolicy?.compaction?.summaryModel
  if (settings.tasks.compaction.mode === 'original' && summary?.backendType === 'native_agent' && summary.apiProvider) {
    settings = setConversationChoice(settings, 'compaction', '', { mode: 'model', target: { provider: summary.apiProvider, modelId: summary.model } })
  }
  return settings
}

export function readAuxiliarySettings() {
  return editableSettings(loadConfig(['auxiliaryRouting', 'instructionPrediction', 'runtimeContextPolicy']))
}

export function auxiliarySnapshot(): AuxiliarySnapshot {
  const config = loadConfig(['auxiliaryRouting', 'providers', 'agentProfiles', 'instructionPrediction', 'runtimeContextPolicy'])
  return { settings: editableSettings(config), models: auxiliaryModels(config), original: originalPluginTarget(config) }
}

export function saveAuxiliarySettings(settings: AuxiliarySettings, expected?: AuxiliarySettings) {
  const normalized = parseAuxiliarySettings(settings)
  let predictionChanged = false
  updateConfig(current => {
    const old = current.auxiliaryRouting
    const before = editableSettings(current)
    if (expected && !isDeepStrictEqual(before, expected)) throw new Error('auxiliary_settings_changed')
    const stored = storedAuxiliarySettings(old)
    const prior = current.instructionPrediction
    const prediction = prior && { ...prior, policy: { ...prior.policy }, overrides: { ...prior.overrides } }
    let changed = false
    for (const task of ['prediction', 'compaction'] as const) {
      if (isDeepStrictEqual(before.tasks[task], normalized.tasks[task])) normalized.tasks[task] = stored.tasks[task]
      else if (task === 'prediction' && prediction) {
        delete prediction.policy.route
        const next = normalized.tasks.prediction
        if (next.mode === 'model' && next.target) prediction.modelSelection = { provider: next.target.provider, model: next.target.modelId }
        changed = true
      }
    }
    if (normalized.scopes) {
      for (const [key, row] of Object.entries(before.scopes ?? {})) {
        if (isDeepStrictEqual(row.prediction, normalized.scopes[key]?.prediction)) {
          if (!stored.scopes?.[key]?.prediction && normalized.scopes[key]) {
            delete normalized.scopes[key].prediction
            if (!normalized.scopes[key].compaction) delete normalized.scopes[key]
          }
        } else if (prediction?.overrides[key]?.route) {
          const copy = { ...prediction.overrides[key] }
          delete copy.route
          prediction.overrides[key] = copy
          changed = true
        }
      }
    }
    const retained = old && typeof old === 'object' && !Array.isArray(old) ? old : {}
    const tasks = 'tasks' in retained && retained.tasks && typeof retained.tasks === 'object' ? retained.tasks : {}
    const scopes = normalized.scopes && preserveConversationScopes('scopes' in retained ? retained.scopes : undefined, normalized.scopes)
    const routes = normalized.routes && preserveCapabilityRows('routes' in retained ? retained.routes : undefined, normalized.routes)
    predictionChanged = changed || !isDeepStrictEqual(stored.tasks.prediction, normalized.tasks.prediction)
      || Object.keys({ ...stored.scopes, ...normalized.scopes }).some(key =>
        !isDeepStrictEqual(stored.scopes?.[key]?.prediction, normalized.scopes?.[key]?.prediction))
      || ([normalized.tasks.prediction, ...Object.values(normalized.scopes ?? {}).map(item => item.prediction)]
        .some(item => item?.mode === 'inherit') && (!isDeepStrictEqual(stored.default, normalized.default) || !isDeepStrictEqual(stored.groups, normalized.groups)))
    return { ...(changed && prediction && { instructionPrediction: prediction }),
      auxiliaryRouting: { ...retained, ...normalized, ...(scopes && { scopes }), ...(routes && { routes }), tasks: { ...tasks, ...normalized.tasks } } }
  })
  recheckAuxiliaryRuns()
  for (const listener of listeners) {
    try { listener(predictionChanged) } catch { console.warn('[Auxiliary] Could not notify a settings view.') }
  }
}
