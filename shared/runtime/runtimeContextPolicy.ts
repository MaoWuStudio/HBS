// SPDX-License-Identifier: MPL-2.0
import type { ReasoningTier } from './reasoningRuntime'

export type CompactionReasoning = 'inherit' | 'default' | ReasoningTier

export const RUNTIME_CONTEXT_SOURCE_IDS = [
  'agent-preset',
  'prompt-library',
  'documents',
  'plan',
  'skills',
  'workflows',
  'tools',
] as const

export const RUNTIME_CONTEXT_POLICY_SESSION_OVERRIDE_KEY = 'runtimeContextPolicyOverride'

export type RuntimeContextSourceId = typeof RUNTIME_CONTEXT_SOURCE_IDS[number]

export interface RuntimeContextSourcePolicy {
  id: RuntimeContextSourceId
  enabled: boolean
  priority: number
  tokenBudget: number
  reason?: string
}

export interface RuntimeContextPolicy {
  version: 1
  globalTokenBudget: number
  sources: RuntimeContextSourcePolicy[]
  compaction?: RuntimeContextCompactionPolicy
  updatedAt?: string
}

export type SessionCompactionMode = 'host_summary' | 'sliding_window' | 'plugin_managed'

export interface RuntimeCompactionPrompt {
  mode: SessionCompactionMode
  source: 'builtin' | 'session' | 'profile' | 'plugin-scene'
  title: string
  instruction: string
  promptModuleId?: string
  keepRecentTurns?: number
}

export function isSessionCompactionMode(value: unknown): value is SessionCompactionMode {
  return value === 'host_summary' || value === 'sliding_window' || value === 'plugin_managed'
}

export interface RuntimeContextCompactionPolicy {
  mode?: SessionCompactionMode
  keepRecentTurns?: number
  /** Unknown future fields survive an edit to the fields understood by this version. */
  [key: string]: unknown
  enabled: boolean
  summaryModel?: { [key: string]: unknown; backendType: string; apiProvider?: string; model: string }
  summaryPrompt?: string
  /** Absent follows session reasoning with the session model, otherwise the summary model's default. */
  summaryReasoning?: CompactionReasoning
}

export function normalizeRuntimeContextCompactionPolicy(input: unknown): RuntimeContextCompactionPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('runtime_context_compaction_policy_invalid')
  const record = input as Record<string, unknown>
  if (record.enabled !== undefined && typeof record.enabled !== 'boolean') throw new TypeError('runtime_context_compaction_policy_invalid')
  if (record.summaryPrompt !== undefined && typeof record.summaryPrompt !== 'string') throw new TypeError('runtime_context_compaction_prompt_invalid')
  if (record.summaryReasoning !== undefined && (typeof record.summaryReasoning !== 'string' || !['inherit', 'default', 'off', 'low', 'mid', 'high', 'xhigh', 'max'].includes(record.summaryReasoning))) throw new TypeError('runtime_context_compaction_reasoning_invalid')
  let summaryModel: RuntimeContextCompactionPolicy['summaryModel']
  if (record.summaryModel !== undefined) {
    if (!record.summaryModel || typeof record.summaryModel !== 'object' || Array.isArray(record.summaryModel)) throw new TypeError('runtime_context_compaction_model_invalid')
    const model = record.summaryModel as Record<string, unknown>
    if (typeof model.backendType !== 'string' || !model.backendType.trim() || typeof model.model !== 'string' || !model.model.trim() || model.apiProvider !== undefined && typeof model.apiProvider !== 'string') throw new TypeError('runtime_context_compaction_model_invalid')
    summaryModel = { ...model, backendType: model.backendType, model: model.model, ...(typeof model.apiProvider === 'string' ? { apiProvider: model.apiProvider } : {}) }
  }
  if (record.mode !== undefined && !isSessionCompactionMode(record.mode)
    || record.keepRecentTurns !== undefined && (typeof record.keepRecentTurns !== 'number' || !Number.isSafeInteger(record.keepRecentTurns) || record.keepRecentTurns < 1)) {
    throw new TypeError('runtime_context_compaction_window_invalid')
  }
  const retained = { ...record }
  // Strategy selection and custom trigger ratios are retired; existing settings follow model defaults.
  delete retained.strategy
  delete retained.triggerRatio
  return {
    ...retained,
    enabled: record.enabled !== false,
    ...(summaryModel ? { summaryModel } : {}),
    ...(typeof record.summaryPrompt === 'string' ? { summaryPrompt: record.summaryPrompt } : {}),
    ...(typeof record.summaryReasoning === 'string'
      ? { summaryReasoning: record.summaryReasoning as CompactionReasoning }
      : {}),
  }
}

function normalizeCompactionPolicyBestEffort(input: unknown): RuntimeContextCompactionPolicy | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const retained = { ...record }
  delete retained.strategy
  delete retained.enabled
  delete retained.triggerRatio
  delete retained.summaryPrompt
  delete retained.summaryReasoning
  delete retained.summaryModel
  if (!isSessionCompactionMode(record.mode)) delete retained.mode
  if (typeof record.keepRecentTurns !== 'number' || !Number.isSafeInteger(record.keepRecentTurns) || record.keepRecentTurns < 1) delete retained.keepRecentTurns

  const enabled = typeof record.enabled === 'boolean' ? record.enabled : true
  const summaryPrompt = typeof record.summaryPrompt === 'string' ? record.summaryPrompt : undefined
  const summaryReasoning = typeof record.summaryReasoning === 'string'
    && ['inherit', 'default', 'off', 'low', 'mid', 'high', 'xhigh', 'max'].includes(record.summaryReasoning)
    ? (record.summaryReasoning as CompactionReasoning)
    : undefined

  let summaryModel: RuntimeContextCompactionPolicy['summaryModel']
  if (record.summaryModel && typeof record.summaryModel === 'object' && !Array.isArray(record.summaryModel)) {
    const model = record.summaryModel as Record<string, unknown>
    if (
      typeof model.backendType === 'string'
      && model.backendType.trim()
      && typeof model.model === 'string'
      && model.model.trim()
      && (model.apiProvider === undefined || typeof model.apiProvider === 'string')
    ) {
      summaryModel = {
        ...model,
        backendType: model.backendType,
        model: model.model,
        ...(typeof model.apiProvider === 'string' ? { apiProvider: model.apiProvider } : {}),
      }
    }
  }

  return {
    ...retained,
    enabled,
    ...(summaryModel ? { summaryModel } : {}),
    ...(summaryPrompt !== undefined ? { summaryPrompt } : {}),
    ...(summaryReasoning !== undefined ? { summaryReasoning } : {}),
  }
}

export const DEFAULT_RUNTIME_CONTEXT_SOURCE_POLICIES: RuntimeContextSourcePolicy[] = [
  {
    id: 'agent-preset',
    enabled: true,
    priority: 10,
    tokenBudget: 2400,
    reason: 'Current Agent Profile prompt injection: identity, style, safety, and project rules.',
  },
  {
    id: 'prompt-library',
    enabled: true,
    priority: 15,
    tokenBudget: 800,
    reason: 'Prompt module library access for searching or reading reusable building blocks.',
  },
  {
    id: 'documents',
    enabled: true,
    priority: 20,
    tokenBudget: 4200,
    reason: 'Workspace knowledge selected by Documents context policy.',
  },
  {
    id: 'plan',
    enabled: true,
    priority: 30,
    tokenBudget: 3200,
    reason: 'Current plan state and assigned steps.',
  },
  {
    id: 'skills',
    enabled: true,
    priority: 50,
    tokenBudget: 1800,
    reason: 'Selected skills and execution methods.',
  },
  {
    id: 'workflows',
    enabled: true,
    priority: 60,
    tokenBudget: 1800,
    reason: 'Reusable workflow plans and operating procedures.',
  },
  {
    id: 'tools',
    enabled: true,
    priority: 70,
    tokenBudget: 1200,
    reason: 'Tool boundary and available runtime capabilities.',
  },
]

function normalizeRuntimeContextSourceId(value: unknown): RuntimeContextSourceId | null {
  if (value === 'prompt-blocks') {
    return 'agent-preset'
  }
  return typeof value === 'string' && RUNTIME_CONTEXT_SOURCE_IDS.includes(value as RuntimeContextSourceId)
    ? value as RuntimeContextSourceId
    : null
}

function isRuntimeContextSourceId(value: unknown): value is RuntimeContextSourceId {
  return normalizeRuntimeContextSourceId(value) !== null
}

function normalizePositiveInteger(value: unknown, fallback: number, options?: { min?: number; max?: number }) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  const min = options?.min ?? 0
  const max = options?.max ?? Number.MAX_SAFE_INTEGER
  return Math.min(max, Math.max(min, Math.round(numeric)))
}

function normalizeSourcePolicy(
  value: unknown,
  fallback: RuntimeContextSourcePolicy,
): RuntimeContextSourcePolicy {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    id: fallback.id,
    enabled: typeof record.enabled === 'boolean' ? record.enabled : fallback.enabled,
    priority: normalizePositiveInteger(record.priority, fallback.priority, { min: 1, max: 999 }),
    tokenBudget: normalizePositiveInteger(record.tokenBudget, fallback.tokenBudget, { min: 0 }),
    ...(typeof record.reason === 'string' ? { reason: record.reason } : fallback.reason !== undefined ? { reason: fallback.reason } : {}),
  }
}

export function sortRuntimeContextSources(
  sources: RuntimeContextSourcePolicy[],
): RuntimeContextSourcePolicy[] {
  return [...sources].sort((left, right) => {
    if (left.priority !== right.priority) {
      return left.priority - right.priority
    }
    return RUNTIME_CONTEXT_SOURCE_IDS.indexOf(left.id) - RUNTIME_CONTEXT_SOURCE_IDS.indexOf(right.id)
  })
}

export function resolveRuntimeContextSource(
  policyInput: unknown,
  sourceId: RuntimeContextSourceId,
): RuntimeContextSourcePolicy {
  const policy = normalizeRuntimeContextPolicy(policyInput)
  return policy.sources.find((source) => source.id === sourceId)
    ?? DEFAULT_RUNTIME_CONTEXT_SOURCE_POLICIES.find((source) => source.id === sourceId)!
}

export function isRuntimeContextSourceActive(
  policyInput: unknown,
  sourceId: RuntimeContextSourceId,
): boolean {
  const source = resolveRuntimeContextSource(policyInput, sourceId)
  return source.enabled
}

export function resolveActiveRuntimeContextSources(
  policyInput: unknown,
): RuntimeContextSourcePolicy[] {
  const policy = normalizeRuntimeContextPolicy(policyInput)
  return sortRuntimeContextSources(policy.sources)
    .filter((source) => isRuntimeContextSourceActive(policy, source.id))
}

export function normalizeRuntimeContextPolicy(input: unknown): RuntimeContextPolicy {
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const sourceRecords = Array.isArray(record.sources) ? record.sources : []
  const sourceRecordById = new Map<RuntimeContextSourceId, unknown>()
  for (const item of sourceRecords) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const id = normalizeRuntimeContextSourceId((item as Record<string, unknown>).id)
    if (id) {
      sourceRecordById.set(id, item)
    }
  }

  const compaction = record.compaction === undefined
    ? undefined
    : normalizeCompactionPolicyBestEffort(record.compaction)

  return {
    version: 1,
    globalTokenBudget: normalizePositiveInteger(record.globalTokenBudget, 256000, { min: 1000 }),
    sources: DEFAULT_RUNTIME_CONTEXT_SOURCE_POLICIES.map((fallback) =>
      normalizeSourcePolicy(sourceRecordById.get(fallback.id), fallback),
    ),
    ...(compaction ? { compaction } : {}),
    ...(typeof record.updatedAt === 'string' && record.updatedAt.trim()
      ? { updatedAt: record.updatedAt.trim() }
      : {}),
  }
}

export function createDefaultRuntimeContextPolicy(): RuntimeContextPolicy {
  return normalizeRuntimeContextPolicy(null)
}
