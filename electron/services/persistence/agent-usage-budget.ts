// SPDX-License-Identifier: MPL-2.0
import type { UsageContext } from './agent-usage-observer'
import type Database from 'better-sqlite3'
import { usageRules } from './agent-usage-policy'
import { agentUsageGeneration, workspaceKey } from './agent-usage-ledger'
import { assessUsage } from './agent-usage-assessment'
import { budgetOperations, type UsageRule } from '@shared/agents/usageGovernance'
import { isPredictionOperation } from '@shared/agents/agentUsage'

const observers = new Set<(db: Database.Database) => void>()
export function onUsageBudgetChanged(listener: (db: Database.Database) => void) {
  observers.add(listener)
  return () => { observers.delete(listener) }
}
export function notifyBudgetChanged(db: Database.Database) {
  for (const observer of observers) {
    try { observer(db) } catch { /* Independent background jobs. */ }
  }
}

function controlled(context: UsageContext) {
  if (isPredictionOperation(context.operation)) return true
  if (context.mode !== 'background') return false
  if (context.executor === 'plugin') return context.operation === 'plugin_task' && !!context.installationId && !!context.taskId
  return context.executor === 'secretary' && budgetOperations.some(op => op === context.operation)
}
function matches(context: UsageContext, rule: UsageRule) {
  const scope = rule.policy.scope
  return rule.policy.enabled && rule.policy.action === 'limit' && scope.operation === context.operation
    && (!scope.executor || scope.executor === context.executor) && (!scope.taskId || scope.taskId === context.taskId)
    && (!scope.workspacePath || workspaceKey(scope.workspacePath) === workspaceKey(context.workspacePath))
    && (!scope.workspace || scope.workspace === workspaceKey(context.workspacePath))
    && (!scope.installationId || scope.installationId === context.installationId)
    && (!scope.routineKey || scope.routineKey === context.routineKey)
}

// A credential pool may await a lease before making a real request. Hold its place
// without creating a phantom ledger entry. The first sampling callback replaces
// this reservation with the persisted request in the same main-process turn.
const waiting = new WeakMap<Database.Database, Set<{ context: UsageContext; at: number; generation: number }>>()
export function reserveUsage(context: UsageContext) {
  if (!controlled(context)) return
  let generation: number
  try { generation = agentUsageGeneration(context.database) } catch { return }
  const ticket = { context, at: Date.now(), generation }
  const queue = waiting.get(context.database) ?? new Set()
  waiting.set(context.database, queue)
  queue.add(ticket)
  return () => { queue.delete(ticket) }
}

export function usageBudgetBlocked(context: UsageContext | undefined): boolean {
  if (!context || !controlled(context)) return false
  const { database } = context
  if (!database.open) return true
  let rules: UsageRule[]
  try { rules = usageRules(database) }
  catch { return false }
  const now = Date.now()
  return rules.some(rule => matches(context, rule) && blockedByRule(context, rule, now))
}

function blockedByRule(context: UsageContext, rule: UsageRule, now: number) {
  const { database } = context
  if (rule.paused) return true
  const check = assessUsage(database, rule, now)
  if (check.triggered) return true
  const tokens = rule.policy.indicator === 'tokens' && isPredictionOperation(context.operation)
  if (!tokens && rule.policy.indicator !== 'requests') return false
  let held = 0
  for (const ticket of waiting.get(database) ?? []) {
    if (ticket.context !== context && ticket.at >= check.query.since
      && ticket.generation === agentUsageGeneration(database) && matches(ticket.context, rule)) {
      if (tokens && ticket.context.reservedTokens === undefined) return true
      held += tokens ? ticket.context.reservedTokens! : 1
    }
  }
  // Missing receipts and unfinished rows after a restart are not free.
  if (tokens && (check.metrics.unmeasuredRequests > check.running || check.reservedTokens === null)) return true
  const used = (check.value ?? 0) + (tokens ? check.reservedTokens ?? 0 : 0) + held
  const remaining = rule.policy.threshold - used
  return remaining <= 0 || tokens && (context.reservedTokens === undefined || context.reservedTokens > remaining)
}
