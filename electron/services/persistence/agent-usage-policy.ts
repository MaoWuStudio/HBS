// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { agentUsageDimensions, isLegacyCacheMaintenance, isPredictionOperation, type AgentUsageReadInput } from '@shared/agents/agentUsage'
import { budgetOperations, usageIndicators, type UsageCommand, type UsagePolicy, type UsageRule } from '@shared/agents/usageGovernance'

export function objectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function readFilters(payload: unknown): AgentUsageReadInput {
  const input: AgentUsageReadInput = {}
  if (payload == null) return input
  if (!objectRecord(payload)) throw new TypeError('agent_usage_input_invalid')
  for (const key of [...agentUsageDimensions, 'date', 'cohort', 'routineKey', 'rootRunId', 'workspacePath'] as const) {
    const value = payload[key]
    if (value === undefined || (key === 'workspacePath' && value === null)) continue
    if (typeof value !== 'string') throw new TypeError('agent_usage_filter_invalid')
    input[key] = value
  }
  const { workspace, since, until } = payload
  if (input.routineKey !== undefined && !/^[\w-]{43}$/u.test(input.routineKey)) throw new TypeError('agent_usage_routine_invalid')
  if (workspace !== undefined) {
    if ((workspace !== 'unbound' && workspace !== 'unknown') || input.workspacePath !== undefined) throw new TypeError('agent_usage_workspace_invalid')
    input.workspace = workspace
  }
  if (input.workspacePath?.trim() === '' || input.rootRunId?.trim() === '') throw new TypeError('agent_usage_scope_invalid')
  if (input.date !== undefined) {
    const time = Date.parse(input.date)
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== input.date) throw new TypeError('agent_usage_date_invalid')
  }
  if (since !== undefined || until !== undefined) {
    if (!timestamp(since) || !timestamp(until) || since >= until) throw new TypeError('agent_usage_window_invalid')
    Object.assign(input, { since, until })
  }
  if (payload.summaryOnly !== undefined) {
    if (payload.summaryOnly !== true || input.since === undefined || input.date || input.rootRunId) throw new TypeError('agent_usage_window_invalid')
    input.summaryOnly = true
  }
  return input
}

export function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function invalid(): never { throw new TypeError('agent_usage_policy_invalid') }

export function parsePolicy(value: unknown): UsagePolicy {
  if (!objectRecord(value) || !objectRecord(value.scope)) invalid()
  const { action, threshold, minutes, cooldownMinutes, enabled, delivery, minSamples, minInput, balanceKey } = value
  const indicator = usageIndicators.find(key => key === value.indicator)
  if (!indicator || (action !== 'limit' && action !== 'observe') || typeof enabled !== 'boolean'
    || !positive(minutes) || !timestamp(minutes * 60_000)
    || (cooldownMinutes !== 0 && !positive(cooldownMinutes)) || !timestamp(cooldownMinutes * 60_000)
    || (delivery !== 'record' && delivery !== 'summary' && delivery !== 'desktop' && delivery !== 'secretary')
    || typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0
    || indicator !== 'balance' && !positive(threshold)) invalid()
  const scope = readFilters(value.scope)
  // A retired scope is read-only history. Reject the whole policy, never widen its scope.
  if (isLegacyCacheMaintenance(scope)) invalid()
  const scopeKeys: string[] = [...agentUsageDimensions.filter(key => key !== 'evidence'), 'workspace', 'workspacePath', 'routineKey']
  if (Object.keys(value.scope).some(key => !scopeKeys.includes(key))) invalid()
  if (scope.routineKey && (scope.operation !== 'routine' || scope.executor !== 'secretary' || scope.mode !== 'background')) invalid()
  const policy: UsagePolicy = { scope, indicator, threshold, minutes, cooldownMinutes, delivery, action, enabled }
  if (indicator === 'cache' || indicator === 'trend') {
    if (!positive(minSamples) || minSamples < 2 || !positive(minInput) || threshold > 100) invalid()
    Object.assign(policy, { minInput, minSamples })
  }
  if (indicator === 'balance') {
    if (typeof balanceKey !== 'string' || !balanceKey || !scope.provider || Object.keys(scope).length !== 1) invalid()
    policy.balanceKey = balanceKey
  }
  if (action === 'limit') {
    // Model/route filters could let a fallback bypass the same work budget.
    if (indicator !== 'requests' && indicator !== 'tokens') invalid()
    if (isPredictionOperation(scope.operation)) {
      if (Object.keys(scope).some(key => !['operation', 'workspace', 'workspacePath', 'installationId'].includes(key))
        || scope.workspace === 'unknown' || scope.installationId !== undefined && (!scope.installationId.trim() || scope.operation !== 'prediction_plugin')) invalid()
      return policy
    }
    if (scope.mode !== 'background') invalid()
    if (scope.executor === 'plugin') {
      if (scope.operation !== 'plugin_task' || !scope.installationId?.trim() || !scope.taskId?.trim()
        || Object.keys(scope).some(key => !['operation', 'executor', 'mode', 'installationId', 'taskId'].includes(key))) invalid()
    } else if (scope.executor !== 'secretary'
      || !budgetOperations.some(op => op === scope.operation)
      || Object.keys(scope).some(key => !['operation', 'executor', 'mode', 'workspace', 'workspacePath', 'installationId', 'routineKey'].includes(key))
      || scope.workspace === 'unknown' || scope.installationId === ''
      || scope.operation !== 'discovery' && scope.workspacePath) invalid()
  }
  return policy
}

export function parseCommand(value: unknown): UsageCommand {
  if (!objectRecord(value)) invalid()
  const { action, id, revision } = value
  if (action === 'read') {
    if (value.includeRoutines !== undefined && typeof value.includeRoutines !== 'boolean') invalid()
    const includeRoutines = value.includeRoutines
    if (value.providers === undefined) return { action, includeRoutines }
    if (!Array.isArray(value.providers) || !value.providers.every((key: unknown) => typeof key === 'string' && key.trim())) invalid()
    return { action, providers: value.providers, includeRoutines }
  }
  if (action === 'save' && id === undefined && revision === undefined) return { action, policy: parsePolicy(value.policy) }
  if (typeof id !== 'string' || !id || !positive(revision)) invalid()
  if (action === 'save') return { action, id, revision, policy: parsePolicy(value.policy) }
  if (action === 'remove' || action === 'pause' || action === 'resume' || action === 'mute' || action === 'unmute') return { action, id, revision }
  invalid()
}

export function usageRules(db: Database.Database): UsageRule[] {
  const rules: UsageRule[] = []
  for (const row of db.prepare('SELECT * FROM agent_usage_rules ORDER BY rowid').iterate()) {
    if (!objectRecord(row) || typeof row.id !== 'string' || !positive(row.revision) || typeof row.policy !== 'string'
      || (row.paused !== 0 && row.paused !== 1) || (row.muted !== 0 && row.muted !== 1)) continue
    try {
      const raw: unknown = JSON.parse(row.policy)
      rules.push({ id: row.id, revision: row.revision, policy: parsePolicy(raw), paused: !!row.paused, muted: !!row.muted,
        ...(timestamp(row.resetAt) && { resetAt: row.resetAt }) })
    } catch { /* Preserve future and damaged records. Other scopes still work. */ }
  }
  return rules
}
