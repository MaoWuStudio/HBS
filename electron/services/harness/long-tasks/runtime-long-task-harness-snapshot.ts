// SPDX-License-Identifier: MPL-2.0
import {
  evaluateRuntimeLongTaskHarnessContract,
  type RuntimeLongTaskCheckpointSummary,
  type RuntimeLongTaskHarnessContractEvaluation,
  type RuntimeLongTaskHarnessContractInput,
} from '@shared/runtime/long-tasks/runtimeLongTaskHarnessContract'
import {
  summarizeRuntimeVerificationPolicy,
  type RuntimeVerificationPolicy,
} from '@shared/runtime/governance/runtimeQualityGate'
import type { RuntimeTodoList } from '@shared/runtime/runtimeTodos'
import type { RuntimeTurnCheckpointSnapshot } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import type { ToolResultTaxonomyProjection } from '@shared/runtime/tool-results/toolResultTaxonomy'

export interface RuntimeLongTaskCheckpointSnapshotOptions {
  recoverable?: boolean
  staleChecked?: boolean
  lastSafeActionRef?: string | null
  sideEffectRefs?: string[]
}

export interface RuntimeLongTaskHarnessSnapshotInput {
  isMultiStepTask?: boolean
  todoList?: RuntimeTodoList | null
  toolResults?: ToolResultTaxonomyProjection[]
  qualityGate?: RuntimeVerificationPolicy | null
  checkpoint?: RuntimeTurnCheckpointSnapshot | null
  checkpointOptions?: RuntimeLongTaskCheckpointSnapshotOptions
}

export function buildRuntimeLongTaskHarnessContractInput(
  input: RuntimeLongTaskHarnessSnapshotInput,
): RuntimeLongTaskHarnessContractInput {
  return {
    isMultiStepTask: input.isMultiStepTask,
    todo: adaptRuntimeTodoList(input.todoList),
    toolResults: input.toolResults?.map((result) => ({
      status: result.status,
      ok: result.ok,
    })),
    qualityGate: adaptRuntimeVerificationPolicy(input.qualityGate),
    checkpoint: adaptRuntimeTurnCheckpoint(input.checkpoint, input.checkpointOptions),
  }
}

export function evaluateRuntimeLongTaskHarnessSnapshot(
  input: RuntimeLongTaskHarnessSnapshotInput,
): RuntimeLongTaskHarnessContractEvaluation {
  return evaluateRuntimeLongTaskHarnessContract(
    buildRuntimeLongTaskHarnessContractInput(input),
  )
}

function adaptRuntimeTodoList(list: RuntimeTodoList | null | undefined): RuntimeLongTaskHarnessContractInput['todo'] {
  if (!list) {
    return null
  }
  return {
    hasLedger: true,
    items: list.items.map((item) => ({
      id: item.id,
      status: item.status,
    })),
  }
}

function adaptRuntimeVerificationPolicy(
  policy: RuntimeVerificationPolicy | null | undefined,
): RuntimeLongTaskHarnessContractInput['qualityGate'] {
  if (!policy) {
    return null
  }
  const summary = summarizeRuntimeVerificationPolicy(policy)
  if (!summary) {
    return {
      status: policy.status,
      required: 0,
      passed: 0,
      failed: 0,
      blocked: 0,
      pending: 0,
      running: 0,
    }
  }
  return {
    status: summary.status,
    required: summary.required,
    passed: summary.passed,
    failed: summary.failed,
    blocked: summary.blocked,
    pending: summary.pending,
    running: summary.running,
  }
}

function adaptRuntimeTurnCheckpoint(
  checkpoint: RuntimeTurnCheckpointSnapshot | null | undefined,
  options: RuntimeLongTaskCheckpointSnapshotOptions | undefined,
): RuntimeLongTaskCheckpointSummary | null {
  if (!checkpoint) {
    return null
  }
  return {
    status: checkpoint.status,
    recoverable: options?.recoverable ?? isCheckpointRecoverable(checkpoint),
    staleChecked: options?.staleChecked,
    ...(options?.lastSafeActionRef ? { lastSafeActionRef: 'present' } : {}),
    sideEffectRefs: safeSideEffectRefs(options?.sideEffectRefs),
  }
}

function isCheckpointRecoverable(checkpoint: RuntimeTurnCheckpointSnapshot) {
  if (checkpoint.supersededByCheckpointId) {
    return false
  }
  return checkpoint.status === 'running'
    || checkpoint.status === 'failed'
    || checkpoint.status === 'cancelled'
}

function safeSideEffectRefs(refs: string[] | undefined) {
  const safeRefs = refs
    ?.map((ref) => ref.trim())
    .filter(Boolean)
    .map((ref) => `source:fnv1a32:${hashText(ref)}`)
  return safeRefs?.length ? [...new Set(safeRefs)] : undefined
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
