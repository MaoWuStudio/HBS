// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeLongTaskFinalAnswerContract,
  sanitizeRuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerContract,
} from '@shared/runtime/long-tasks/runtimeLongTaskFinalAnswerContract'
import {
  evaluateRuntimeLongTaskHarnessContract,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessContract'
import {
  buildRuntimeLongTaskHarnessReadbackCard,
  sanitizeRuntimeLongTaskHarnessReadbackCard,
  type RuntimeLongTaskHarnessReadbackCard,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessReadback'
import {
  buildRuntimeLongTaskHarnessResumeContext,
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessResumeContext'
import {
  buildRuntimeLongTaskHarnessContractInput,
} from './runtime-long-task-harness-snapshot'
import {
  sanitizeRuntimeLongTaskHarnessActionHints,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessActionHints'
import {
  normalizeRuntimeVerificationPolicy,
  type RuntimeVerificationPolicy,
} from '@shared/runtime/governance/runtimeQualityGate'
import {
  normalizeRuntimeTodoList,
  type RuntimeTodoList,
} from '@shared/runtime/runtimeTodos'
import type { RuntimeTurnCheckpointSnapshot } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'

export interface RuntimeLongTaskHarnessRuntimeContextInput {
  metadata?: unknown
  runtimeTodoList?: unknown
  runtimeVerificationPolicy?: unknown
  previousCheckpoint?: RuntimeTurnCheckpointSnapshot | null
  staleChecked?: boolean
  lastSafeActionRef?: string | null
  sideEffectRefs?: string[]
  isMultiStepTask?: boolean
}

export interface RuntimeLongTaskHarnessRuntimeContext {
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract
  longTaskReadback?: RuntimeLongTaskHarnessReadbackCard
}

export function buildRuntimeLongTaskHarnessRuntimeContext(
  input: RuntimeLongTaskHarnessRuntimeContextInput,
): RuntimeLongTaskHarnessRuntimeContext {
  const todoList = normalizeRuntimeTodoList(input.runtimeTodoList)
  const qualityGate = normalizeRuntimeVerificationPolicy(input.runtimeVerificationPolicy)
  const previousCheckpoint = recoverableCheckpoint(input.previousCheckpoint)
  const hasTodoContext = hasRuntimeTodoContext(todoList)
  const hasQualityGateContext = hasRuntimeQualityGateContext(qualityGate)
  const hasCheckpointContext = Boolean(previousCheckpoint)
  const checkpointHints = sanitizeRuntimeLongTaskHarnessActionHints(previousCheckpoint?.longTaskHarness)
  const lastSafeActionRef = input.lastSafeActionRef !== undefined
    ? input.lastSafeActionRef
    : checkpointHints?.lastSafeActionRef
  const sideEffectRefs = mergeStringLists(checkpointHints?.sideEffectRefs, input.sideEffectRefs)

  if (!hasTodoContext && !hasQualityGateContext && !hasCheckpointContext) {
    return {}
  }

  const contractInput = buildRuntimeLongTaskHarnessContractInput({
    isMultiStepTask: input.isMultiStepTask ?? (hasTodoContext || hasQualityGateContext || hasCheckpointContext),
    todoList: hasTodoContext ? todoList : null,
    qualityGate: hasQualityGateContext ? qualityGate : null,
    checkpoint: previousCheckpoint,
    checkpointOptions: previousCheckpoint
      ? {
          staleChecked: input.staleChecked,
          lastSafeActionRef,
          sideEffectRefs,
        }
      : undefined,
  })
  const evaluation = evaluateRuntimeLongTaskHarnessContract(contractInput)
  const resumeContext = buildRuntimeLongTaskHarnessResumeContext({
    contractInput,
    evaluation,
    checkpoint: previousCheckpoint,
    staleChecked: input.staleChecked,
    lastSafeActionRef,
    sideEffectRefs,
  })
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(resumeContext.safeResumeContext)
  if (!safeResumeContext) {
    return {}
  }

  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(
    buildRuntimeLongTaskFinalAnswerContract({ evaluation, safeResumeContext }),
  )
  const longTaskReadback = sanitizeRuntimeLongTaskHarnessReadbackCard(
    buildRuntimeLongTaskHarnessReadbackCard({
      safeResumeContext,
      finalAnswerContract,
    }),
  )

  return {
    safeResumeContext,
    ...(finalAnswerContract ? { finalAnswerContract } : {}),
    ...(longTaskReadback ? { longTaskReadback } : {}),
  }
}

function hasRuntimeTodoContext(todoList: RuntimeTodoList | null) {
  return Boolean(todoList?.items.length)
}

function hasRuntimeQualityGateContext(policy: RuntimeVerificationPolicy | null) {
  return Boolean(policy && (
    policy.checks.length > 0
    || policy.status === 'pending'
    || policy.status === 'running'
    || policy.status === 'failed'
    || policy.status === 'blocked'
  ))
}

function recoverableCheckpoint(
  checkpoint: RuntimeTurnCheckpointSnapshot | null | undefined,
): RuntimeTurnCheckpointSnapshot | null {
  if (!checkpoint || checkpoint.supersededByCheckpointId || checkpoint.status === 'superseded') {
    return null
  }
  return checkpoint.status === 'running'
    || checkpoint.status === 'failed'
    || checkpoint.status === 'cancelled'
    ? checkpoint
    : null
}

function mergeStringLists(
  left: string[] | undefined,
  right: string[] | undefined,
) {
  const merged = [...(left ?? []), ...(right ?? [])]
    .map((item) => item.trim())
    .filter(Boolean)
  return merged.length ? [...new Set(merged)] : undefined
}
