// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { PredictionInputEstimate } from '@shared/agents/predictionPolicy'
import type Database from 'better-sqlite3'
import type { HarnessModel } from '@hongbaoshu/harness-core'
import { predictionEventBits, predictionOperations, type PredictionOutcome, type PredictionUsageEvent } from '@shared/agents/agentUsage'
import { getDb, hasInitializedDatabase } from './database/app-database'
import { agentUsageGeneration, markPredictionEvent, writeAgentUsageFact } from './agent-usage-ledger'
import { usageBudgetBlocked } from './agent-usage-budget'
import { meterModel, type UsageContext } from './agent-usage-observer'

interface PredictionScope {
  database?: Database.Database
  kind: keyof typeof predictionOperations | 'dictation_review' | 'dictation_stable' | 'dictation_intent'
  requestId: string
  sessionId?: string | null
  workspacePath?: string | null
  installationId?: string
  packageId?: string
  appId?: string
  automatic?: boolean
}

interface PredictionRoute {
  provider: string
  model: string
  pooled: boolean
  estimatedInput: number | null
  maxOutput?: number
  assertCurrent?: () => void
}

export interface PredictionUsage {
  plan(estimate?: PredictionInputEstimate): void
  blocked(estimatedInput: number | null, maxOutput?: number): boolean
  model(base: HarnessModel, route: PredictionRoute): HarnessModel
  finish(outcome: PredictionOutcome): void
}

function currentDb() {
  return hasInitializedDatabase() ? getDb() : undefined
}

function presentationKey(requestId: string, installationId?: string) {
  return JSON.stringify([installationId ?? null, requestId])
}

export function recordPredictionUsage(requestId: unknown, event: unknown, installationId?: string, database = currentDb()): void {
  if (typeof requestId !== 'string' || !requestId.trim() || typeof event !== 'string' || !Object.hasOwn(predictionEventBits, event)) {
    throw new TypeError('prediction_usage_event_invalid')
  }
  if (database?.open) markPredictionEvent(database, presentationKey(requestId, installationId), event as PredictionUsageEvent)
}

function estimate(input: number | null, output?: number) {
  const estimatedInputTokens = input !== null && Number.isFinite(input) && input >= 0 ? Math.ceil(input) : undefined
  const total = estimatedInputTokens !== undefined && output !== undefined && output >= 0 ? estimatedInputTokens + Math.ceil(output) : undefined
  return { estimatedInputTokens, reservedTokens: Number.isSafeInteger(total) ? total : undefined }
}

function contextFor(scope: PredictionScope): UsageContext | undefined {
  const database = scope.database ?? currentDb()
  if (!database?.open) return
  const runId = randomUUID()
  const { kind, workspacePath, installationId, packageId, appId } = scope
  const owner = kind === 'plugin' || installationId ? packageId === 'hbs.secretary' ? 'secretary' : 'plugin' : kind === 'profile' ? 'system' : 'chat'
  const automatic = scope.automatic ?? (kind === 'auto' || kind === 'plugin')
  return {
    generation: agentUsageGeneration(database), database, rootRunId: runId, runId, sessionId: scope.sessionId ?? undefined,
    workspacePath: workspacePath ?? null, origin: owner, executor: owner, packageId, installationId, appId,
    operation: kind in predictionOperations ? predictionOperations[kind as keyof typeof predictionOperations] : kind,
    mode: automatic ? 'background' : 'foreground',
    trigger: kind.startsWith('dictation_') ? 'voice' : kind === 'plugin' ? 'plugin_event' : !automatic ? 'manual' : kind === 'auto' ? 'continuation' : 'maintenance',
  }
}

/** No rows, reservations, provider previews or credentials are created during a UI check. */
export function budgetBlockedForPrediction(scope: PredictionScope, estimatedInput: number | null, maxOutput?: number): boolean {
  const context = contextFor(scope)
  return !!context && usageBudgetBlocked({ ...context, ...estimate(estimatedInput, maxOutput) })
}

/** A host-issued run links one UI request to zero or more actual model attempts. */
export function beginPredictionUsage(scope: PredictionScope): PredictionUsage {
  const { kind, installationId } = scope
  const startedAt = Date.now()
  const context = contextFor(scope)
  let route: PredictionRoute | undefined
  let finished = false
  let predictionEstimate: PredictionInputEstimate | undefined
  const record = (status: PredictionOutcome | 'running') => {
    if (!context || !context.database.open || context.generation === undefined) return
    const { database, generation, runId } = context
    try {
      writeAgentUsageFact(database, generation, {
        ...context, id: JSON.stringify(['operation', runId]), kind: 'operation', evidence: 'observed',
        predictionKey: kind === 'profile' || kind.startsWith('dictation_') ? undefined : presentationKey(scope.requestId, installationId),
        startedAt, status, provider: route?.provider, model: route?.model, predictionEstimate,
        ...(status === 'running' ? {} : { finishedAt: Date.now() }),
      })
    } catch (error) {
      console.warn('[AgentUsage] Prediction observation unavailable', error instanceof Error ? error.name : 'unknown')
    }
  }
  record('running')
  return {
    plan(value) { predictionEstimate = value },
    blocked(input, output) {
      return context ? usageBudgetBlocked({ ...context, ...estimate(input, output) }) : false
    },
    model(base, target) {
      route = target
      const current = () => {
        target.assertCurrent?.()
        if (finished || context && !context.database.open) throw new Error('prediction_stale')
      }
      current()
      const source = context && { ...context, ...estimate(target.estimatedInput, target.maxOutput) }
      return meterModel(base, source, {
        kind: kind === 'profile' ? 'summary' : 'inference', provider: target.provider, model: target.model,
        admission: { pooled: target.pooled, assertCurrent: current },
      })
    },
    finish(outcome) {
      if (finished) return
      finished = true
      record(outcome)
    },
  }
}
