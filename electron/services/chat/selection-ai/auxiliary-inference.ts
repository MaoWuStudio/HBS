// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { DEFAULT_HARNESS_CONFIG, type HarnessContentPart, type HarnessModelEvent, type HarnessModel } from '@hongbaoshu/harness-core'
import type { UsageRouteStep } from '@shared/agents/agentUsage'
import { effectiveAuxiliaryTier, type AuxiliaryPlan, type AuxiliaryTarget } from '@shared/providers/auxiliaryRouting'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'
import { loadConfig, registerRuntimeConfigurationListener } from '../../config/config-store'
import { observeAuxiliaryRun } from '../../config/auxiliary-routing-settings'
import { registerProviderCredentialOwnerListener } from '../../providers/auth/provider-auth-store'
import { HBS_DURABLE_SAMPLING_RETRY_POLICY } from '../../harness/model-adapters/sampling-retry-policy'
import { auxiliaryPlan, inspectAuxiliaryTarget, routeStamp, sameAuxiliaryPlan } from '../../providers/auxiliary-models'
import { guardAuxiliaryProvider } from '../../providers/auxiliary-admission'
import { connectionWasRefused, inheritProviderRequestFailure, readProviderRequestFailure } from '../../providers/protocol/provider-request-failure'
import { beginUsageOperation, markUsageSampled, type UsageContext } from '../../persistence/agent-usage-observer'
import { usageBudgetBlocked } from '../../persistence/agent-usage-budget'
import { handleSelectionAiComplete } from './selection-ai-completion'

type Failure = Extract<HarnessModelEvent, { type: 'error' }>
type Task = 'research' | 'dream' | 'discovery' | 'test' | {
  installationId: string
  taskId: string
  purpose?: 'dream'
  resolve: (config: ReturnType<typeof loadConfig>) => AuxiliaryPlan | undefined
}
interface AuxiliaryInput<T> {
  task: Task
  plan: AuxiliaryPlan
  systemPrompt: string
  userPrompt: string
  media?: readonly HarnessContentPart[]
  signal?: AbortSignal
  current?: () => boolean
  nextOpportunity?: number
  usage?: UsageContext
  select?: (target: AuxiliaryTarget) => void
  sampled?: () => void
  protect?: (model: HarnessModel, target: AuxiliaryTarget, local: boolean) => HarnessModel
  consume: (text: string) => T
}

export class AuxiliaryError extends Error {
  constructor(readonly reason: string, readonly retryAt?: number) {
    super(reason)
  }
}

function classify(event: Failure, local: boolean) {
  if (event.code === 'usage_budget' || event.code === 'media_processing_failed') return event.code
  const upstream = readProviderRequestFailure(event)
  if (upstream?.activityObserved || upstream?.status === 403) return 'denied'
  if (event.failure?.kind === 'network_unreachable') return 'offline'
  if (event.failure?.kind === 'context_window_exceeded') return 'context_overflow'
  if (event.code === 'provider_credentials_unavailable') return 'credentials_unavailable'
  if (event.code === 'provider_quota_wait') return 'quota_wait'
  if (local && (connectionWasRefused(event) || event.code === 'ECONNREFUSED')) return 'local_unavailable'
  if (upstream?.kind) return upstream.kind === 'request' ? 'denied' : upstream.kind
  if (event.retryable && (event.code === 'transient_failure' || event.code === 'provider_transient_error')) return 'transient'
  return 'unavailable'
}

/** Each candidate owns a fresh model lease. Only the immutable text input and unused retry budget cross leases. */
export async function runAuxiliaryInference<T>(input: AuxiliaryInput<T>,
  ports = { config: loadConfig, complete: handleSelectionAiComplete, inspect: inspectAuxiliaryTarget }) {
  const { plan, task } = input
  const trace: UsageRouteStep[] = []
  const finish = beginUsageOperation(input.usage, trace)
  const policy = task === 'dream' || typeof task === 'object' && task.purpose === 'dream' ? HBS_DURABLE_SAMPLING_RETRY_POLICY : DEFAULT_HARNESS_CONFIG.retry
  let remaining = policy.maxAttempts === null ? null : policy.maxAttempts - 1
  const abort = new AbortController()
  const cancel = () => abort.abort()
  const snapshot = ports.config()
  const stamps = plan.targets.map(({ provider, modelId }) => ({ provider, modelId, stamp: routeStamp(snapshot, provider, modelId) }))
  const holds = new Map<string, number>()
  const current = () => {
    if (abort.signal.aborted) return false
    try {
      const config = ports.config()
      if (input.signal?.aborted || input.current?.() === false ||
        (task !== 'test' && !sameAuxiliaryPlan(plan, typeof task === 'object' ? task.resolve(config) : auxiliaryPlan(config, task))) ||
        stamps.some(({ provider, modelId, stamp }) => routeStamp(config, provider, modelId) !== stamp)) cancel()
    } catch { cancel() }
    return !abort.signal.aborted
  }
  const assertCurrent = () => { if (!current()) throw new AuxiliaryError('cancelled') }
  input.signal?.addEventListener('abort', cancel, { once: true })
  const unobserve = observeAuxiliaryRun(current)
  const detachCredentials = registerProviderCredentialOwnerListener(provider => { if (stamps.some(target => target.provider === provider)) cancel() })
  const unsubscribe = registerRuntimeConfigurationListener(current)
  let status = 'failed'
  try {
    if (!plan.targets.length) throw new AuxiliaryError('missing_model')
    let lastEligible = plan.targets.length - 1
    while (lastEligible > 0 && ports.inspect(snapshot, plan.targets[lastEligible], plan.localOnly).reason) lastEligible--
    for (const [index, target] of plan.targets.entries()) {
      assertCurrent()
      const step: UsageRouteStep = { provider: target.provider, model: target.modelId, attempts: 0 }
      trace.push(step)
      const checkBudget = (context = input.usage) => {
        if (task === 'test' || !usageBudgetBlocked(context)) return
        step.reason = 'usage_budget'
        throw new AuxiliaryError('usage_budget')
      }
      checkBudget()
      const { model, reason } = ports.inspect(ports.config(), target, plan.localOnly)
      if (reason || !model) { step.reason = reason ?? 'missing_model'; continue }
      const hasNext = index < lastEligible
      const tier = normalizeReasoningTier(effectiveAuxiliaryTier(target, model), 'off')
      input.select?.({ ...target, thinkingTier: tier })
      let move = false
      let protectedState = false
      let projected = false
      const budget = remaining === null ? null : remaining + 1
      let pooled = false
      let sampled = false
      let attempts = 0
      const usageContext = input.usage && { ...input.usage, parentRunId: input.usage.runId, runId: randomUUID() }
      const result = await ports.complete({
        requestId: (typeof task === 'object' ? JSON.stringify([task.installationId, task.taskId]) : task) + ':' + randomUUID(),
        backendType: 'native_agent', apiProvider: target.provider, model: target.modelId,
        thinkingTier: tier, systemPrompt: input.systemPrompt, userPrompt: input.userPrompt,
      }, undefined, 'transient', {
        signal: abort.signal,
        usageContext,
        sampling: {
          media: input.media,
          retry: { ...policy, maxAttempts: budget },
          sampled: () => sampled,
          admit(config) {
            const guarded = guardAuxiliaryProvider(config, plan.localOnly, current, holds)
            if (guarded.credentialRouting) {
              pooled = true
              guarded.credentialRouting.onSampling = () => {
                assertCurrent()
                checkBudget(usageContext)
                step.attempts++
                input.sampled?.()
                sampled = true
                if (usageContext) markUsageSampled(usageContext)
              }
            }
            return guarded
          },
          wrap(base: HarnessModel): HarnessModel {
            const protectedModel = input.protect?.(base, target, model.local) ?? base
            return { ...base, async *stream(request) {
              assertCurrent()
              checkBudget()
              move = false
              projected = false
              delete step.reason
              delete step.retryAt
              if (attempts++ && remaining !== null) remaining = Math.max(0, remaining - 1)
              sampled = !pooled
              if (sampled) { step.attempts++; input.sampled?.() }
              for await (const event of protectedModel.stream(request)) {
                if (event.type === 'done' && event.finishReason === 'cancelled') {
                  cancel()
                  return
                }
                if (event.type === 'provider_continuation' || event.type === 'provider_activity'
                  || event.type === 'tool_call' || event.type === 'tool_call_delta' || event.type === 'steering'
                  || event.type === 'final_output' || event.type === 'done') protectedState = true
                if (event.type === 'text_delta' || event.type === 'reasoning_delta') projected = true
                if (event.type === 'error') {
                  step.reason = classify(event, model.local)
                  if (event.retryAfterMs !== undefined) step.retryAt = Date.now() + event.retryAfterMs
                  const tooLate = step.retryAt !== undefined && input.nextOpportunity !== undefined && step.retryAt >= input.nextOpportunity
                  const exhausted = remaining === 0 || event.retryable === false
                  const temporary = ['quota_wait', 'rate_limit', 'transient'].includes(step.reason)
                  const unavailable = ['credentials_unavailable', 'authentication', 'billing', 'local_unavailable'].includes(step.reason)
                  // Core alone may reset a projected draft; never hand off an unfinished visible attempt.
                  move = hasNext && !projected && !protectedState && !request.signal.aborted &&
                    (unavailable || (temporary && (tooLate || exhausted)))
                  if (move) { yield inheritProviderRequestFailure({ ...event, retryable: false }, event); return }
                }
                yield event
              }
            } }
          },
        },
      })
      assertCurrent()
      if (result.ok && result.completed) {
        if (ports.inspect(ports.config(), target, plan.localOnly).reason) {
          cancel()
          throw new AuxiliaryError('cancelled')
        }
        try {
          const output = input.consume(result.assistantResponseText ?? '')
          status = 'completed'
          return output
        } catch (error) {
          step.reason = 'invalid_output'
          if (error instanceof AuxiliaryError) throw error
          throw new AuxiliaryError(step.reason)
        }
      }
      if (result.errorCode === 'provider_not_configured' || result.errorCode === 'selection_ai_harness_core_required') {
        step.reason = 'credentials_unavailable'
        if (!step.attempts && hasNext) continue
      }
      step.reason ??= 'unavailable'
      if (!move) throw new AuxiliaryError(step.reason, step.retryAt)
    }
    const last = trace.at(-1)
    throw new AuxiliaryError(last?.reason ?? 'unavailable', last?.retryAt)
  } finally {
    input.signal?.removeEventListener('abort', cancel)
    unobserve()
    detachCredentials()
    unsubscribe()
    if (abort.signal.aborted) {
      status = 'cancelled'
      const last = trace.at(-1)
      if (last) last.reason = 'cancelled'
    }
    finish?.(status)
  }
}
