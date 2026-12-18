// SPDX-License-Identifier: MPL-2.0
import { exportModelTuningJson, mergeModelTuningUpdate, readModelTuning, preserveModelTuningFields, validateModelTuningImport } from '@shared/prompts/modelTuning'
import { loadConfig, updateConfig } from './config-store'

export const getModelTuning = () => readModelTuning(loadConfig(['modelTuning']).modelTuning)
export const exportModelTuning = () => exportModelTuningJson(loadConfig(['modelTuning']).modelTuning)

export function updateModelTuning(patch: unknown) {
  const config = updateConfig(current => ({ modelTuning: mergeModelTuningUpdate(current.modelTuning, patch) }))
  return readModelTuning(config.modelTuning)
}

/** Import by rule ID, preserving unrelated local rules and opaque package fields. */
export function importModelTuning(json: unknown) {
  const result = validateModelTuningImport(json)
  if (!result.ok) return result
  const { rules, ...fields } = result.settings.document
  const config = updateConfig(current => {
    const existing = readModelTuning(current.modelTuning).document
    if (!Array.isArray(rules)) return { modelTuning: { ...existing, ...fields } }
    const importedIds = new Set(rules.flatMap(rule => rule && typeof rule.id === 'string' ? [rule.id] : []))
    const local = Array.isArray(existing.rules) ? existing.rules.filter(rule => rule && typeof rule.id === 'string' && !importedIds.has(rule.id)) : []
    return { modelTuning: preserveModelTuningFields(existing, { ...fields, rules: [...local, ...rules] }) }
  })
  return { ok: true as const, settings: readModelTuning(config.modelTuning) }
}
