// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_OFFICIAL_FAMILY_ENABLED, matchModelTuningRule, officialFamilyDefault, prepareModelTuning, readModelTuning, readOfficialPromptPreferences,
  type ModelPromptChoice, type ModelTuningSettings, type ModelTuningUpdate, type OfficialPromptPreferences,
} from '@shared/prompts/modelTuning'
import { OFFICIAL_MODEL_PROMPTS } from '@shared/prompts/officialModelPrompts'
import { formatCatalogModelDisplayName } from './modelCatalogGrouping'

type PromptModel = {
  id: string
  name: string
  original: typeof OFFICIAL_MODEL_PROMPTS[number]
}

function modelName(model: string) {
  const variant = /^gpt-(\d+(?:\.\d+)?)-(astra|sol|luna|terra)$/iu.exec(model)
  if (variant) return `${variant[2]![0]!.toUpperCase()}${variant[2]!.slice(1)} ${variant[1]}`
  return formatCatalogModelDisplayName(model)
}

// Only curated, exact IDs have passages. Gateway aliases use the same switches.
export const promptModelGroups = new Map<string, PromptModel[]>()
for (const original of OFFICIAL_MODEL_PROMPTS) {
  const family = 'family' in original ? original.family : original.id
  const models = promptModelGroups.get(family) ?? []
  for (const id of original.matchers) models.push({ id, name: modelName(id), original })
  promptModelGroups.set(family, models)
}

const models = new Map([...promptModelGroups.values()].flat().map(model => [model.id, model.original]))

/** Keep disk indexes for duplicate IDs, but do not offer switches for retired defaults. */
export function legacyRules(settings: ModelTuningSettings | null) {
  const raw = settings?.document.rules
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry: unknown, index) => {
    const rule = readModelTuning({ rules: [entry] }).rules[0]
    if (!rule) return []
    const { builtinFamilyEnabled: _retired, ...visible } = rule
    if (rule.customInstructions?.trim() || rule.disabledPromptBlockIds?.length
      || Object.keys(rule.traits ?? {}).length || Object.keys(rule.samplingParameters ?? {}).length
      || rule.disabledGptSectionIds || rule.disabledOfficialSectionIds) return [{ rule: visible, index }]
    if (!rule.officialPrompt || rule.officialPrompt === 'inherit') return []
    const applies = rule.modelMatchers.some(pattern => pattern.includes('::') || /^(?:backendType|apiProvider):/iu.test(pattern))
      || [...models].some(([model, prompt]) => (rule.officialPrompt !== 'enabled' || !('family' in prompt))
        && matchModelTuningRule(rule.modelMatchers, { model }))
    return applies ? [{ rule: visible, index }] : []
  })
}

function unknownSections(model: string, ids: readonly string[]) {
  const original = models.get(model)
  if (!original) return [...ids]
  const known = new Set<string>('sections' in original ? original.sections.map(part => part.id) : [original.id])
  return ids.filter(id => !known.has(id))
}

function copyPreferences(settings: ModelTuningSettings): OfficialPromptPreferences {
  const current = settings.officialPromptPreferences
  return { ...current, families: { ...current?.families }, models: { ...current?.models } }
}

export function changeFamily(settings: ModelTuningSettings, family: string, enabled: boolean): ModelTuningUpdate {
  const prefs = copyPreferences(settings)
  prefs.families[family] = enabled
  return { officialPromptPreferences: prefs }
}

export function changeModel(settings: ModelTuningSettings, model: string, patch: ModelPromptChoice): ModelTuningUpdate {
  const prefs = copyPreferences(settings)
  prefs.models[model] = { ...prefs.models[model], ...patch }
  return { officialPromptPreferences: prefs }
}

export function restoreSections(settings: ModelTuningSettings, model: string): ModelTuningUpdate | undefined {
  const { excluded } = prepareModelTuning(settings, { model })
  const disabledSectionIds = unknownSections(model, excluded)
  if (excluded.length !== disabledSectionIds.length) return changeModel(settings, model, { disabledSectionIds })
}

// Explicit inheritance keeps old exact-match choices from reappearing after a reload.
export function resetPrompts(settings: ModelTuningSettings, family?: string, model?: string): ModelTuningUpdate {
  const prefs = copyPreferences(settings)
  for (const [key, rows] of promptModelGroups) {
    if (family && family !== key) continue
    if (!model) prefs.families[key] = DEFAULT_OFFICIAL_FAMILY_ENABLED
    for (const { id } of rows) {
      if (model && id !== model) continue
      const excluded = prepareModelTuning(settings, { model: id }).excluded
      prefs.models[id] = { ...prefs.models[id], enabled: 'inherit', disabledSectionIds: unknownSections(id, excluded) }
    }
  }
  return { officialPromptPreferences: prefs, ...(!family && !model && {
    disabledHostPromptBlockIds: (settings.disabledHostPromptBlockIds ?? []).filter(id => id !== 'model-tuning'),
  }) }
}

const format = 'hbs-model-prompts'

/** A portable snapshot contains switches only, never custom text, routes or sampling. */
export function exportPromptChoices(settings: ModelTuningSettings) {
  const prefs: OfficialPromptPreferences = { families: {}, models: {} }
  for (const [family, rows] of promptModelGroups) {
    prefs.families[family] = officialFamilyDefault(settings, rows[0]!.original)
    for (const { id } of rows) {
      const selection = prepareModelTuning(settings, { model: id })
      prefs.models[id] = {
        enabled: selection.hasOverride ? selection.officialEnabled : 'inherit',
        disabledSectionIds: selection.excluded,
      }
    }
  }
  return { format, version: 1, enabled: !settings.disabledHostPromptBlockIds?.includes('model-tuning'), ...prefs }
}

export function importPromptChoices(settings: ModelTuningSettings, value: unknown): ModelTuningUpdate | undefined {
  if (!value || typeof value !== 'object' || !('format' in value) || value.format !== format
    || !('version' in value) || value.version !== 1 || !('enabled' in value) || typeof value.enabled !== 'boolean') return
  const imported = readOfficialPromptPreferences(value)
  if (!imported) return
  const prefs = copyPreferences(settings)
  const incoming = Object.entries(imported.models).map(([id, choice]): [string, ModelPromptChoice] => {
    const prev = prefs.models[id]
    const sections = choice.disabledSectionIds ?? []
    const unknown = unknownSections(id, prev?.disabledSectionIds ?? [])
    return [id, { ...prev, enabled: choice.enabled ?? 'inherit', disabledSectionIds: [...new Set([...unknown, ...sections])] }]
  })
  prefs.models = { ...prefs.models, ...Object.fromEntries(incoming) }
  prefs.families = { ...prefs.families, ...imported.families }
  const disabled = new Set(settings.disabledHostPromptBlockIds)
  if (value.enabled) disabled.delete('model-tuning')
  else disabled.add('model-tuning')
  return { officialPromptPreferences: prefs, disabledHostPromptBlockIds: [...disabled] }
}
