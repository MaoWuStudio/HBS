// SPDX-License-Identifier: MPL-2.0
/** Session routing metadata backfill, provider-not-configured failure, and Stage 12 turn terminal settlement. */

import { HarnessTurnInterruptedError } from '@hongbaoshu/harness-core'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import type { ProviderTurnOutcome } from '@shared/providers/providerActivity'
import {
  createProviderErrorRecoveryPolicy,
  createProviderNotConfiguredRecoveryPolicy,
  RecoveryPolicyError,
} from '@shared/runtime/recoveryPolicy'
import type { ToolExecutionPlan, ToolExecutionPlanInput } from '@shared/tools/toolExecutionPlan'
import type { BrowserWindow } from 'electron'
import type { ProviderManager } from '../../ai/provider-manager'
import type { resolveProviderRuntimeConfigIdentity } from '../../providers/auth/provider-config-identity'
import type { ProviderSessionState } from '../../ai/types'
import { finishComputerUseTurn } from '../../computer-use/computer-use-service'
import type { loadConfig } from '../../config/config-store'
import type { createHarnessCoreProviderTurnSettlementProjectionController } from '../../harness/model-adapters/harness-core-provider-turn-settlement-projection'
import type { createOrchestratorExecutionMonitor } from '../../harness/tool-bindings/orchestrator-tools'
import { isProviderHostedSearchAdmissionReady } from '../../harness/model-adapters/provider-hosted-search-authorization'
import { planProviderHostedSearchUnsupportedFallback } from '../../harness/model-adapters/provider-hosted-search-fallback'
import {
  createRuntimeContinuationDecision,
  type RuntimeContinuationDecision,
} from '../../harness/sessions/runtime-continuation-decision'
import { patchMainSessionMetadataFields } from '../../persistence/database/app-database'
import {
  inheritSessionImageGenerationExecution,
  inheritSessionLiveVoiceExecution,
  inheritSessionSpeechToTextExecution,
  inheritSessionTextToSpeechExecution,
} from '../../persistence/session-modality-preferences'
import { inheritSessionWebSearchExecution } from '../../persistence/session-web-search-preferences'
import type { AdmittedChatTurnProjection } from './chat-active-turn-projection'
import type { acquireChatDispatchRuntimeTaskNotificationContext } from './chat-dispatch-runtime-task-notification'
import type {
  ChatResponseProjectionCoalescer,
  DispatchChatParams,
} from './chat-dispatch-support'
import type { AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'
import { emitRendererChatResponse } from './renderer-chat-response-ipc'

type AppConfig = ReturnType<typeof loadConfig>
type SettlementProjection = ReturnType<typeof createHarnessCoreProviderTurnSettlementProjectionController>
type OrchestratorMonitor = ReturnType<typeof createOrchestratorExecutionMonitor>

export function ensureAdmittedSessionModalityRoutingMetadata<
  TMetadata extends Record<string, unknown> | null | undefined,
>(
  sessionId: string,
  sessionMetadata: TMetadata,
  appConfig: AppConfig,
): TMetadata {
  const missingSessionRoutingMetadata: Record<string, unknown> = {}
  if (sessionMetadata?.webSearchExecution === undefined) {
    missingSessionRoutingMetadata.webSearchExecution = inheritSessionWebSearchExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.webSearchSettings?.execution,
    )
  }
  // The old enum cannot represent a bound channel + model. Backfilling it on a scoped
  // profile would mask its generation route on the very first turn of a legacy chat.
  if (sessionMetadata?.imageGenerationExecution === undefined && sessionMetadata?.generationDefaults === undefined
    && sessionMetadata?.imageGenerationRoute === undefined
    && resolveSessionAgentProfile(sessionMetadata, appConfig.agentProfiles ?? [])?.imageGenerationRoute === undefined) {
    missingSessionRoutingMetadata.imageGenerationExecution = inheritSessionImageGenerationExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.imageGenerationSettings?.execution,
    )
  }
  if (sessionMetadata?.speechToTextExecution === undefined) {
    missingSessionRoutingMetadata.speechToTextExecution = inheritSessionSpeechToTextExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.voiceSettings?.speechToText?.execution,
    )
  }
  if (sessionMetadata?.textToSpeechExecution === undefined) {
    missingSessionRoutingMetadata.textToSpeechExecution = inheritSessionTextToSpeechExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.voiceSettings?.textToSpeech?.execution,
    )
  }
  if (sessionMetadata?.liveVoiceExecution === undefined) {
    missingSessionRoutingMetadata.liveVoiceExecution = inheritSessionLiveVoiceExecution(
      sessionMetadata,
      appConfig.agentProfiles ?? [],
      appConfig.voiceSettings?.live?.execution,
    )
  }
  if (Object.keys(missingSessionRoutingMetadata).length > 0) {
    patchMainSessionMetadataFields(sessionId, { set: missingSessionRoutingMetadata })
    return { ...sessionMetadata, ...missingSessionRoutingMetadata } as TMetadata
  }
  return sessionMetadata
}

export function emitProviderNotConfiguredDispatchFailure(
  win: BrowserWindow | null,
  params: DispatchChatParams,
  admittedTurnProjection: AdmittedChatTurnProjection | undefined,
) {
  const message = params.apiProvider
    ? `${params.apiProvider} API 未配置或缺少认证信息`
    : 'API Provider 未指定，无法发送当前请求'
  const recoveryPolicy = createProviderNotConfiguredRecoveryPolicy({
    provider: params.apiProvider,
    model: params.model,
    reason: message,
    requestScope: 'chat',
  })
  if (win && params.emitResponses !== false) {
    emitRendererChatResponse(win, {
      type: 'error',
      code: 'provider_not_configured',
      sessionId: params.sessionId,
      message,
      recoveryPolicy,
      ...(admittedTurnProjection?.assistantMessageId ? { messageId: admittedTurnProjection.assistantMessageId } : {}),
      ...(params.continuation?.messageId ? { continuationMessageId: params.continuation.messageId } : {}),
    })
  }
  return {
    ok: false as const,
    errorCode: 'provider_not_configured' as const,
    errorMessage: message,
    recoveryPolicy,
    assistantResponseText: '',
  }
}

export function settleAdmittedChatDispatchStreamOutcome(input: Readonly<{
  win: BrowserWindow | null
  params: DispatchChatParams
  completed: boolean
  assistantResponseText: string
  assistantMessageId: string | undefined
  turnOutcome: ProviderTurnOutcome | undefined
  retryCheckpointId: string | undefined
  latestContinuationDecision: RuntimeContinuationDecision | undefined
  responseProjectionCoalescer: ChatResponseProjectionCoalescer | undefined
  transcriptLifecycle: AdmittedChatTranscriptLifecycle
  providerTurnSettlementProjection: SettlementProjection
  responseRoutingMeta: Record<string, unknown>
  toolExecutionPlan: ToolExecutionPlan
  toolExecutionPlanInput: ToolExecutionPlanInput
  hostedSearchAdmission: Parameters<typeof isProviderHostedSearchAdmissionReady>[0]
  searchProviderIdentity: ReturnType<typeof resolveProviderRuntimeConfigIdentity> | undefined
  orchestratorMonitor: OrchestratorMonitor | undefined
  harnessCoreTurnId: string | undefined
  dispatchSignal: AbortSignal | undefined
  onTerminalResponseEmitted: () => void
  terminalFailure: <T extends object>(result: T) => T
}>) {
  const {
    win,
    params,
    completed,
    assistantResponseText,
    assistantMessageId,
    turnOutcome,
    retryCheckpointId,
    responseProjectionCoalescer,
    transcriptLifecycle,
    providerTurnSettlementProjection,
    responseRoutingMeta,
    toolExecutionPlan,
    toolExecutionPlanInput,
    hostedSearchAdmission,
    searchProviderIdentity,
    orchestratorMonitor,
    harnessCoreTurnId,
    dispatchSignal,
    onTerminalResponseEmitted,
    terminalFailure,
  } = input

  if (!completed) {
    responseProjectionCoalescer?.dispose(true)
    if (transcriptLifecycle.selectedWriter === 'harness_core' && !transcriptLifecycle.coreTerminalCommitted) {
      throw new Error('hbs_harness_core_stream_ended_without_terminal_commit')
    }
    const errorCode = 'provider_stream_ended_without_terminal_chunk'
    const message = 'Provider stream ended without a terminal done or error chunk.'
    providerTurnSettlementProjection.observe({
      type: 'error',
      content: message,
      code: errorCode,
    })
    const recoveryPolicy = createProviderErrorRecoveryPolicy({
      provider: params.apiProvider ?? params.backendType,
      model: params.model,
      message,
      code: errorCode,
      requestScope: 'chat',
    })
    const continuationDecision = createRuntimeContinuationDecision({ reason: 'provider_error' })
    if (win && params.emitResponses !== false) {
      emitRendererChatResponse(win, {
        type: 'error',
        code: errorCode,
        sessionId: params.sessionId,
        message,
        recoveryPolicy,
        ...responseRoutingMeta,
      })
      onTerminalResponseEmitted()
    }
    return terminalFailure({
      ok: false as const,
      errorCode,
      errorMessage: message,
      recoveryPolicy,
      assistantResponseText,
      continuationDecision,
    })
  }

  responseProjectionCoalescer?.dispose(true)
  // The model boundary emits this capability-rejection outcome only before
  // the failed sampling produces text, activity, usage or Host tool calls.
  // Earlier, already settled samplings are retained by the Core checkpoint.
  const fallback = retryCheckpointId && !params.samplingRetry?.automaticFallback
    ? planProviderHostedSearchUnsupportedFallback({
        previousPlan: toolExecutionPlan,
        currentInput: toolExecutionPlanInput,
        failedRequestId: retryCheckpointId,
        outcome: turnOutcome,
        failedSamplingHasOutput: false,
        hostSearchAuthorized: isProviderHostedSearchAdmissionReady(hostedSearchAdmission),
        sameProviderRoute: true,
      })
    : undefined
  if (turnOutcome) {
    return terminalFailure({
      ok: false as const,
      assistantResponseText,
      completed,
      outcome: turnOutcome,
      errorCode: turnOutcome.reason,
      errorMessage: turnOutcome.message ?? 'The Provider request did not complete; the available response has been preserved.',
      ...(fallback && assistantMessageId && searchProviderIdentity ? {
        automaticSamplingRetry: {
          requestId: fallback.retryOf,
          assistantMessageId,
          automaticFallback: {
            previousPlan: toolExecutionPlan,
            identity: toolExecutionPlanInput.identity,
            providerIdentity: {
              principalIdentity: searchProviderIdentity.principalIdentity,
              transportIdentity: searchProviderIdentity.transportIdentity,
            },
          },
        },
      } : {}),
      ...(input.latestContinuationDecision ? { continuationDecision: input.latestContinuationDecision } : {}),
    })
  }
  const orchestratorHandoff = orchestratorMonitor && harnessCoreTurnId
    ? orchestratorMonitor.resolveTurnHandoff({
        turnId: harnessCoreTurnId,
        completed,
        aborted: Boolean(dispatchSignal?.aborted),
        assistantResponseText,
      })
    : undefined
  return {
    ok: true as const,
    assistantResponseText,
    completed,
    ...(orchestratorHandoff ? { orchestratorHandoff } : {}),
    ...(input.latestContinuationDecision ? { continuationDecision: input.latestContinuationDecision } : {}),
  }
}

export function handleAdmittedChatDispatchException(input: Readonly<{
  err: unknown
  win: BrowserWindow | null
  params: DispatchChatParams
  assistantResponseText: string
  dispatchSignal: AbortSignal | undefined
  responseProjectionCoalescer: ChatResponseProjectionCoalescer | undefined
  transcriptLifecycle: AdmittedChatTranscriptLifecycle
  providerTurnSettlementProjection: SettlementProjection
  responseRoutingMeta: Record<string, unknown>
  cancelRuntimeTurn: () => ReturnType<typeof import('./chat-dispatch-support').cancelledChatDispatchResult>
  onTerminalResponseEmitted: () => void
  terminalFailure: <T extends object>(result: T) => T
}>) {
  const {
    err,
    win,
    params,
    assistantResponseText,
    dispatchSignal,
    responseProjectionCoalescer,
    transcriptLifecycle,
    providerTurnSettlementProjection,
    responseRoutingMeta,
    cancelRuntimeTurn,
    onTerminalResponseEmitted,
    terminalFailure,
  } = input

  responseProjectionCoalescer?.dispose(true)
  if (
    transcriptLifecycle.selectedWriter === 'harness_core'
    && !(
      dispatchSignal?.aborted
      && !(dispatchSignal.reason instanceof HarnessTurnInterruptedError)
      && transcriptLifecycle.coreTerminalCommitted
    )
  ) {
    throw err
  }
  if (dispatchSignal?.aborted && !(dispatchSignal.reason instanceof HarnessTurnInterruptedError)) {
    providerTurnSettlementProjection.observe({
      type: 'done',
      content: '',
      finishReason: 'cancelled',
    })
    return cancelRuntimeTurn()
  }
  const error = dispatchSignal?.reason instanceof HarnessTurnInterruptedError ? dispatchSignal.reason : err
  const message = error instanceof Error ? error.message : String(error)
  const recoveryPolicy = error instanceof RecoveryPolicyError
    ? error.policy
    : createProviderErrorRecoveryPolicy({
        provider: params.apiProvider ?? params.backendType,
        model: params.model,
        message,
        code: error instanceof HarnessTurnInterruptedError ? error.code : 'internal_error',
        requestScope: 'chat',
      })
  const errorCode = error instanceof RecoveryPolicyError || error instanceof HarnessTurnInterruptedError
    ? error.code
    : 'internal_error'
  providerTurnSettlementProjection.observe({
    type: 'error',
    content: message,
    code: errorCode,
  })
  const continuationDecision = createRuntimeContinuationDecision({ reason: 'provider_error' })
  if (win && params.emitResponses !== false) {
    emitRendererChatResponse(win, {
      type: 'error',
      code: errorCode,
      sessionId: params.sessionId,
      message,
      recoveryPolicy,
      ...responseRoutingMeta,
    })
    onTerminalResponseEmitted()
  }
  return terminalFailure({
    ok: false as const,
    errorCode,
    errorMessage: message,
    recoveryPolicy,
    assistantResponseText,
    continuationDecision,
  })
}

export function finalizeAdmittedChatDispatchTurnResources(input: Readonly<{
  sessionId: string
  unfinishedTurnId: string | undefined
  dispatchSignal: AbortSignal | undefined
  providerTurnSettlementProjection: SettlementProjection
  runtimeTaskNotificationContextLease: ReturnType<typeof acquireChatDispatchRuntimeTaskNotificationContext>
  providerManager: ProviderManager
  persistProviderState: (sessionId: string, state: ProviderSessionState | null) => void
}>): void {
  input.providerTurnSettlementProjection.finalize()
  input.runtimeTaskNotificationContextLease?.rollback()
  // Core settles the exact holder on commit. If it never committed, only
  // release this dispatch's turn, never another turn under the same root.
  if (input.unfinishedTurnId) finishComputerUseTurn(input.sessionId, input.unfinishedTurnId, false)
  if (!input.dispatchSignal?.aborted) {
    let persistedSessionId: string | undefined
    try {
      input.persistProviderState(input.sessionId, input.providerManager.getSessionState(input.sessionId))
      persistedSessionId = input.sessionId
    } catch (error) {
      // Provider continuation metadata is separate from the authoritative Core turn.
      console.warn('[ChatHandler] Provider state persistence failed:', error)
    }
    try {
      input.providerManager.trimIdleSessionProviders?.(8, persistedSessionId)
    } catch (error) {
      console.warn('[ChatHandler] Idle Provider cleanup failed:', error)
    }
  }
}
