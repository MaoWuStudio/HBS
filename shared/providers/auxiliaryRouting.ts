// SPDX-License-Identifier: MPL-2.0
export const auxiliaryChannels = {
  read: 'auxiliary-routing:read', save: 'auxiliary-routing:save', test: 'auxiliary-routing:test',
} as const
export const auxiliaryTasks = ['dream', 'research', 'discovery', 'prediction', 'compaction'] as const
export type AuxiliaryTask = typeof auxiliaryTasks[number]
export interface AuxiliaryTarget { provider: string; modelId: string; thinkingTier?: string }
export interface AuxiliaryModel extends AuxiliaryTarget {
  name: string
  channel: string
  hidden?: boolean
  supportedTiers: string[]
  local: boolean
  unavailable?: string
}
export interface AuxiliaryGroup { id: string; name: string; targets: AuxiliaryTarget[] }
export interface AuxiliaryChoice {
  mode: 'original' | 'inherit' | 'model' | 'group' | 'session'
  target?: AuxiliaryTarget
  groupId?: string
  localOnly?: boolean
  thinkingTier?: string
}
export const modelTiers = ['fast', 'balanced', 'deep'] as const
export type ModelTier = typeof modelTiers[number]
export type ConversationTask = 'compaction' | 'prediction'
type ConversationOverrides = Partial<Record<ConversationTask, AuxiliaryChoice>>
export interface AuxiliarySettings {
  scopes?: Record<string, ConversationOverrides>
  modelTiers?: Partial<Record<ModelTier, AuxiliaryTarget>>
  groups: AuxiliaryGroup[]
  default: AuxiliaryChoice
  tasks: Record<AuxiliaryTask, AuxiliaryChoice>
  routes?: CapabilityBinding[]
}
export interface AuxiliarySnapshot {
  settings: AuxiliarySettings
  models: AuxiliaryModel[]
  original?: AuxiliaryTarget
  modalities?: Partial<Record<string, {
    provider?: string; model?: string; reason?: string; local?: boolean; candidates: (AuxiliaryTarget & { local: boolean })[]
    installations?: { installationId: string; label: string; purposeId?: string; localOnly?: boolean; eligible?: AuxiliaryTarget[] }[]
  }>>
}

export const inferenceCapabilities = ['text.generate', 'text.extract', 'media.understand'] as const
export const routedCapabilities = [...inferenceCapabilities, 'image.generate', 'image.edit', 'video.generate', 'model3d.generate', 'speech.synthesize', 'speech.transcribe', 'document.ocr'] as const
export interface CapabilityScope { capability: string; installationId?: string; taskId?: string; purposeId?: string }
export type CapabilityBinding = CapabilityScope & Omit<AuxiliaryChoice, 'mode'> & {
  mode: 'model' | 'group' | 'inherit' | 'off' | 'tier'
  tier?: ModelTier
}

export function sameCapabilityScope(left: CapabilityScope, right: CapabilityScope) {
  return left.capability === right.capability && left.installationId === right.installationId && left.taskId === right.taskId && left.purposeId === right.purposeId
}

export function updateCapabilityBinding(settings: AuxiliarySettings, binding: CapabilityBinding) {
  const routes = (settings.routes ?? []).filter(row => !sameCapabilityScope(row, binding))
  if (binding.mode !== 'inherit' || binding.localOnly || binding.thinkingTier) routes.push(binding)
  return { ...settings, routes }
}
/** For auxiliary inference only. Prediction and compaction retain their own reasoning policy. */
export function effectiveAuxiliaryTier(target: AuxiliaryTarget, model: AuxiliaryModel): string {
  return target.thinkingTier ?? model.supportedTiers[0] ?? 'off'
}

export function auxiliaryTargetIssue(model: AuxiliaryModel | undefined, target: AuxiliaryTarget, localOnly: boolean) {
  return !model ? 'missing_model' : model.unavailable ?? (localOnly && !model.local ? 'local_only'
    : target.thinkingTier && !model.supportedTiers.includes(target.thinkingTier) ? 'unsupported_tier' : undefined)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function field(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value) throw new Error('invalid_auxiliary_value')
  return value
}
function tier(value: unknown) {
  if (value === undefined) return {}
  if (!['off', 'low', 'mid', 'high', 'xhigh', 'max'].includes(field(value))) throw new Error('invalid_auxiliary_tier')
  return { thinkingTier: field(value) }
}
export function parseAuxiliaryTarget(value: unknown): AuxiliaryTarget {
  if (!record(value)) throw new Error('invalid_auxiliary_target')
  return { provider: field(value.provider), modelId: field(value.modelId), ...tier(value.thinkingTier) }
}
function choice(input: unknown, task?: AuxiliaryTask | 'dynamic'): AuxiliaryChoice {
  const own = task === 'compaction' || task === 'prediction'
  if (input === undefined) return { mode: task && !own ? 'inherit' : 'original' }
  if (!record(input) || input.localOnly !== undefined && typeof input.localOnly !== 'boolean') throw new Error('invalid_auxiliary_choice')
  const options = { ...tier(input.thinkingTier), ...(input.localOnly === undefined ? {} : { localOnly: input.localOnly }) }
  if (input.mode === 'original') return { mode: 'original' }
  if (task && input.mode === 'inherit') return { mode: 'inherit', ...options }
  if (own && input.mode === 'session') return { mode: 'session', ...options }
  if (input.mode === 'model') return { mode: 'model', target: parseAuxiliaryTarget(input.target), ...options }
  if (!own && input.mode === 'group') return { mode: 'group', groupId: field(input.groupId), ...options }
  throw new Error('invalid_auxiliary_choice')
}

export function parseCapabilityBinding(value: unknown): CapabilityBinding {
  if (!record(value) || (value.taskId !== undefined || value.purposeId !== undefined) && value.installationId === undefined
    || value.taskId !== undefined && value.purposeId !== undefined
    || value.localOnly !== undefined && typeof value.localOnly !== 'boolean') throw new Error('invalid_capability_scope')
  const scope = { capability: field(value.capability),
    ...(value.installationId !== undefined && { installationId: field(value.installationId) }),
    ...(value.purposeId !== undefined && { purposeId: field(value.purposeId) }),
    ...(value.taskId !== undefined && { taskId: field(value.taskId) }) }
  if (!routedCapabilities.some(id => id === scope.capability)) throw new Error('invalid_capability')
  if (value.mode === 'off') return { ...scope, mode: 'off', ...(value.localOnly && { localOnly: true }) }
  if (value.mode === 'tier') {
    const selected = modelTiers.find(item => item === value.tier)
    if (!selected || !inferenceCapabilities.some(id => id === scope.capability)) throw new Error('invalid_capability_tier')
    return { ...scope, mode: 'tier', tier: selected, ...tier(value.thinkingTier), ...(value.localOnly && { localOnly: true }) }
  }
  if (!inferenceCapabilities.some(id => id === scope.capability)
    && (value.mode === 'group' || value.thinkingTier !== undefined || value.mode === 'model' && scope.capability === 'document.ocr')) {
    throw new Error('invalid_capability_choice')
  }
  const selected = choice(value, 'dynamic')
  if (selected.mode === 'original' || selected.mode === 'session') throw new Error('invalid_capability_choice')
  return { ...scope, ...selected, mode: selected.mode }
}

export function isConversationScope(key: string) {
  return /^(?:(?:workspace|session):[^\0\r\n]+|secretary(?::(?:chief|(?:topic|specialist):[^\0\r\n]+))?)$/u.test(key)
}

function parseScopes(raw: unknown): Record<string, ConversationOverrides> {
  if (!record(raw)) throw new Error('invalid_auxiliary_scopes')
  return Object.fromEntries(Object.entries(raw).map(([key, row]) => {
    if (!isConversationScope(key) || !record(row)) throw new Error('invalid_auxiliary_scope')
    return [key, {
      ...(row.prediction !== undefined && { prediction: choice(row.prediction, 'prediction') }),
      ...(row.compaction !== undefined && { compaction: choice(row.compaction, 'compaction') }),
    }]
  }))
}

/** Keys run from broader to narrower. A missing selection follows the live parent. */
export function resolveConversationChoice(settings: AuxiliarySettings, task: ConversationTask, keys: readonly string[]) {
  let selected = settings.tasks[task]
  let source = ''
  let localOnly = !!selected.localOnly || selected.mode === 'inherit' && !!settings.default.localOnly
  for (const key of keys) {
    const next = settings.scopes?.[key]?.[task]
    if (!next) continue
    selected = next
    source = key
    localOnly ||= !!next.localOnly || next.mode === 'inherit' && !!settings.default.localOnly
  }
  return { choice: localOnly ? { ...selected, localOnly: true } : selected, source }
}

export function setConversationChoice(settings: AuxiliarySettings, task: ConversationTask, key: string, selected?: AuxiliaryChoice): AuxiliarySettings {
  if (!key) return { ...settings, tasks: { ...settings.tasks, [task]: selected ?? { mode: 'original' } } }
  const scopes = { ...settings.scopes }
  const row = { ...scopes[key] }
  if (selected) row[task] = selected
  else delete row[task]
  if (row.prediction || row.compaction) scopes[key] = row
  else delete scopes[key]
  return { ...settings, scopes }
}

function parseRoutes(rows: unknown): CapabilityBinding[] {
  if (!Array.isArray(rows)) throw new Error('invalid_capability_routes')
  const routes: CapabilityBinding[] = []
  for (const row of rows as unknown[]) {
    const binding = parseCapabilityBinding(row)
    if (routes.some(other => sameCapabilityScope(binding, other))) throw new Error('duplicate_capability_route')
    routes.push(binding)
  }
  return routes
}
export function parseAuxiliarySettings(input?: unknown): AuxiliarySettings {
  if (input === undefined) input = { groups: [], tasks: {} }
  if (!record(input) || !Array.isArray(input.groups) || !record(input.tasks)) throw new Error('invalid_auxiliary_settings')
  const ids = new Set<string>()
  const groups = input.groups.map((value: unknown) => {
    if (!record(value) || !Array.isArray(value.targets) || !value.targets.length) throw new Error('invalid_auxiliary_group')
    const id = field(value.id)
    const targets = value.targets.map(parseAuxiliaryTarget)
    if (ids.has(id) || new Set(targets.map(t => JSON.stringify([t.provider, t.modelId]))).size !== targets.length) {
      throw new Error('duplicate_auxiliary_route')
    }
    ids.add(id)
    return { id, name: field(value.name), targets }
  })
  const { tasks } = input
  const tiers: AuxiliarySettings['modelTiers'] = {}
  if (input.modelTiers !== undefined) {
    if (!record(input.modelTiers)) throw new Error('invalid_model_tiers')
    for (const key of modelTiers) {
      if (input.modelTiers[key] !== undefined) {
        const { provider, modelId } = parseAuxiliaryTarget(input.modelTiers[key])
        tiers[key] = { provider, modelId }
      }
    }
  }
  return { groups, ...(input.scopes !== undefined && { scopes: parseScopes(input.scopes) }),
    ...(input.modelTiers !== undefined && { modelTiers: tiers }), default: choice(input.default), ...(input.routes !== undefined && { routes: parseRoutes(input.routes) }), tasks: {
    dream: choice(tasks.dream, 'dream'), research: choice(tasks.research, 'research'), discovery: choice(tasks.discovery, 'discovery'),
    compaction: choice(tasks.compaction, 'compaction'), prediction: choice(tasks.prediction, 'prediction'),
  } }
}

/** A more specific choice replaces the destination only. All ancestor restrictions still apply. */
export function capabilityPlan(settings: AuxiliarySettings, scope: CapabilityScope, original?: AuxiliaryTarget, requireLocal = false) {
  const routes = settings.routes ?? []
  const { installationId, capability } = scope
  const levels = [
    ...(scope.taskId || scope.purposeId ? [routes.find(row => sameCapabilityScope(row, scope))] : []),
    ...(installationId ? [routes.find(row => sameCapabilityScope(row, { capability, installationId }))] : []),
    routes.find(row => sameCapabilityScope(row, { capability })),
  ]
  const inference = inferenceCapabilities.some(id => id === scope.capability)
  const binding = levels.find(row => row?.mode === 'off') ?? levels.find(row => row && row.mode !== 'inherit')
  const source = binding?.taskId || binding?.purposeId ? 'task' : binding?.installationId ? 'plugin' : binding ? 'capability'
    : inference && settings.default.mode !== 'original' ? 'default' : 'original'
  const localOnly = requireLocal || !!(inference && settings.default.localOnly) || levels.some(row => row?.localOnly)
  const base = binding ?? (inference ? settings.default : undefined)
  const tierSource = levels.find(row => row && (row.mode !== 'inherit' || row.thinkingTier))
  const thinkingTier = tierSource?.thinkingTier ?? base?.thinkingTier
  const assigned = binding?.mode === 'tier' && binding.tier ? settings.modelTiers?.[binding.tier] : undefined
  const targets = binding?.mode === 'tier' ? (assigned ? [assigned] : [])
    : base?.mode === 'model' && base.target ? [base.target]
    : base?.mode === 'group' ? settings.groups.find(group => group.id === base.groupId)?.targets ?? []
      : original && base?.mode !== 'off' ? [original] : []
  const reason = base?.mode === 'off' ? 'disabled' : base?.mode === 'group' && !targets.length ? 'missing_group'
    : inference && !targets.length ? 'missing_model' : undefined
  return { source, localOnly, reason, targets: targets.map(target => ({ ...target, ...(thinkingTier && { thinkingTier }) })) }
}

export interface AuxiliaryPlan { targets: AuxiliaryTarget[]; localOnly: boolean }
/** Undefined preserves the existing selector. An empty explicit plan is blocked, never inherited. */
export function resolveAuxiliaryPlan(settings: AuxiliarySettings, task: AuxiliaryTask | 'default', keys: readonly string[] = []): AuxiliaryPlan | undefined {
  const primaryOnly = task === 'compaction' || task === 'prediction'
  const selected = primaryOnly ? resolveConversationChoice(settings, task, keys).choice
    : task === 'default' ? settings.default : settings.tasks[task]
  const base = selected.mode === 'inherit' ? settings.default : selected
  const localOnly = !!(base.localOnly || selected.localOnly)
  if (base.mode === 'original' || base.mode === 'session') return localOnly ? { targets: [], localOnly } : undefined
  const targets = base.mode === 'model' && base.target ? [base.target]
    : settings.groups.find(group => group.id === base.groupId)?.targets ?? []
  const thinkingTier = selected.thinkingTier ?? base.thinkingTier
  return { localOnly, targets: (primaryOnly ? targets.slice(0, 1) : targets).map(target =>
    primaryOnly ? { provider: target.provider, modelId: target.modelId } : { ...target, ...(thinkingTier && { thinkingTier }) }) }
}
