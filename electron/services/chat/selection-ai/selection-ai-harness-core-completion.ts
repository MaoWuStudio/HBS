// SPDX-License-Identifier: MPL-2.0
import { meterModel, type UsageContext } from '../../persistence/agent-usage-observer'
import {
  createHarnessCore,
  type HarnessContentPart,
  type HarnessCoreConfigOverrides,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import type { DirectModelExecutionRoute, ExecutionRoute } from '@shared/providers/executionRoute'
import type { ProviderTurnFinishReason } from '@shared/providers/providerTurnSettlementContract'
import { createProviderErrorRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { ReasoningRuntimeConfigPayload } from '@shared/runtime/reasoningRuntime'

import type { ChatChunk } from '../../ai/types'
import {
  resolveHbsHarnessCoreInputTokenEstimator,
} from '../../harness/chat/provider-manager-harness-model-adapter'
import { projectHbsHarnessReasoningOptions } from '../../harness/chat/hbs-harness-reasoning'
import type { SelectionAiContextBudget } from './selection-ai-context-budget'
import type { SelectionAiProviderManager } from './selection-ai-provider-manager'

interface SelectionAiHarnessCoreAdmission {
  readonly executionRoute: DirectModelExecutionRoute
  readonly inputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly acquireLease: NonNullable<
    SelectionAiProviderManager['acquireHarnessCoreSessionModelLease']
  >
}

export function admitSelectionAiHarnessCoreDispatch(input: Readonly<{
  executionRoute: ExecutionRoute
  providerManager: SelectionAiProviderManager
  providerSessionId: string
  contextBudget?: Readonly<SelectionAiContextBudget>
}>): SelectionAiHarnessCoreAdmission | null {
  if (
    input.executionRoute.kind !== 'direct_model'
    || !input.contextBudget
    || input.providerManager.getSessionContextHistoryOwnership?.(
      input.providerSessionId,
    ) !== 'host_full'
    || input.providerManager.hasSessionHarnessCoreModel?.(
      input.providerSessionId,
    ) !== true
    || typeof input.providerManager.acquireHarnessCoreSessionModelLease !== 'function'
  ) return null

  const providerName = input.providerManager.getSessionProviderName?.(
    input.providerSessionId,
  )
  const inputTokenEstimator = resolveHbsHarnessCoreInputTokenEstimator(providerName)
  if (!providerName || !inputTokenEstimator) return null

  return Object.freeze({
    executionRoute: input.executionRoute,
    inputTokenEstimator,
    acquireLease: input.providerManager.acquireHarnessCoreSessionModelLease.bind(
      input.providerManager,
    ),
  })
}

function toolFreeModel(model: HarnessModel): HarnessModel {
  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      for await (const event of model.stream(request)) {
        if (event.type === 'tool_call') {
          yield Object.freeze({
            type: 'error' as const,
            code: 'selection_ai_tool_call_not_allowed',
            message: 'Selection AI requires a tool-free model response.',
            retryable: false,
          })
          return
        }
        yield event
      }
    },
  })
}

function providerErrorChunk(input: Readonly<{
  provider: string
  model?: string
  message: string
  providerCode?: string
  retryable?: boolean
}>): ChatChunk {
  return Object.freeze({
    type: 'error',
    content: input.message,
    ...(input.providerCode === undefined ? {} : { code: input.providerCode }),
    recoveryPolicy: createProviderErrorRecoveryPolicy({
      provider: input.provider,
      model: input.model,
      message: input.message,
      code: 'provider_error',
      providerCode: input.providerCode,
      retryable: input.retryable,
      requestScope: 'selection-ai',
    }),
  })
}

export interface SelectionSampling {
  media?: readonly HarnessContentPart[]
  retry: HarnessCoreConfigOverrides['retry']
  sampled: () => boolean
  wrap(model: HarnessModel): HarnessModel
}

export async function* streamSelectionAiHarnessCoreCompletion(input: Readonly<{
  sampling?: SelectionSampling
  usageContext?: UsageContext
  admission: Readonly<SelectionAiHarnessCoreAdmission>
  providerSessionId: string
  systemPrompt: string
  userPrompt: string
  model?: string
  contextBudget: Readonly<SelectionAiContextBudget>
  reasoningConfig: Readonly<ReasoningRuntimeConfigPayload>
  signal: AbortSignal
}>): AsyncGenerator<ChatChunk> {
  const lease = input.admission.acquireLease({
    sessionId: input.providerSessionId,
    executionRoute: input.admission.executionRoute,
    ...(input.model === undefined ? {} : { model: input.model }),
  })
  try {
    if (!lease.model) {
      yield lease.error ?? providerErrorChunk({
        provider: input.admission.executionRoute.providerId,
        model: input.model,
        message: 'The selected Provider no longer exposes its admitted raw model.',
        providerCode: 'harness_core_raw_model_unavailable',
        retryable: false,
      })
      return
    }
    if (input.signal.aborted) {
      yield providerErrorChunk({
        provider: input.admission.executionRoute.providerId,
        model: input.model,
        message: 'Selection AI was cancelled.',
        providerCode: 'user_cancelled',
        retryable: false,
      })
      return
    }

    let sample = 0
    const metered = meterModel(lease.model, input.usageContext, {
      kind: 'inference', provider: input.admission.executionRoute.providerId, model: input.model,
      isRetry: () => sample++ > 0,
      sampled: input.sampling?.sampled,
    })
    const runtime = createHarnessCore({
      model: toolFreeModel(input.sampling?.wrap(metered) ?? metered),
      ...(input.sampling && { config: { retry: input.sampling.retry } }),
      tools: [],
      compactor: null,
      inputTokenEstimator: input.admission.inputTokenEstimator,
    })
    for await (const event of runtime.runTurn({
      sessionId: input.providerSessionId,
      message: Object.freeze([{ type: 'text' as const, text: input.userPrompt }, ...input.sampling?.media ?? []]),
      ...(input.model === undefined ? {} : { modelId: input.model }),
      ...(input.contextBudget.contextWindowCapability.status === 'known'
        ? {
            inputCapacityTokens:
              input.contextBudget.contextWindowCapability.tokens,
          }
        : {}),
      automaticTokenCompaction: false,
      ...(input.contextBudget.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: input.contextBudget.maxOutputTokens }),
      reasoning: projectHbsHarnessReasoningOptions(input.reasoningConfig),
      systemPrompt: input.systemPrompt,
      signal: input.signal,
    })) {
      if (event.type === 'model_started') {
        yield { type: 'attempt_started', content: '', modelTurn: event.modelTurn, attempt: event.attempt }
      } else if (event.type === 'attempt_reset') {
        yield { type: 'attempt_reset', content: '', modelTurn: event.modelTurn, attempt: event.attempt, reason: event.reason }
      } else if (event.type === 'text_delta') {
        yield { type: 'text', content: event.delta }
      } else if (event.type === 'reasoning_delta') {
        yield { type: 'thinking', content: event.delta }
      } else if (event.type === 'turn_completed') {
        if (event.outcome !== undefined) {
          yield providerErrorChunk({
            provider: input.admission.executionRoute.providerId,
            model: input.model,
            message: event.outcome.message ?? 'Selection AI did not complete its Provider request.',
            providerCode: 'selection_ai_response_incomplete', retryable: false,
          })
          return
        }
        if (
          event.finishReason === 'tool_calls'
          || event.finishReason === 'error'
          || event.finishReason === 'content_filter'
        ) {
          yield providerErrorChunk({
            provider: input.admission.executionRoute.providerId,
            model: input.model,
            message: 'Selection AI returned a non-terminal model finish reason.',
            providerCode: 'selection_ai_finish_reason_invalid',
            retryable: false,
          })
          return
        }
        const finishReason: ProviderTurnFinishReason | undefined =
          event.finishReason === 'stop'
          || event.finishReason === 'length'
          || event.finishReason === 'end_turn_false'
          || event.finishReason === 'cancelled'
            ? event.finishReason
            : event.finishReason === undefined
              ? undefined
              : 'unknown'
        yield {
          type: 'done',
          content: '',
          ...(finishReason === undefined ? {} : { finishReason }),
        }
        return
      } else if (event.type === 'turn_failed') {
        yield providerErrorChunk({
          provider: input.admission.executionRoute.providerId,
          model: input.model,
          message: event.message,
          providerCode: event.code,
          retryable: event.retryable,
        })
        return
      } else if (event.type === 'turn_cancelled') {
        yield providerErrorChunk({
          provider: input.admission.executionRoute.providerId,
          model: input.model,
          message: 'Selection AI was cancelled.',
          providerCode: 'user_cancelled',
          retryable: false,
        })
        return
      }
    }
    yield providerErrorChunk({
      provider: input.admission.executionRoute.providerId,
      model: input.model,
      message: 'Selection AI Core turn stream ended without a terminal event.',
      providerCode: 'selection_ai_stream_incomplete',
      retryable: true,
    })
  } finally {
    lease.release()
  }
}
