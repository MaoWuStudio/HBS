// SPDX-License-Identifier: MPL-2.0
/** HBS-only runtime checkpoint lifecycle for legacy transcript turns. */

import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'
import type { RuntimeVerificationPolicy } from '@shared/runtime/governance/runtimeQualityGate'
import {
  createRuntimeTurnCheckpoint,
  isRuntimeTurnCheckpointRecoverable,
  updateRuntimeTurnCheckpointLongTaskHarness,
  updateRuntimeTurnCheckpointStatus,
  type RuntimeTurnCheckpointSnapshot,
  type RuntimeTurnCheckpointStatus,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import { buildRuntimeLongTaskHarnessActionHints } from '@shared/runtime/long-tasks/runtimeLongTaskHarnessActionHints'
import { buildRuntimeLongTaskToolReconciliationFromRuntime } from '@shared/runtime/long-tasks/runtimeLongTaskToolReconciliation'
import { buildRuntimeLongTaskFinalAnswerSoftGuard } from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerSoftGuard'
import { buildRuntimeLongTaskFinalAnswerHardGateDryRun } from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  buildRuntimeLongTaskCompletionClaimDetection,
  isRuntimeLongTaskCompletionClaimMismatchDetection,
} from '@shared/runtime/long-tasks/runtimeLongTaskCompletionClaimDetector'
import { buildRuntimeLongTaskDecisionSnapshot } from '@shared/runtime/long-tasks/runtimeLongTaskDecisionSnapshot'
import { buildRuntimeLongTaskFinalAnswerDeclarationRequirement } from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerDeclarationRequirement'
import type { RuntimeLongTaskAuthorityEvidenceSource } from '@shared/runtime/runtimeLongTaskAuthorityEvidenceSource'
import type { RuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { RuntimeTodoList } from '@shared/runtime/runtimeTodos'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { readRuntimeTodoList } from '../../harness/long-tasks/runtime-todo-store'
import { readRuntimeVerificationPolicy } from '../../harness/long-tasks/runtime-quality-gate-store'
import {
  buildRuntimeLongTaskHarnessRuntimeContext,
  type RuntimeLongTaskHarnessRuntimeContext,
} from '../../harness/long-tasks/runtime-long-task-harness-runtime-context'
import {
  createRuntimeContinuationDecision,
  type RuntimeContinuationDecision,
  type RuntimeContinuationReason,
} from '../../harness/sessions/runtime-continuation-decision'
import {
  buildRuntimeLongTaskAuthorityEvidenceTurnSample,
  type RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput,
} from '../../harness/long-tasks/runtime-long-task-authority-evidence-turn-sampler'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import {
  estimateRuntimePromptTokensWithVcr,
  mapHarnessToolResultToAuthorityEvidenceSamplerEvent,
  persistRuntimeTurnCheckpointSafely,
  recordRuntimeTurnCheckpointTombstoneSafely,
} from '../dispatch/chat-dispatch-support'

export interface LegacyRuntimeTurnCheckpointLifecycleInput {
  contextOwner: 'legacy' | 'harness_core'
  params: Pick<
    DispatchChatParams,
    'sessionId' | 'backendType' | 'apiProvider' | 'model' | 'rawUserContent' | 'content'
  >
  workspacePath?: string
  runtimeAuthorityGeneration: number
  previousCheckpoint?: RuntimeTurnCheckpointSnapshot | null
  recoveryPromptInjected: boolean
  historyMessageCount: number
  retainedMessageCount: number
  estimatedInputTokens: number
  estimatedRetainedTokens: number
  compactionSegmentId?: string
  systemPrompt: string
  runtimeHydrationMetadata?: unknown
  runtimeTodoList?: RuntimeTodoList | null
  runtimeVerificationPolicy?: RuntimeVerificationPolicy | null
  longTaskRuntimeContext: RuntimeLongTaskHarnessRuntimeContext
  getAssistantResponseText: () => string
}

export interface LegacyRuntimeTurnCheckpointLifecycle {
  checkpointRefs: () => string[]
  createContinuationDecision: (reason: RuntimeContinuationReason) => RuntimeContinuationDecision
  recordToolResult: (toolResult: RuntimeHarnessToolResult | null | undefined) => void
  finalize: (
    status: RuntimeTurnCheckpointStatus,
    options?: {
      errorMessage?: string
      reason?: string
      recoveryPolicy?: RuntimeRecoveryPolicy
    },
  ) => void
}

export function createLegacyRuntimeTurnCheckpointLifecycle(
  input: Readonly<LegacyRuntimeTurnCheckpointLifecycleInput>,
): LegacyRuntimeTurnCheckpointLifecycle {
  let runtimeLongTaskActionHints = input.contextOwner === 'legacy'
    ? buildRuntimeLongTaskHarnessActionHints({
        existing: input.previousCheckpoint?.longTaskHarness,
      })
    : undefined
  let checkpoint = input.contextOwner === 'legacy'
    ? createRuntimeTurnCheckpoint({
        sessionId: input.params.sessionId,
        workspacePath: input.workspacePath,
        backendType: input.params.backendType,
        apiProvider: input.params.apiProvider,
        model: input.params.model,
        historyMessageCount: input.historyMessageCount,
        retainedMessageCount: input.retainedMessageCount,
        estimatedInputTokens: input.estimatedInputTokens,
        estimatedRetainedTokens: input.estimatedRetainedTokens
          + estimateRuntimePromptTokensWithVcr(input.systemPrompt, 'chat_checkpoint_system_prompt'),
        compactionSegmentIds: input.compactionSegmentId ? [input.compactionSegmentId] : [],
        supersedesCheckpointIds: isRuntimeTurnCheckpointRecoverable(input.previousCheckpoint)
          ? [input.previousCheckpoint.id]
          : [],
        recoverySourceCheckpointId: input.recoveryPromptInjected
          ? input.previousCheckpoint?.id
          : undefined,
        recoveryPromptInjectedAt: input.recoveryPromptInjected ? Date.now() : undefined,
        currentUserContent: input.params.rawUserContent ?? input.params.content,
        longTaskHarness: runtimeLongTaskActionHints,
      })
    : null
  let finalized = false
  const toolResults: RuntimeHarnessToolResult[] = []
  const authorityEvidenceEvents: RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput[] = []

  if (checkpoint) {
    recordRuntimeTurnCheckpointTombstoneSafely({
      checkpoint: isRuntimeTurnCheckpointRecoverable(input.previousCheckpoint)
        ? input.previousCheckpoint
        : null,
      workspacePath: input.workspacePath,
      supersededByCheckpointId: checkpoint.id,
      reason: 'new_runtime_turn_took_ownership',
    })
    persistRuntimeTurnCheckpointSafely(
      checkpoint,
      input.workspacePath,
      input.runtimeAuthorityGeneration,
    )
  }

  const recordToolResult = (toolResult: RuntimeHarnessToolResult | null | undefined) => {
    if (!toolResult || !checkpoint || finalized) return
    toolResults.push(toolResult)
    try {
      authorityEvidenceEvents.push(mapHarnessToolResultToAuthorityEvidenceSamplerEvent(toolResult))
    } catch {
      // Observe-only sampler failures must not affect the runtime turn.
    }
    const nextHints = buildRuntimeLongTaskHarnessActionHints({
      existing: runtimeLongTaskActionHints,
      toolResults: [toolResult],
    })
    if (!nextHints) return
    runtimeLongTaskActionHints = nextHints
    checkpoint = updateRuntimeTurnCheckpointLongTaskHarness(checkpoint, nextHints)
  }

  const finalize: LegacyRuntimeTurnCheckpointLifecycle['finalize'] = (status, options = {}) => {
    if (!checkpoint || finalized) return
    const finalRuntimeHydrationMetadata = getSessionMetadata(input.params.sessionId)
      ?? input.runtimeHydrationMetadata
    const finalRuntimeTodoList = readRuntimeTodoList(input.params.sessionId)
      ?? input.runtimeTodoList
    const finalRuntimeVerificationPolicy = readRuntimeVerificationPolicy(input.params.sessionId)
      ?? input.runtimeVerificationPolicy
    const finalLongTaskRuntimeContext = buildRuntimeLongTaskHarnessRuntimeContext({
      metadata: finalRuntimeHydrationMetadata,
      runtimeTodoList: finalRuntimeTodoList,
      runtimeVerificationPolicy: finalRuntimeVerificationPolicy,
      previousCheckpoint: input.previousCheckpoint,
      staleChecked: false,
      lastSafeActionRef: runtimeLongTaskActionHints?.lastSafeActionRef,
      sideEffectRefs: runtimeLongTaskActionHints?.sideEffectRefs,
    })
    const longTaskToolReconciliation = toolResults.length
      ? buildRuntimeLongTaskToolReconciliationFromRuntime({
          toolResults,
          todoList: finalRuntimeTodoList,
          qualityGate: finalRuntimeVerificationPolicy,
          isMultiStepTask: Boolean(
            finalLongTaskRuntimeContext.safeResumeContext
              ?? input.longTaskRuntimeContext.safeResumeContext,
          ),
        })
      : undefined
    const assistantResponseText = input.getAssistantResponseText()
    const longTaskFinalAnswerGuard = buildRuntimeLongTaskFinalAnswerSoftGuard({
      safeResumeContext: finalLongTaskRuntimeContext.safeResumeContext
        ?? input.longTaskRuntimeContext.safeResumeContext,
      finalAnswerContract: finalLongTaskRuntimeContext.finalAnswerContract
        ?? input.longTaskRuntimeContext.finalAnswerContract,
      longTaskReadback: finalLongTaskRuntimeContext.longTaskReadback
        ?? input.longTaskRuntimeContext.longTaskReadback,
      assistantResponseText,
      source: 'runtime_finalizer',
    })
    const longTaskFinalAnswerHardGateDryRun = buildRuntimeLongTaskFinalAnswerHardGateDryRun({
      softGuard: longTaskFinalAnswerGuard,
    })
    const candidateCompletionClaimDetection = longTaskFinalAnswerGuard
      || longTaskFinalAnswerHardGateDryRun
      ? buildRuntimeLongTaskCompletionClaimDetection({
          finalAnswerText: assistantResponseText,
          softGuard: longTaskFinalAnswerGuard,
          hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
        })
      : undefined
    const longTaskFinalAnswerCompletionClaimDetection =
      isRuntimeLongTaskCompletionClaimMismatchDetection(candidateCompletionClaimDetection)
        ? candidateCompletionClaimDetection
        : undefined
    const longTaskDecisionSnapshot = buildRuntimeLongTaskDecisionSnapshot({
      safeResumeContext: finalLongTaskRuntimeContext.safeResumeContext
        ?? input.longTaskRuntimeContext.safeResumeContext,
      finalAnswerContract: finalLongTaskRuntimeContext.finalAnswerContract
        ?? input.longTaskRuntimeContext.finalAnswerContract,
      finalAnswerSoftGuard: longTaskFinalAnswerGuard,
      hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
      completionClaimDetection: longTaskFinalAnswerCompletionClaimDetection,
      longTaskReadback: finalLongTaskRuntimeContext.longTaskReadback
        ?? input.longTaskRuntimeContext.longTaskReadback,
      toolReconciliation: longTaskToolReconciliation,
    })
    const longTaskFinalAnswerDeclarationRequirement =
      buildRuntimeLongTaskFinalAnswerDeclarationRequirement({
        featureFlag: 'observe_only',
        finalAnswerText: assistantResponseText,
        softGuard: longTaskFinalAnswerGuard,
        hardGateDryRun: longTaskFinalAnswerHardGateDryRun,
        completionClaimDetection: longTaskFinalAnswerCompletionClaimDetection,
        decisionSnapshot: longTaskDecisionSnapshot,
      })
    let longTaskAuthorityEvidenceSource: RuntimeLongTaskAuthorityEvidenceSource | undefined
    try {
      longTaskAuthorityEvidenceSource = buildRuntimeLongTaskAuthorityEvidenceTurnSample({
        turnCheckpointId: checkpoint.id,
        events: authorityEvidenceEvents,
      }).authorityEvidenceSource
    } catch {
      // Observe-only sampler failures must fail open and never affect checkpoint finalization.
    }
    checkpoint = updateRuntimeTurnCheckpointStatus(checkpoint, status, {
      responseText: assistantResponseText,
      ...options,
      longTaskHarness: runtimeLongTaskActionHints,
      longTaskFinalAnswerGuard,
      longTaskFinalAnswerHardGateDryRun,
      longTaskFinalAnswerCompletionClaimDetection,
      longTaskToolReconciliation,
      longTaskDecisionSnapshot,
      longTaskFinalAnswerDeclarationRequirement,
      longTaskAuthorityEvidenceSource,
    })
    finalized = true
    persistRuntimeTurnCheckpointSafely(
      checkpoint,
      input.workspacePath,
      input.runtimeAuthorityGeneration,
    )
  }

  return {
    checkpointRefs: () => checkpoint ? [`runtime-turn:${checkpoint.id}`] : [],
    createContinuationDecision: (reason) => createRuntimeContinuationDecision({
      reason,
      pending: {
        checkpointRefs: checkpoint ? [`runtime-turn:${checkpoint.id}`] : [],
      },
    }),
    recordToolResult,
    finalize,
  }
}
