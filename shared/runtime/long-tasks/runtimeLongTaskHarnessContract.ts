// SPDX-License-Identifier: MPL-2.0
import type { RuntimeVerificationPolicyStatus, RuntimeQualityGateStatus } from '../governance/runtimeQualityGate'
import type { RuntimeHarnessToolResultStatus, RuntimeHarnessSideEffectState } from '../runtimeHarnessToolResult'
import type { RuntimeTodoStatus } from '../runtimeTodos'
import type { RuntimeTurnCheckpointStatus } from './runtimeTurnCheckpoint'
import type { ToolResultTaxonomyStatus } from '../tool-results/toolResultTaxonomy'

export type RuntimeLongTaskHarnessState =
  | 'not_started'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'unverified'

export type RuntimeLongTaskToolResultStatus =
  | ToolResultTaxonomyStatus
  | RuntimeHarnessToolResultStatus
  | 'failed'

export interface RuntimeLongTaskTodoItemSnapshot {
  id?: string
  status: RuntimeTodoStatus
}

export interface RuntimeLongTaskTodoSnapshot {
  hasLedger?: boolean
  total?: number
  completed?: number
  pending?: number
  running?: number
  failed?: number
  blocked?: number
  skipped?: number
  items?: RuntimeLongTaskTodoItemSnapshot[]
}

export interface RuntimeLongTaskToolResultSummary {
  status: RuntimeLongTaskToolResultStatus
  ok?: boolean
  idempotencyKey?: string
  sideEffectRef?: string
  sideEffectState?: RuntimeHarnessSideEffectState
}

export interface RuntimeLongTaskQualityGateCheckSummary {
  status: RuntimeQualityGateStatus
  required?: boolean
}

export interface RuntimeLongTaskQualityGateSummary {
  status?: RuntimeVerificationPolicyStatus | RuntimeQualityGateStatus | 'pending'
  required?: number
  passed?: number
  failed?: number
  blocked?: number
  pending?: number
  running?: number
  checks?: RuntimeLongTaskQualityGateCheckSummary[]
}

export interface RuntimeLongTaskCheckpointSummary {
  status?: RuntimeTurnCheckpointStatus
  recoverable?: boolean
  staleChecked?: boolean
  lastSafeActionRef?: string
  sideEffectRefs?: string[]
}

export interface RuntimeLongTaskHarnessContractInput {
  isMultiStepTask?: boolean
  todo?: RuntimeLongTaskTodoSnapshot | null
  toolResults?: RuntimeLongTaskToolResultSummary[]
  qualityGate?: RuntimeLongTaskQualityGateSummary | null
  checkpoint?: RuntimeLongTaskCheckpointSummary | null
}

export interface RuntimeLongTaskHarnessContractEvaluation {
  taskState: RuntimeLongTaskHarnessState
  missingInvariants: string[]
  finalAnswerRequirements: string[]
  resumeRequirements: string[]
  doNotRepeatSideEffectRefs: string[]
}

interface TodoCounts {
  hasLedger: boolean
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  blocked: number
  skipped: number
}

const BLOCKING_TOOL_STATUSES = new Set<RuntimeLongTaskToolResultStatus>([
  'blocked',
  'denied',
  'failed',
  'failed_terminal',
  'needs_observation',
  'needs_user',
  'requires_candidate',
  'requires_observation',
  'requires_target',
  'unavailable',
])

const UNVERIFIED_TOOL_STATUSES = new Set<RuntimeLongTaskToolResultStatus>([
  'failed_retryable',
  'interrupted',
  'partial',
  'stale',
])

export function evaluateRuntimeLongTaskHarnessContract(
  input: RuntimeLongTaskHarnessContractInput,
): RuntimeLongTaskHarnessContractEvaluation {
  const missingInvariants = new Set<string>()
  const resumeRequirements = new Set<string>()
  const finalAnswerRequirements = new Set<string>()
  const doNotRepeatSideEffectRefs = collectDoNotRepeatSideEffectRefs(input)
  const todos = summarizeTodoSnapshot(input.todo)
  const toolState = evaluateToolResults(input.toolResults ?? [], missingInvariants)
  const qualityState = evaluateQualityGate(input.qualityGate, missingInvariants)

  if (input.isMultiStepTask && !todos.hasLedger) {
    missingInvariants.add('runtime_todo.ledger_required')
  }
  if (todos.pending > 0 || todos.running > 0) {
    missingInvariants.add('runtime_todo.open_items_remaining')
  }
  if (todos.failed > 0) {
    missingInvariants.add('runtime_todo.failed_items_present')
  }
  if (todos.blocked > 0) {
    missingInvariants.add('runtime_todo.blocked_items_present')
  }

  evaluateCheckpoint(input.checkpoint, resumeRequirements, doNotRepeatSideEffectRefs)

  const taskState = selectTaskState({
    isMultiStepTask: input.isMultiStepTask === true,
    todos,
    toolState,
    qualityState,
  })

  addFinalAnswerRequirements(taskState, finalAnswerRequirements)
  if (input.isMultiStepTask && !todos.hasLedger) {
    finalAnswerRequirements.add('final_answer.must_not_claim_completed_without_ledger')
  }
  if (qualityState === 'unverified') {
    finalAnswerRequirements.add('final_answer.must_state_unverified_quality_gate')
  }
  if (toolState === 'blocked' || toolState === 'unverified') {
    finalAnswerRequirements.add('final_answer.must_report_unresolved_tool_result')
  }

  return {
    taskState,
    missingInvariants: [...missingInvariants].sort(),
    finalAnswerRequirements: [...finalAnswerRequirements].sort(),
    resumeRequirements: [...resumeRequirements].sort(),
    doNotRepeatSideEffectRefs,
  }
}

function summarizeTodoSnapshot(todo: RuntimeLongTaskTodoSnapshot | null | undefined): TodoCounts {
  if (!todo) {
    return {
      hasLedger: false,
      total: 0,
      completed: 0,
      pending: 0,
      running: 0,
      failed: 0,
      blocked: 0,
      skipped: 0,
    }
  }
  if (Array.isArray(todo.items)) {
    return {
      hasLedger: todo.hasLedger !== false,
      total: todo.items.length,
      completed: countTodoStatus(todo.items, 'completed'),
      pending: countTodoStatus(todo.items, 'pending'),
      running: countTodoStatus(todo.items, 'in_progress'),
      failed: countTodoStatus(todo.items, 'failed'),
      blocked: countTodoStatus(todo.items, 'blocked'),
      skipped: countTodoStatus(todo.items, 'skipped'),
    }
  }
  const completed = nonNegativeInteger(todo.completed)
  const pending = nonNegativeInteger(todo.pending)
  const running = nonNegativeInteger(todo.running)
  const failed = nonNegativeInteger(todo.failed)
  const blocked = nonNegativeInteger(todo.blocked)
  const skipped = nonNegativeInteger(todo.skipped)
  const total = nonNegativeInteger(todo.total) || completed + pending + running + failed + blocked + skipped
  return {
    hasLedger: todo.hasLedger !== false && total > 0,
    total,
    completed,
    pending,
    running,
    failed,
    blocked,
    skipped,
  }
}

function countTodoStatus(items: RuntimeLongTaskTodoItemSnapshot[], status: RuntimeTodoStatus) {
  return items.filter((item) => item.status === status).length
}

function evaluateToolResults(
  toolResults: RuntimeLongTaskToolResultSummary[],
  missingInvariants: Set<string>,
): RuntimeLongTaskHarnessState {
  let state: RuntimeLongTaskHarnessState = 'completed'
  for (const result of toolResults) {
    if (
      BLOCKING_TOOL_STATUSES.has(result.status)
      || (result.ok === false && !UNVERIFIED_TOOL_STATUSES.has(result.status))
    ) {
      missingInvariants.add('tool_result.unresolved_blocking_result')
      state = 'blocked'
      continue
    }
    if (UNVERIFIED_TOOL_STATUSES.has(result.status)) {
      missingInvariants.add('tool_result.requires_reconciliation')
      if (state !== 'blocked') {
        state = 'unverified'
      }
    }
  }
  return state
}

function evaluateQualityGate(
  qualityGate: RuntimeLongTaskQualityGateSummary | null | undefined,
  missingInvariants: Set<string>,
): RuntimeLongTaskHarnessState {
  if (!qualityGate) {
    return 'completed'
  }
  const counts = summarizeQualityGate(qualityGate)
  if (counts.failed > 0 || counts.blocked > 0 || qualityGate.status === 'failed' || qualityGate.status === 'blocked') {
    missingInvariants.add('quality_gate.required_checks_failed_or_blocked')
    return 'blocked'
  }
  if (
    counts.pending > 0
    || counts.running > 0
    || qualityGate.status === 'pending'
    || qualityGate.status === 'running'
    || qualityGate.status === 'planned'
  ) {
    missingInvariants.add('quality_gate.required_checks_unverified')
    return 'unverified'
  }
  if (counts.required > 0 && counts.passed < counts.required) {
    missingInvariants.add('quality_gate.required_checks_unverified')
    return 'unverified'
  }
  return 'completed'
}

function summarizeQualityGate(qualityGate: RuntimeLongTaskQualityGateSummary) {
  if (Array.isArray(qualityGate.checks)) {
    const requiredChecks = qualityGate.checks.filter((check) => check.required !== false)
    return {
      required: requiredChecks.length,
      passed: countQualityStatus(requiredChecks, 'passed'),
      failed: countQualityStatus(requiredChecks, 'failed'),
      blocked: countQualityStatus(requiredChecks, 'blocked'),
      pending: countQualityStatus(requiredChecks, 'planned'),
      running: countQualityStatus(requiredChecks, 'running'),
    }
  }
  return {
    required: nonNegativeInteger(qualityGate.required),
    passed: nonNegativeInteger(qualityGate.passed),
    failed: nonNegativeInteger(qualityGate.failed),
    blocked: nonNegativeInteger(qualityGate.blocked),
    pending: nonNegativeInteger(qualityGate.pending),
    running: nonNegativeInteger(qualityGate.running),
  }
}

function countQualityStatus(items: RuntimeLongTaskQualityGateCheckSummary[], status: RuntimeQualityGateStatus) {
  return items.filter((item) => item.status === status).length
}

function evaluateCheckpoint(
  checkpoint: RuntimeLongTaskCheckpointSummary | null | undefined,
  resumeRequirements: Set<string>,
  doNotRepeatSideEffectRefs: string[],
) {
  if (!checkpoint) {
    return
  }
  const recoverable = checkpoint.recoverable
    ?? (
      checkpoint.status === 'running'
      || checkpoint.status === 'failed'
      || checkpoint.status === 'cancelled'
    )
  if (!recoverable) {
    return
  }
  if (checkpoint.staleChecked !== true) {
    resumeRequirements.add('resume.must_refresh_stale_checkpoint_state')
  }
  if (!checkpoint.lastSafeActionRef) {
    resumeRequirements.add('resume.must_identify_last_safe_action')
  }
  if (doNotRepeatSideEffectRefs.length > 0) {
    resumeRequirements.add('resume.must_not_repeat_side_effect_refs')
  }
}

function selectTaskState(input: {
  isMultiStepTask: boolean
  todos: TodoCounts
  toolState: RuntimeLongTaskHarnessState
  qualityState: RuntimeLongTaskHarnessState
}): RuntimeLongTaskHarnessState {
  if (input.isMultiStepTask && !input.todos.hasLedger) {
    return 'not_started'
  }
  if (input.todos.failed > 0 || input.todos.blocked > 0) {
    return 'blocked'
  }
  if (
    input.toolState === 'blocked'
    || input.qualityState === 'blocked'
  ) {
    return 'blocked'
  }
  if (input.todos.pending > 0 || input.todos.running > 0) {
    return 'running'
  }
  if (
    input.toolState === 'unverified'
    || input.qualityState === 'unverified'
  ) {
    return 'unverified'
  }
  if (input.todos.hasLedger && input.todos.total > 0 && input.todos.completed + input.todos.skipped >= input.todos.total) {
    return 'completed'
  }
  return input.isMultiStepTask ? 'not_started' : 'running'
}

function addFinalAnswerRequirements(
  taskState: RuntimeLongTaskHarnessState,
  finalAnswerRequirements: Set<string>,
) {
  switch (taskState) {
    case 'completed':
      finalAnswerRequirements.add('final_answer.must_state_completed_with_verification')
      break
    case 'blocked':
      finalAnswerRequirements.add('final_answer.must_state_blocked_and_next_action')
      break
    case 'unverified':
      finalAnswerRequirements.add('final_answer.must_state_unverified_evidence')
      break
    case 'running':
      finalAnswerRequirements.add('final_answer.must_not_claim_completed_while_running')
      break
    case 'not_started':
      finalAnswerRequirements.add('final_answer.must_not_claim_completed_before_start')
      break
  }
}

function collectDoNotRepeatSideEffectRefs(input: RuntimeLongTaskHarnessContractInput) {
  const refs: string[] = []
  for (const result of input.toolResults ?? []) {
    appendHashedRef(refs, 'idempotency', result.idempotencyKey)
    appendHashedRef(refs, 'side_effect', result.sideEffectRef)
  }
  for (const ref of input.checkpoint?.sideEffectRefs ?? []) {
    appendHashedRef(refs, 'checkpoint_side_effect', ref)
  }
  return refs
}

function appendHashedRef(refs: string[], kind: string, value: string | undefined) {
  const normalized = value?.trim()
  if (!normalized) {
    return
  }
  const ref = `${kind}:fnv1a32:${hashText(normalized)}`
  if (!refs.includes(ref)) {
    refs.push(ref)
  }
}

function nonNegativeInteger(value: number | undefined) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : 0
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
