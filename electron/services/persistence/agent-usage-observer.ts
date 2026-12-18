// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { HarnessModel, HarnessModelUsage, HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { ProviderTokenUsageMetadata } from '@shared/providers/messageMetadata'
import type { UsageOutput } from '@shared/agents/agentUsage'
import { agentUsageGeneration, writeAgentUsageFact, type AgentUsageFact } from './agent-usage-ledger'
import { reserveUsage, usageBudgetBlocked } from './agent-usage-budget'

export type UsageContext = Pick<AgentUsageFact, 'sessionId' | 'workspacePath' | 'rootRunId' | 'runId' | 'parentRunId'
  | 'executor' | 'origin' | 'mode' | 'trigger' | 'packageId' | 'installationId' | 'appId' | 'operation' | 'routineKey'
  | 'providerInstallationId' | 'adapterId' | 'taskId' | 'stepId' | 'capability' | 'estimatedInputTokens' | 'reservedTokens'> & {
  database: Database.Database
  /** Fence a multi-attempt operation across a usage history clear. */
  generation?: number
}

function diagnostic(error: unknown) {
  // Do not log SQL bindings, provider payloads or conversation content.
  console.warn('[AgentUsage] Observation unavailable', error instanceof Error ? error.name : 'unknown')
}

/** An unavailable profile or installation registry must not interrupt the customer's task. */
export function captureUsageContext(capture: () => UsageContext | undefined) {
  try { return capture() }
  catch (error) { diagnostic(error); return undefined }
}

/** Pin the connection and generation before crossing the asynchronous sampling boundary. */
function begin(context: UsageContext, fact: Pick<AgentUsageFact, 'id' | 'kind' | 'provider' | 'model' | 'providerRequestId' | 'retry' | 'routeTrace'>) {
  const { database, ...source } = context
  try {
    const generation = context.generation ?? agentUsageGeneration(database)
    const startedAt = Date.now()
    return (status: string, usage?: ProviderTokenUsageMetadata, output?: UsageOutput) => {
      if (!database.open) return
      try {
        writeAgentUsageFact(database, generation, {
          ...source, ...fact, startedAt, status, usage, output, evidence: 'observed',
          ...(status === 'running' ? {} : { finishedAt: Date.now() }),
        })
      } catch (error) { diagnostic(error) }
    }
  } catch (error) { diagnostic(error) }
}

export function beginUsageOperation(context: UsageContext | undefined, routeTrace?: AgentUsageFact['routeTrace']) {
  return context && begin(context, { id: JSON.stringify(['operation', context.runId]), kind: 'operation', routeTrace })
}

/** Called at submission, once per real provider attempt. Polls and local work use beginUsageOperation. */
export function beginModalityUsage(context: UsageContext | undefined, route: {
  capability: string; provider?: string; model?: string; retry?: boolean
}) {
  if (!context) return
  if (usageBudgetBlocked(context)) throw new Error('usage_budget')
  const { capability, ...model } = route
  const record = begin({ ...context, capability }, {
    id: JSON.stringify([context.runId, 'modality', randomUUID()]), kind: 'modality', ...model,
  })
  record?.('running')
  return (status: string, output?: UsageOutput) => record?.(status, undefined, output)
}

/** Core emits canonical cumulative snapshots. Omitted buckets stay unknown. */
export function projectModelTokens(usage: HarnessModelUsage): ProviderTokenUsageMetadata {
  return {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.cachedInputTokens === undefined ? {} : { cacheReadInputTokens: usage.cachedInputTokens }),
    ...(usage.cacheMeasuredInputTokens === undefined ? {} : { cacheMeasuredInputTokens: usage.cacheMeasuredInputTokens }),
    ...(usage.cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
    ...(usage.cacheWriteTokensByTtl && { cacheWriteTokensByTtl: usage.cacheWriteTokensByTtl }),
    ...(usage.reasoningOutputTokens === undefined ? {} : { reasoningTokens: usage.reasoningOutputTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
  }
}

const sampling = new WeakMap<UsageContext, () => void>()
export function markUsageSampled(context?: UsageContext) {
  if (context) sampling.get(context)?.()
}

// A single Core sample can exhaust several credentials before it emits output.
// Keep the callback local to this signal and request, outside the public wire shape.
const attempts = new WeakMap<AbortSignal, Map<string | undefined, () => void>>()
export function noteCredentialSubmission(request: HarnessModelRequest) {
  attempts.get(request.signal)?.get(request.requestId)?.()
}

export function meterModel(model: HarnessModel, context: UsageContext | undefined, route: {
  kind: 'answer' | 'summary' | 'inference'
  provider?: string
  model?: string
  isRetry?: (requestId: string | undefined) => boolean
  sampled?: () => boolean
  /** Credential submission is the first point at which a pooled prediction consumes a request. */
  admission?: { pooled: boolean; assertCurrent: () => void }
}): HarnessModel {
  if (!context) return model
  return {
    ...(model.capabilities && { capabilities: model.capabilities }),
    ...(model.releaseTurn && { releaseTurn: model.releaseTurn.bind(model) }),
    async *stream(request) {
      if (usageBudgetBlocked(context)) {
        yield { type: 'error', code: 'usage_budget', message: '后台任务已受用量预算限制。', retryable: false }
        return
      }
      const { kind, provider } = route
      const requestId = request.requestId ?? randomUUID()
      const recordAttempt = (attempt: number) => begin(context, {
        id: JSON.stringify([context.runId, kind, requestId, ...(attempt ? [attempt] : [])]), kind, provider, model: route.model ?? request.modelId,
        providerRequestId: request.requestId, retry: attempt > 0 || route.isRetry?.(request.requestId),
      })
      let record = recordAttempt(0)
      let usage: ProviderTokenUsageMetadata | undefined
      let final: boolean | undefined
      let status = 'failed'
      let terminal = false
      const pooled = !!route.admission?.pooled
      // Auxiliary summaries reset their marker *inside* stream(). A reused
      // binding can still report the previous sample until iteration begins.
      const deferred = !!route.sampled && (kind === 'summary' || !route.sampled())
      const release = pooled || deferred ? reserveUsage(context) : undefined
      let issued = false
      const started = () => {
        issued = true
        release?.()
        sampling.delete(context)
        record?.('running')
      }
      const requests = attempts.get(request.signal) ?? new Map<string | undefined, () => void>()
      attempts.set(request.signal, requests)
      let submissions = 0
      requests.set(request.requestId, () => {
        const index = submissions++
        if (!index && !pooled && (!deferred || issued)) return
        if (index) {
          record?.(usage && final !== true ? 'partial' : 'failed', usage)
          issued = false
          usage = undefined
          final = undefined
          record = recordAttempt(index)
        }
        if (route.admission) {
          route.admission.assertCurrent()
          request.signal.throwIfAborted()
          if (usageBudgetBlocked(context)) throw new Error('usage_budget')
        }
        started()
      })
      try {
        if (!pooled) {
          route.admission?.assertCurrent()
          if (!deferred) started()
          else sampling.set(context, started)
        }
        for await (const event of model.stream(request)) {
          if (event.type === 'usage') {
            release?.()
            usage = projectModelTokens(event.usage)
            final = event.final
            record?.('running', usage)
          }
          if (event.type === 'done') status = event.outcome || event.nextAction === 'incomplete' ? 'failed' : 'completed'
          if (event.type === 'error') status = 'failed'
          if (event.type === 'done' || event.type === 'error') {
            terminal = true
            if (request.signal.aborted || event.type === 'done' && event.finishReason === 'cancelled') status = 'cancelled'
          }
          yield event
        }
      } finally {
        release?.()
        requests.delete(request.requestId)
        if (sampling.get(context) === started) sampling.delete(context)
        // Closing the iterator after a terminal Provider event can abort its child signal.
        if (!terminal && request.signal.aborted) status = 'cancelled'
        if (usage && (final === false || (status !== 'completed' && final !== true))) status = 'partial'
        if (usage || issued || route.sampled?.()) record?.(status, usage)
      }
    },
  }
}
