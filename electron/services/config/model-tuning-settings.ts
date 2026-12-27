// SPDX-License-Identifier: MPL-2.0
import { exportModelTuningJson, matchModelTuningRule, mergeModelTuningUpdate, readModelTuning, preserveModelTuningFields, validateModelTuningImport, type ModelTuningSettings } from '@shared/prompts/modelTuning'
import { OFFICIAL_MODEL_PROMPTS } from '@shared/prompts/officialModelPrompts'
import { loadConfig, updateConfig } from './config-store'

export const getModelTuning = () => readModelTuning(loadConfig(['modelTuning']).modelTuning)
export const exportModelTuning = () => exportModelTuningJson(loadConfig(['modelTuning']).modelTuning)

export function updateModelTuning(patch: unknown) {
  const config = updateConfig(current => ({ modelTuning: mergeModelTuningUpdate(current.modelTuning, patch) }))
  return readModelTuning(config.modelTuning)
}

function importedPreferences(current: ModelTuningSettings, incoming: ModelTuningSettings) {
  const local = current.officialPromptPreferences
  const next = incoming.officialPromptPreferences
  if (!local) return next
  const families = { ...local.families, ...next?.families }
  const models = { ...local.models, ...next?.models }
  if (next) {
    for (const id of Object.keys(next.models)) {
      if (Object.hasOwn(local.models, id)) models[id] = { ...local.models[id], ...next.models[id] }
    }
  } else {
    // A pre-browser backup can otherwise appear to import successfully but stay masked
    // by a recent reset. Release only the choices explicitly supplied by the backup.
    for (const prompt of OFFICIAL_MODEL_PROMPTS) {
      const family = 'family' in prompt ? prompt.family : prompt.id
      if (incoming.enabledOfficialPromptIds) delete families[family]
      for (const model of prompt.matchers) {
        const matching = incoming.rules.filter(rule => rule.enabled !== false && matchModelTuningRule(rule.modelMatchers, { model }))
        const toggle = matching.some(rule => rule.officialPrompt !== undefined)
        if (toggle) delete families[family]
        if (!models[model]) continue
        const choice = { ...models[model] }
        if (toggle || incoming.enabledOfficialPromptIds) delete choice.enabled
        if (matching.some(rule => rule.disabledGptSectionIds || rule.disabledOfficialSectionIds)) delete choice.disabledSectionIds
        models[model] = choice
      }
    }
  }
  return { ...local, ...next, families, models }
}

/** Import by rule ID, preserving unrelated local rules and opaque package fields. */
export function importModelTuning(json: unknown) {
  const result = validateModelTuningImport(json)
  if (!result.ok) return result
  const { rules, ...fields } = result.settings.document
  const config = updateConfig(current => {
    const settings = readModelTuning(current.modelTuning)
    const existing = settings.document
    const preferences = importedPreferences(settings, result.settings)
    if (preferences) fields.officialPromptPreferences = preferences
    if (!Array.isArray(rules)) return { modelTuning: { ...existing, ...fields } }
    const importedIds = new Set(rules.flatMap(rule => rule && typeof rule.id === 'string' ? [rule.id] : []))
    const local = Array.isArray(existing.rules) ? existing.rules.filter(rule => rule && typeof rule.id === 'string' && !importedIds.has(rule.id)) : []
    return { modelTuning: preserveModelTuningFields(existing, { ...fields, rules: [...local, ...rules] }) }
  })
  return { ok: true as const, settings: readModelTuning(config.modelTuning) }
}
