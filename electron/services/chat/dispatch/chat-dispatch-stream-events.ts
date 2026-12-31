// SPDX-License-Identifier: MPL-2.0
import type { ChatChunk } from '../../ai/types'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { ChatDispatchSystemPromptMirrorSnapshot } from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import {
  attachProviderContextAccountingMetadata,
  attachProviderStatsRequestIdentity,
  buildChatDispatchCacheAttributionMetadata,
  emitMessageMetadataChunk,
  isUserCancelledChunk,
  shouldFlushProjectionBeforeMetadata,
  type DispatchChatParams,
} from './chat-dispatch-support'
import { createChatStreamProjection } from './chat-stream-projection'
import type { ProviderTurnOutcome } from '@shared/providers/providerActivity'
import { createProviderErrorRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { createHarnessCoreProviderTurnSettlementProjectionController } from '../../harness/model-adapters/harness-core-provider-turn-settlement-projection'
import type { extensionAgentTurnState } from '../../extensions/extension-agent-runtime'
import { createRuntimeContinuationDecision, type RuntimeContinuationDecision } from '../../harness/sessions/runtime-continuation-decision'
import type { chatUsageContext } from '../../harness/sessions/chat-usage-context'
import { annotateUsage } from '../../persistence/agent-usage-ledger'
import { createReasoningTierDiagnostics } from '../../harness/runtime-events/chat-diagnostics'
import {
  markAdmittedChatTurnStreamStarted,
  mergeAdmittedChatTurnMetadata,
  setAdmittedChatTurnFinishReason,
} from './chat-active-turn-projection'
import type { prepareHarnessCoreChatDispatchContext } from './chat-dispatch-harness-core-context-preparation'
import type { createChatProviderAttemptAttributionController } from '../providers/chat-provider-attempt-attribution-controller'
import { emitRendererChatResponse } from './renderer-chat-response-ipc'

type StreamProjectionInput = Parameters<typeof createChatStreamProjection>[0]

interface StreamOutcome {
  completed: boolean
  turnOutcome: ProviderTurnOutcome | undefined
  retryCheckpointId: string | undefined
  latestContinuationDecision: RuntimeContinuationDecision | undefined
}

/** Observe each provider event synchronously, before the dispatch owner yields or settles the turn. */
export function createChatDispatchStreamEvents(input: StreamProjectionInput & Readonly<{
  params: DispatchChatParams
  harnessCoreTurnId?: string
  providerAttemptAttribution: ReturnType<typeof createChatProviderAttemptAttributionController>
  providerTurnSettlementProjection: ReturnType<typeof createHarnessCoreProviderTurnSettlementProjectionController>
  contextCompactionTelemetry: ReturnType<typeof prepareHarnessCoreChatDispatchContext>['contextCompactionTelemetry']
  mainContextWindowCapability: Readonly<ContextWindowCapability>
  mirrorSnapshot: ChatDispatchSystemPromptMirrorSnapshot
  usageContext: ReturnType<typeof chatUsageContext>
  pluginTurn: ReturnType<typeof extensionAgentTurnState>
  emitProviderStreamStart(): void
  sealEvidence(): void
  onTerminalResponseEmitted(): void
}>) {
  const {
    win, params, responseRoutingMeta, admittedTurnProjection, response,
    providerTurnSettlementProjection, emitProviderStreamStart, providerAttemptAttribution,
    contextCompactionTelemetry, usageContext, mainContextWindowCapability, pluginTurn,
  } = input
  const { responseProjectionCoalescer, providerThinkingProjectionDiagnostic } = input.controllers
  const projectProgress = createChatStreamProjection(input)
  const tierDiagnostics = createReasoningTierDiagnostics(params.sessionId, input.harnessCoreTurnId)
  const outcome: StreamOutcome = {
    completed: false,
    turnOutcome: undefined,
    retryCheckpointId: undefined,
    latestContinuationDecision: undefined,
  }

  function observe(chunk: ChatChunk) {
    if (chunk.type === 'attempt_started') tierDiagnostics.begin(chunk)
    providerTurnSettlementProjection.observe(chunk)
    markAdmittedChatTurnStreamStarted(admittedTurnProjection)
    emitProviderStreamStart()
    if (providerAttemptAttribution.canFlushCoreAttempt()) {
      providerAttemptAttribution.flush()
    }
    if (chunk.type !== 'tool_call_delta') responseProjectionCoalescer?.flushToolArguments()
    switch (chunk.type) {
      case 'metadata': {
        if (shouldFlushProjectionBeforeMetadata(chunk.meta)) {
          responseProjectionCoalescer?.flush()
        }
        contextCompactionTelemetry.observeProviderMetadata(chunk.meta)
        const usage = chunk.meta.providerUsage
        const wireEvidence = providerAttemptAttribution.providerWireCacheEvidence(usage)
        if (wireEvidence?.reasoningTierChange && usage?.scope === 'request') {
          const request = usage.requests?.find(item => item.requestSequence === usage.requestSequence)
          if (request && request.providerRequestId === usage.providerRequestId) {
            tierDiagnostics.observe(request, wireEvidence.reasoningTierChange)
          }
        }
        const attributed = buildChatDispatchCacheAttributionMetadata(
          chunk.meta,
          input.mirrorSnapshot,
          providerAttemptAttribution.providerPayloadFirstDiff(),
          wireEvidence,
        )
        if (usageContext) {
          try { annotateUsage(usageContext.database, usageContext.runId, attributed) }
          catch { /* Local diagnostics must not interrupt the response. */ }
        }
        mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
          sessionId: params.sessionId,
          meta: attachProviderContextAccountingMetadata(
            attachProviderStatsRequestIdentity(
              attributed,
              params,
            ),
            params,
            mainContextWindowCapability,
            response.toolCallObserved ? 'unbounded_tool_loop' : 'whole_message',
          ),
          responseRoutingMeta,
          emitResponses: params.emitResponses !== false,
        }))
        break
      }

      case 'done':
        outcome.completed = true
        outcome.turnOutcome = chunk.outcome
        outcome.retryCheckpointId = chunk.retryCheckpointId
        if (pluginTurn) pluginTurn.finishReason = chunk.finishReason
        setAdmittedChatTurnFinishReason(admittedTurnProjection, chunk.finishReason)
        input.sealEvidence()
        responseProjectionCoalescer?.dispose(true)
        providerThinkingProjectionDiagnostic.emit()
        if (win && params.emitResponses !== false) {
          emitRendererChatResponse(win, {
            type: 'response',
            content: '',
            isComplete: true,
            ...(chunk.finishReason ? { finishReason: chunk.finishReason } : {}),
            sessionId: params.sessionId,
            ...responseRoutingMeta,
          })
          input.onTerminalResponseEmitted()
        }
        break

      case 'error':
        responseProjectionCoalescer?.dispose(true)
        if (isUserCancelledChunk(chunk.content)) {
          outcome.latestContinuationDecision = createRuntimeContinuationDecision({ reason: 'user_interrupt' })
          if (win && params.emitResponses !== false) {
            emitRendererChatResponse(win, {
              type: 'response',
              content: '',
              isComplete: true,
              finishReason: 'cancelled',
              sessionId: params.sessionId,
              ...responseRoutingMeta,
            })
            input.onTerminalResponseEmitted()
          }
        } else {
          const providerErrorCode = chunk.code ?? 'ai_error'
          const recoveryPolicy = chunk.recoveryPolicy ?? createProviderErrorRecoveryPolicy({
            provider: params.apiProvider ?? params.backendType,
            model: params.model,
            message: chunk.content,
            code: providerErrorCode,
            status: chunk.status,
            providerCode: chunk.code,
            requestScope: 'chat',
          })
          outcome.latestContinuationDecision = createRuntimeContinuationDecision({ reason: 'provider_error' })
          if (win && params.emitResponses !== false) {
            emitRendererChatResponse(win, {
              type: 'error',
              code: providerErrorCode,
              sessionId: params.sessionId,
              message: chunk.content,
              recoveryPolicy,
              ...(chunk.modelCapability ? { modelCapability: chunk.modelCapability } : {}),
              ...responseRoutingMeta,
            })
            input.onTerminalResponseEmitted()
          }
          return {
            ok: false as const,
            errorCode: providerErrorCode,
            errorMessage: chunk.content,
            recoveryPolicy,
            ...(chunk.modelCapability ? { modelCapability: chunk.modelCapability } : {}),
            assistantResponseText: response.text,
            continuationDecision: outcome.latestContinuationDecision,
          }
        }
        return {
          ok: false as const,
          errorCode: chunk.code ?? 'ai_error',
          errorMessage: chunk.content,
          assistantResponseText: response.text,
          continuationDecision: outcome.latestContinuationDecision,
        }
      default:
        projectProgress(chunk)
    }
  }

  return { observe, outcome, flushTierDiagnostics: tierDiagnostics.flush }
}
