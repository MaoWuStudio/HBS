// SPDX-License-Identifier: MPL-2.0
import { normalizePersonaSamplingParameters, PERSONA_SAMPLING_PARAMETER_KEYS, type PersonaSamplingParameters } from '../agents/agentProfiles'
import { normalizeCanonicalModelSlug, stripModelNamespacePrefix } from '../providers/modelIdentity'
import { OFFICIAL_MODEL_PROMPTS, renderModelPromptSection, requiresBrowserControl, type ModelPromptSection, type PromptScope } from './officialModelPrompts'

export interface ModelTuningRoute {
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
}

const traitInstructions = {
  natural_human_tone: '像熟悉任务的同事一样，用自然、平实的语言交流。',
  concise_no_boilerplate: '直接给出结果和必要依据，按内容选择段落或列表。',
  proactive_execution: '在授权范围内动手完成任务，核对结果后交付。',
}
type Trait = keyof typeof traitInstructions
const traits = Object.keys(traitInstructions) as Trait[]
// Family presets supply matchers for advanced rules, never a second persona.
export const MODEL_TUNING_FAMILIES = [
  { id: 'gpt', matchers: ['gpt*', 'o1*', 'o3*', 'o4*'] },
  { id: 'claude', matchers: ['claude*', 'sonnet*', 'opus*', 'haiku*', '*.claude-*'] },
  { id: 'gemini', matchers: ['gemini*'] },
  { id: 'grok', matchers: ['grok-*'] },
  { id: 'qwen', matchers: ['qwen4-max'] },
  { id: 'glm', matchers: ['glm-*', 'glm4*', 'glm5*'] },
] as const

export interface ModelTuningRule {
  id: string
  modelMatchers: string[]
  enabled?: boolean
  builtinFamilyEnabled?: boolean
  officialPrompt?: 'inherit' | 'enabled' | 'enabled-v2' | 'disabled'
  disabledGptSectionIds?: string[]
  disabledOfficialSectionIds?: string[]
  traits?: Partial<Record<Trait, boolean>>
  disabledPromptBlockIds?: string[]
  customInstructions?: string
  samplingParameters?: PersonaSamplingParameters
}
export interface ModelTuningSettings {
  /** Original JSON, including unknown fields and individual unrecognized rules. */
  document: Record<string, unknown>
  disabledHostPromptBlockIds?: string[]
  enabledOfficialPromptIds?: string[]
  officialPromptPreferences?: OfficialPromptPreferences
  rules: ModelTuningRule[]
  diagnostics: Array<{ path: string; message: string }>
}
export interface ModelTuningOverlay {
  family: string | null
  officialPromptId?: string
  unmatchedOfficialScope?: PromptScope | 'scoped'
  builtinFamilyEnabled: boolean
  matchedRules: Array<{ id: string; matcher: string }>
  traits: Trait[]
  disabledPromptBlockIds: string[]
  samplingParameters?: PersonaSamplingParameters
  content: string
}
export interface ModelTuningUpdate {
  officialPromptPreferences?: OfficialPromptPreferences
  legacyRuleToggle?: { id: string; index: number; enabled: boolean }
  disabledHostPromptBlockIds?: string[]
  enabledOfficialPromptIds?: string[]
  rules?: Array<Partial<ModelTuningRule> & { id: string; [field: string]: unknown }>
  removeRuleIds?: string[]
  [field: string]: unknown
}
export type ModelTuningImportResult = { ok: true; settings: ModelTuningSettings } | { ok: false; error: string }
export const MODEL_TUNING_CHANNELS = {
  get: 'config:model-tuning:get', update: 'config:model-tuning:update', validate: 'config:model-tuning:validate-import',
  import: 'config:model-tuning:import', export: 'config:model-tuning:export',
} as const

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface ModelPromptChoice {
  enabled?: boolean | 'inherit'
  disabledSectionIds?: string[]
}

/** Owned by the prompt browser. Legacy tuning rules stay intact, including custom instructions. */
export interface OfficialPromptPreferences {
  families: Record<string, boolean>
  models: Record<string, ModelPromptChoice>
}

export function readOfficialPromptPreferences(value: unknown): OfficialPromptPreferences | undefined {
  if (!record(value) || !record(value.families) || !record(value.models)) return undefined
  const families = Object.entries(value.families)
  if (families.some(([, enabled]) => typeof enabled !== 'boolean')) return undefined
  const models: Array<[string, ModelPromptChoice]> = []
  for (const [name, choice] of Object.entries(value.models)) {
    if (!record(choice)) return undefined
    const { enabled, disabledSectionIds } = choice
    if (enabled !== undefined && typeof enabled !== 'boolean' && enabled !== 'inherit') return undefined
    if (disabledSectionIds !== undefined && (!Array.isArray(disabledSectionIds)
      || disabledSectionIds.some(id => typeof id !== 'string' || !id.trim()))) return undefined
    models.push([name, { ...choice }])
  }
  return { ...value, families: Object.fromEntries(families) as Record<string, boolean>, models: Object.fromEntries(models) }
}
const strings = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim()) : []

export function readModelTuning(value: unknown): ModelTuningSettings {
  const diagnostics: ModelTuningSettings['diagnostics'] = []
  const report = (path: string, message: string) => diagnostics.push({ path, message })
  if (value !== undefined && !record(value)) report('modelTuning', '需要 JSON 对象。')
  const document = record(value) ? value : {}
  const rules: ModelTuningRule[] = []
  if (document.rules !== undefined && !Array.isArray(document.rules)) report('rules', '需要规则数组。')
  for (const [index, item] of (Array.isArray(document.rules) ? document.rules : []).entries()) {
    const path = `rules[${index}]`
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim()) { report(path, '缺少规则 ID。'); continue }
    const list = (field: string) => {
      const result = strings(item[field])
      if (!Array.isArray(item[field]) || result.length !== item[field].length) report(`${path}.${field}`, '需要非空字符串数组。')
      return result
    }
    const rule: ModelTuningRule = { id: item.id, modelMatchers: list('modelMatchers') }
    if (!rule.modelMatchers.length) { report(path, '缺少可用的模型匹配条件。'); continue }
    for (const key of ['enabled', 'builtinFamilyEnabled'] as const) {
      if (typeof item[key] === 'boolean') rule[key] = item[key]
      else if (item[key] !== undefined) report(`${path}.${key}`, '需要布尔值。')
    }
    if (item.officialPrompt === 'enabled' || item.officialPrompt === 'enabled-v2' || item.officialPrompt === 'disabled' || item.officialPrompt === 'inherit') {
      rule.officialPrompt = item.officialPrompt
    } else if (item.officialPrompt !== undefined) report(`${path}.officialPrompt`, '需要有效的官方提示词选项。')
    if (typeof item.customInstructions === 'string') rule.customInstructions = item.customInstructions
    else if (item.customInstructions !== undefined) report(`${path}.customInstructions`, '需要文本。')
    if (item.disabledPromptBlockIds !== undefined) rule.disabledPromptBlockIds = list('disabledPromptBlockIds')
    if (item.disabledGptSectionIds !== undefined) rule.disabledGptSectionIds = list('disabledGptSectionIds')
    if (item.disabledOfficialSectionIds !== undefined) rule.disabledOfficialSectionIds = list('disabledOfficialSectionIds')
    if (record(item.traits)) {
      rule.traits = {}
      for (const trait of traits) {
        const choice = item.traits[trait]
        if (typeof choice === 'boolean') rule.traits[trait] = choice
        else if (choice !== undefined) report(`${path}.traits.${trait}`, '需要布尔值。')
      }
    } else if (item.traits !== undefined) report(`${path}.traits`, '需要风格开关对象。')
    if (item.samplingParameters !== undefined) {
      rule.samplingParameters = normalizePersonaSamplingParameters(item.samplingParameters)
      if (!record(item.samplingParameters)) report(`${path}.samplingParameters`, '需要采样参数对象。')
      else for (const key of PERSONA_SAMPLING_PARAMETER_KEYS) {
        if (item.samplingParameters[key] !== undefined && rule.samplingParameters?.[key] === undefined) report(`${path}.samplingParameters.${key}`, '采样参数无效。')
      }
    }
    rules.push(rule)
  }
  const disabled = document.disabledHostPromptBlockIds
  const disabledHostPromptBlockIds = strings(disabled)
  if (disabled !== undefined && (!Array.isArray(disabled) || disabled.length !== disabledHostPromptBlockIds.length)) {
    report('disabledHostPromptBlockIds', '需要非空字符串组成的数组。')
  }
  const official = document.enabledOfficialPromptIds
  const enabledOfficialPromptIds = strings(official)
  if (official !== undefined && (!Array.isArray(official) || official.length !== enabledOfficialPromptIds.length)) {
    report('enabledOfficialPromptIds', '需要非空字符串组成的数组。')
  }
  const officialPromptPreferences = readOfficialPromptPreferences(document.officialPromptPreferences)
  if (document.officialPromptPreferences !== undefined && !officialPromptPreferences) {
    report('officialPromptPreferences', '无法识别提示词设置文件。')
  }
  return { document, rules, diagnostics, ...(officialPromptPreferences && { officialPromptPreferences }),
    ...(Array.isArray(disabled) && { disabledHostPromptBlockIds }),
    ...(Array.isArray(official) && { enabledOfficialPromptIds }) }
}

export function parseModelTuningSettings(value: unknown): ModelTuningSettings {
  if (!record(value) || !record(value.document) || !Array.isArray(value.rules) || !Array.isArray(value.diagnostics)) throw new Error('model_tuning_response_invalid')
  return readModelTuning(value.document)
}

export function parseModelTuningImportResult(value: unknown): ModelTuningImportResult {
  if (record(value) && value.ok === true) return { ok: true, settings: parseModelTuningSettings(value.settings) }
  if (record(value) && value.ok === false && typeof value.error === 'string') return { ok: false, error: value.error }
  throw new Error('model_tuning_import_response_invalid')
}

export function validateModelTuningImport(json: unknown): ModelTuningImportResult {
  if (typeof json !== 'string') return { ok: false, error: '需要 JSON 文本。' }
  try {
    const value: unknown = JSON.parse(json)
    if (!record(value)) return { ok: false, error: '调优配置需要 JSON 对象。' }
    if (value.officialPromptPreferences !== undefined && !readOfficialPromptPreferences(value.officialPromptPreferences)) {
      return { ok: false, error: '无法识别提示词设置文件。' }
    }
    if (value.rules !== undefined && !Array.isArray(value.rules)) return { ok: false, error: 'rules 需要规则数组。' }
    return { ok: true, settings: readModelTuning(value) }
  } catch { return { ok: false, error: 'JSON 格式无效。' } }
}
export function exportModelTuningJson(value: unknown): string {
  return JSON.stringify(value ?? {}, null, 2)
}

function mergeRuleFields(previous: unknown, update: unknown) {
  if (!record(previous) || !record(update)) return update
  const next = { ...previous, ...update }
  for (const field of ['traits', 'samplingParameters']) {
    if (record(previous[field]) && record(update[field])) next[field] = { ...previous[field], ...update[field] }
  }
  return next
}

/** Preserve opaque fields even when a typed caller saves just the settings it understands. */
export function preserveModelTuningFields(current: unknown, next: unknown): unknown {
  if (next === undefined) return current
  if (!record(current) || !record(next)) return next
  const document = { ...current, ...next }
  if (!Array.isArray(current.rules) || !Array.isArray(next.rules)) return document
  const byId = new Map<string, { entries: Record<string, unknown>[]; index: number }>()
  for (const rule of current.rules) {
    if (!record(rule) || typeof rule.id !== 'string') continue
    const group = byId.get(rule.id)
    if (group) group.entries.push(rule)
    else byId.set(rule.id, { entries: [rule], index: 0 })
  }
  const consumed = new Set<Record<string, unknown>>()
  const rules = next.rules.map(rule => {
    const group = record(rule) && typeof rule.id === 'string' ? byId.get(rule.id) : undefined
    const previous = group?.entries[group.index++]
    if (previous) consumed.add(previous)
    return mergeRuleFields(previous, rule)
  })
  const recognized = (rule: unknown) => record(rule) && typeof rule.id === 'string' && !!rule.id.trim()
    && Array.isArray(rule.modelMatchers) && strings(rule.modelMatchers).length > 0
  const opaqueCounts = new Map<string, number>()
  for (const rule of rules) {
    if (record(rule) && typeof rule.id === 'string') continue
    const key = JSON.stringify(rule)
    opaqueCounts.set(key, (opaqueCounts.get(key) ?? 0) + 1)
  }
  for (const rule of current.rules) {
    if (record(rule) && typeof rule.id === 'string') {
      if (!recognized(rule) && !consumed.has(rule)) rules.push(rule)
      continue
    }
    const key = JSON.stringify(rule)
    const count = opaqueCounts.get(key) ?? 0
    if (count) opaqueCounts.set(key, count - 1)
    else rules.push(rule)
  }
  return { ...document, rules }
}

/** Patch entries by ID and retain unknown siblings, including on nested settings. */
export function mergeModelTuningUpdate(current: unknown, patch: unknown): Record<string, unknown> {
  if (!record(patch)) throw new Error('model_tuning_update_invalid')
  if (patch.officialPromptPreferences !== undefined && !readOfficialPromptPreferences(patch.officialPromptPreferences)) {
    throw new Error('model_tuning_official_prompts_invalid')
  }
  if (patch.enabledOfficialPromptIds !== undefined && (!Array.isArray(patch.enabledOfficialPromptIds)
      || strings(patch.enabledOfficialPromptIds).length !== patch.enabledOfficialPromptIds.length)) throw new Error('model_tuning_official_prompts_invalid')
  if (patch.disabledHostPromptBlockIds !== undefined && (!Array.isArray(patch.disabledHostPromptBlockIds)
      || strings(patch.disabledHostPromptBlockIds).length !== patch.disabledHostPromptBlockIds.length)) throw new Error('model_tuning_disabled_blocks_invalid')
  const { rules, removeRuleIds, legacyRuleToggle, ...fields } = patch
  const result = { ...(record(current) ? current : {}), ...fields }
  // Old files may contain duplicate IDs and unrecognized records mixed with valid rules.
  if (legacyRuleToggle !== undefined) {
    if (!record(legacyRuleToggle) || typeof legacyRuleToggle.enabled !== 'boolean'
      || typeof legacyRuleToggle.id !== 'string' || typeof legacyRuleToggle.index !== 'number'
      || !Array.isArray(result.rules)) throw new Error('model_tuning_rule_invalid')
    const index = legacyRuleToggle.index
    const rule = result.rules[index]
    if (!record(rule) || rule.id !== legacyRuleToggle.id) throw new Error('model_tuning_rule_invalid')
    result.rules = result.rules.map((entry, i) => i === index ? { ...rule, enabled: legacyRuleToggle.enabled } : entry)
  }
  if (rules === undefined && removeRuleIds === undefined) return result
  if (rules !== undefined && !Array.isArray(rules) || removeRuleIds !== undefined && !Array.isArray(removeRuleIds)) throw new Error('model_tuning_rules_invalid')
  const removed = new Set(strings(removeRuleIds))
  const next: unknown[] = (Array.isArray(result.rules) ? result.rules : []).filter(item => !record(item) || !removed.has(String(item.id)))
  for (const item of rules ?? []) {
    const index = record(item) && typeof item.id === 'string' ? next.findIndex(old => record(old) && old.id === item.id) : -1
    const old = next[index]
    if (!record(old) || !record(item)) { next.push(item); continue }
    next[index] = mergeRuleFields(old, item)
  }
  return { ...result, rules: next }
}

export function matchesPromptPattern(pattern: string, input: string, questionWildcard = false): boolean {
  let patternIndex = 0
  let inputIndex = 0
  let lastStar = -1
  let starEnd = 0
  while (inputIndex < input.length) {
    const token = pattern[patternIndex]
    if (token === '*') {
      lastStar = patternIndex++
      starEnd = inputIndex
    } else if (questionWildcard && token === '?' || token === input[inputIndex]) {
      inputIndex++
      patternIndex++
    } else if (lastStar >= 0) {
      patternIndex = lastStar + 1
      inputIndex = ++starEnd
    } else {
      return false
    }
  }
  while (pattern[patternIndex] === '*') patternIndex++
  return patternIndex === pattern.length
}

function match(pattern: string, route: ModelTuningRoute) {
  const normalized = pattern.trim().toLowerCase()
  const model = route.model?.toLowerCase() ?? ''
  const provider = route.apiProvider?.toLowerCase() ?? ''
  const field = /^(backendtype|apiprovider):(?!:)(.+)$/u.exec(normalized)
  const wildcard = /[*?]/u.test(normalized)
  let rank: number
  if (field) {
    const target = field[1] === 'backendtype' ? route.backendType?.toLowerCase() : provider
    if (!target || !matchesPromptPattern(field[2]!, target, true)) return
    rank = field[1] === 'backendtype' ? 1 : 2
  } else if (normalized.includes('::')) {
    if (!provider || !model || !matchesPromptPattern(normalized, `${provider}::${model}`, true)) return
    rank = wildcard ? 5 : 6
  } else {
    const candidates = [model, stripModelNamespacePrefix(model).toLowerCase(), normalizeCanonicalModelSlug(model)]
      .filter((id, index, list) => Boolean(id) && list.indexOf(id) === index)
    if (!model || !candidates.some(id => matchesPromptPattern(normalized, id, true))) return
    rank = normalized === '*' ? 0 : wildcard ? 3 : 4
  }
  return { matcher: pattern, rank, length: normalized.replace(/[*?]/gu, '').length }
}
type Match = NonNullable<ReturnType<typeof match>>
const specificity = (a: Match, b: Match) => a.rank - b.rank || a.length - b.length

export function matchModelTuningRule(matchers: unknown, route: ModelTuningRoute) {
  return strings(matchers).flatMap(pattern => match(pattern, route) ?? []).sort(specificity).at(-1)
}

export function officialPromptForModel(model: ModelTuningRoute['model']) {
  return OFFICIAL_MODEL_PROMPTS.find(item => matchModelTuningRule(item.matchers, { model }))
}

type OfficialPrompt = typeof OFFICIAL_MODEL_PROMPTS[number]

export const DEFAULT_OFFICIAL_FAMILY_ENABLED = true

function legacySwitch(rule: ModelTuningRule, prompt: OfficialPrompt) {
  if (rule.officialPrompt === 'disabled') return false
  if (rule.officialPrompt === 'enabled-v2' || (rule.officialPrompt === 'enabled' && !('family' in prompt))) return true
  return undefined
}

export function officialFamilyDefault(settings: ModelTuningSettings, prompt: OfficialPrompt) {
  const family = 'family' in prompt ? prompt.family : prompt.id
  const saved = settings.officialPromptPreferences?.families[family]
  if (saved !== undefined) return saved
  const preset = MODEL_TUNING_FAMILIES.find(item => item.id === family)
  const legacy = settings.rules.find(rule => rule.enabled !== false && rule.id === `family:${family}`
    && preset && rule.modelMatchers.length === preset.matchers.length && preset.matchers.every(m => rule.modelMatchers.includes(m)))
  // An explicit legacy list (including []) is a saved choice. Only missing defaults inherit.
  return (legacy && legacySwitch(legacy, prompt))
    ?? settings.enabledOfficialPromptIds?.includes(prompt.id)
    ?? DEFAULT_OFFICIAL_FAMILY_ENABLED
}

interface PromptContext {
  persona?: string
  mainSession?: boolean
  browserAvailable?: boolean
}

export function resolveModelTuning(value: unknown, route: ModelTuningRoute, mode?: 'collab' | 'autonomous' | 'bare', context?: PromptContext): ModelTuningOverlay {
  return prepareModelTuning(readModelTuning(value), route, mode).resolve(context)
}

/** Match once. The compiler needs disabled block IDs before it can tell us which modules actually loaded. */
export function prepareModelTuning(settings: ModelTuningSettings, route: ModelTuningRoute, mode?: 'collab' | 'autonomous' | 'bare') {
  const family = MODEL_TUNING_FAMILIES.find(profile => matchModelTuningRule(profile.matchers, route))
  const matches = settings.rules.flatMap(rule => {
    const hit = rule.enabled !== false && matchModelTuningRule(rule.modelMatchers, route)
    return hit ? [{ rule, hit }] : []
  }).sort((a, b) => specificity(a.hit, b.hit))
  const candidate = mode === 'autonomous' || mode === 'bare' ? undefined : officialPromptForModel(route.model)
  // Existing opt-ins must not silently activate a replacement passage. Opt-outs still apply.
  const sectionField = candidate?.id === 'gpt' ? 'disabledGptSectionIds' : 'disabledOfficialSectionIds'
  const choice = candidate ? settings.officialPromptPreferences?.models[normalizeCanonicalModelSlug(route.model)] : undefined
  const hasFamilyChoice = family && settings.officialPromptPreferences?.families[family.id] !== undefined
  let custom = ''
  let useOfficial: boolean | undefined
  let legacyMatcher: string | undefined
  let excluded: string[] = []
  const disabled = new Set(settings.disabledHostPromptBlockIds)
  const choices: Partial<Record<Trait, boolean>> = {}
  const samplingParameters: PersonaSamplingParameters = {}
  for (const { rule, hit } of matches) {
    const toggle = candidate && legacySwitch(rule, candidate)
    // A family choice supersedes old broad defaults. Exact and channel-specific exceptions survive.
    if (toggle !== undefined && (!hasFamilyChoice || hit.rank >= 4)) {
      useOfficial = toggle
      legacyMatcher = hit.matcher
    }
    excluded = rule[sectionField] ?? excluded
    custom = rule.customInstructions ?? custom
    for (const id of rule.disabledPromptBlockIds ?? []) disabled.add(id)
    Object.assign(choices, rule.traits)
    Object.assign(samplingParameters, rule.samplingParameters)
  }
  const enabledTraits = traits.filter(trait => choices[trait] && (mode !== 'autonomous' || trait === 'proactive_execution'))
  if (choice?.enabled !== undefined) {
    useOfficial = choice.enabled === 'inherit' ? undefined : choice.enabled
    legacyMatcher = undefined
  }
  excluded = choice?.disabledSectionIds ?? excluded
  const official = candidate && (useOfficial ?? officialFamilyDefault(settings, candidate)) ? candidate : undefined
  const disabledPromptBlockIds = [...disabled]
  const sections: readonly ModelPromptSection[] = !official ? [] : 'sections' in official ? official.sections : [official]
  const selected = sections.filter(part => !excluded.includes(part.id))
  function resolve(context: PromptContext = {}): ModelTuningOverlay {
    const supplied = `\n${context.persona?.trim() ?? ''}\n${custom.trim()}\n`.replaceAll('\r\n', '\n')
    const missing = new Set<PromptScope>()
    const passages: string[] = []
    for (const part of selected) {
      const rendered = renderModelPromptSection(part)
      if (supplied.includes(`\n${part.content}\n`) || supplied.includes(`\n${rendered}\n`)) continue
      // The model applies task conditions. Only the host knows session and tool availability.
      if ((part.scope === 'main' && context.mainSession !== true)
        || (requiresBrowserControl(part.scope) && context.browserAvailable !== true)) {
        missing.add(part.scope)
        continue
      }
      passages.push(rendered)
    }
    const original = passages.join('\n\n')
    const unmatchedOfficialScope = !original && missing.size ? missing.size === 1 ? [...missing][0] : 'scoped' : undefined
    return {
      family: family?.id ?? null, builtinFamilyEnabled: false,
      ...(official && original && { officialPromptId: official.id }),
      ...(unmatchedOfficialScope && { unmatchedOfficialScope }),
      matchedRules: matches.map(({ rule, hit }) => ({ id: rule.id, matcher: hit.matcher })),
      traits: enabledTraits, disabledPromptBlockIds,
      ...(Object.keys(samplingParameters).length ? { samplingParameters } : {}),
      content: mode === 'bare' ? '' : [original, ...enabledTraits.map(trait => traitInstructions[trait]), custom.trim()].filter(Boolean).join('\n\n'),
    }
  }
  return {
    disabledPromptBlockIds, excluded, resolve, officialEnabled: Boolean(official), legacyMatcher,
    hasOverride: useOfficial !== undefined,
    usesBrowser: selected.some(part => requiresBrowserControl(part.scope)),
  }
}

/** Presentation alone does not give the model a browser control tool. */
export function modelTuningForTools(
  assembly: { modelTuning?: ModelTuningOverlay; modelTuningWithBrowser?: ModelTuningOverlay } | null | undefined,
  executableTools: readonly string[],
) {
  return assembly?.modelTuningWithBrowser && executableTools.includes('browser')
    ? assembly.modelTuningWithBrowser : assembly?.modelTuning
}

/** Only explicit expression choices apply to summaries. */
export function summaryLanguageGuidance(value: unknown, route: ModelTuningRoute): string {
  const tuning = resolveModelTuning(value, route)
  if (tuning.disabledPromptBlockIds.includes('model-tuning')) return ''
  return tuning.traits.filter(trait => trait !== 'proactive_execution').map(trait => traitInstructions[trait]).join('\n\n')
}
