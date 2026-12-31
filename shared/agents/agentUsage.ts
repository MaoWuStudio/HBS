// SPDX-License-Identifier: MPL-2.0
import type { CacheUsage } from '../providers/cacheUsage'
import type { ReasoningTierChange } from '../providers/messageMetadata'

export const AGENT_USAGE_READ_CHANNEL = 'agent:usage:read' as const
export const AGENT_USAGE_CLEAR_CHANNEL = 'agent:usage:clear' as const
export const PREDICTION_USAGE_EVENT_CHANNEL = 'agent:usage:prediction-event' as const

/** Persisted bit positions. Append only. A switch is counted once per operation. */
export const predictionEventBits = {
  shown: 1, switched: 2, partial: 4, accepted: 8, edited: 16, sent: 32, dismissed: 64, expired: 128,
} as const
export type PredictionUsageEvent = keyof typeof predictionEventBits
export const predictionOperations = {
  manual: 'prediction_manual', auto: 'prediction_auto', plugin: 'prediction_plugin', profile: 'prediction_profile',
} as const
export type PredictionOperation = typeof predictionOperations[keyof typeof predictionOperations]
export function isPredictionOperation(operation?: string | null): operation is PredictionOperation {
  return Object.values(predictionOperations).some(value => value === operation)
}
export const predictionOutcomes = [
  'generated', 'disabled', 'skipped', 'budget', 'denied', 'stale', 'empty', 'filtered', 'cancelled', 'failed',
] as const
export type PredictionOutcome = typeof predictionOutcomes[number]
export type PredictionUsageSummary = AgentUsageMetrics & Record<PredictionOutcome | PredictionUsageEvent, number> & {
  eligible: number
  started: number
  estimatedInputTokens: number | null
  estimatedRequests: number
  reasoningTokens: number | null
  latencyMs: number
  latencyCount: number
  unsettled: number
}

export const agentUsageDimensions = [
  'executor', 'origin', 'packageId', 'installationId', 'taskId', 'appId', 'operation', 'trigger', 'provider', 'model',
  'mode', 'kind', 'evidence', 'measurement',
] as const
export type AgentUsageDimension = typeof agentUsageDimensions[number]
export type UsageSurface = 'chat' | 'secretary' | 'plugin' | 'agent' | 'system' | 'unknown'
export type UsageTrigger = 'manual' | 'voice' | 'routine' | 'schedule' | 'plugin_event' | 'research' | 'maintenance' | 'delegation' | 'continuation' | 'unknown'
export type UsageKind = 'answer' | 'summary' | 'inference' | 'modality' | 'operation' | 'maintenance' | 'unknown'
export type UsageMode = 'foreground' | 'background' | 'unknown'
export type UsageEvidence = 'observed' | 'legacy'
export type UsageMeasurement = 'measured' | 'unmeasured' | 'operation'

/** Historical ledger dimensions only. The secretary's maintenance trigger is unrelated. */
export function isLegacyCacheMaintenance(value: { operation?: string | null; kind?: string }): boolean {
  return value.operation === 'cache_maintenance' || value.kind === 'maintenance'
}

/** Group keys are opaque values from the snapshot. Empty key means unavailable. */
export type AgentUsageReadInput = Partial<Record<AgentUsageDimension, string>> & {
  workspacePath?: string | null
  workspace?: 'unbound' | 'unknown'
  date?: string
  rootRunId?: string
  /** An opaque comparison group from a host-issued usage incident. */
  cohort?: string
  /** Opaque host-issued identity for one routine in its original installation. */
  routineKey?: string
  /** Milliseconds, [since, until). When date is set, intersect with the local calendar day. */
  since?: number
  until?: number
  /** A time-range summary includes sparse daily buckets but no per-run links or receipts. */
  summaryOnly?: true
}
export function agentUsageQueryKey(input: AgentUsageReadInput = {}): string {
  return JSON.stringify([input.workspacePath ?? null, input.workspace, input.date, input.rootRunId, input.cohort, input.routineKey, input.since, input.until,
    input.summaryOnly, ...agentUsageDimensions.map(key => input[key])])
}

export interface AgentUsageMetrics {
  totalTokens: number | null
  measuredRequests: number
  unmeasuredRequests: number
  backgroundRequests: number
  operations: number
  retries: number
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  cacheCreationInputTokens: number | null
  /** Only requests with disjoint read, write and full input counters contribute. */
  ordinaryInputTokens?: number
  cacheWriteTokensByTtl?: CacheUsage['writes']
  partialCacheRequests?: number
  cacheMeasuredInputTokens: number | null
  cacheMeasuredRequests: number
}
export interface AgentUsageGroup extends AgentUsageMetrics {
  key: string
  /** Model groups keep the provider identity. */
  provider?: string
  model?: string
}
export interface UsageRouteStep {
  provider: string
  model: string
  attempts: number
  reason?: string
  retryAt?: number
}
/** Actual output reported by the executor. Missing quantities remain unknown. */
export interface UsageOutput {
  items?: number
  durationMs?: number
  characters?: number
  pages?: number
}
export interface AgentUsageDetail extends AgentUsageMetrics {
  /** Provider-native units on this receipt only. Missing is unknown and zero is an observed value. */
  providerCredits?: number
  prediction?: {
    events: PredictionUsageEvent[]
    estimatedInputTokens: number | null
    reasoningTokens: number | null
  }
  routineKey?: string
  diagnostics?: UsageDiagnostic[]
  reasoningTierChange?: ReasoningTierChange
  routeTrace?: UsageRouteStep[]
  rootRunId: string
  runId: string
  parentRunId?: string
  sessionId?: string
  startedAt: number
  status: string
  executor: UsageSurface
  origin: UsageSurface
  trigger: UsageTrigger
  mode: UsageMode
  kind: UsageKind
  packageId?: string
  installationId?: string
  providerInstallationId?: string
  adapterId?: string
  taskId?: string
  stepId?: string
  capability?: string
  output?: UsageOutput
  appId?: string
  operation?: string
  provider?: string
  model?: string
  evidence: UsageEvidence
}
export interface AgentUsageDay {
  date: string
  totalTokens: number | null
  measuredRequests: number
  unmeasuredRequests: number
  backgroundRequests: number
  operations: number
  active: boolean
}
export interface AgentUsageSnapshot extends AgentUsageMetrics {
  predictions?: Partial<Record<PredictionOperation, PredictionUsageSummary>>
  schemaVersion: 4
  generatedAt: number
  workspacePath: string | null
  since: number
  until: number
  days: AgentUsageDay[]
  groups: Record<AgentUsageDimension, AgentUsageGroup[]>
  /** Populated for detail queries by date, exact time window or root run. */
  details: AgentUsageDetail[]
  peakSessionTokens: number | null
  longestSessionDurationMs: number | null
  sessionCount: number
  channels: Array<{ provider: string; tokens: number; requests: number }>
  recent: {
    since: number
    requests: number
    topChannel: { provider: string; requests: number } | null
    topModel: { provider: string; model: string; requests: number } | null
  }
}
export interface AgentUsageApi {
  readAgentUsage(input?: AgentUsageReadInput): Promise<AgentUsageSnapshot>
  clearAgentUsage(): Promise<void>
}

export const usageDiagnostics = ['first', 'tools', 'system', 'rewritten', 'options', 'key', 'compaction'] as const
export type UsageDiagnostic = typeof usageDiagnostics[number]
