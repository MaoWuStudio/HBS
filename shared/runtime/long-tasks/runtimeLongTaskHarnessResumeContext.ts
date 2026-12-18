// SPDX-License-Identifier: MPL-2.0
import {
  evaluateRuntimeLongTaskHarnessContract,
  type RuntimeLongTaskHarnessContractEvaluation,
  type RuntimeLongTaskHarnessContractInput,
  type RuntimeLongTaskHarnessState,
  type RuntimeLongTaskQualityGateSummary,
  type RuntimeLongTaskTodoSnapshot,
} from './runtimeLongTaskHarnessContract'
import type { RuntimeTurnCheckpointSnapshot, RuntimeTurnCheckpointStatus } from './runtimeTurnCheckpoint'

export const RUNTIME_LONG_TASK_HARNESS_RESUME_CONTEXT_SCHEMA_VERSION = '2026-06-11.long-task-harness-resume-context.v1' as const

export interface RuntimeLongTaskHarnessResumeContextInput {
  contractInput: RuntimeLongTaskHarnessContractInput
  evaluation?: RuntimeLongTaskHarnessContractEvaluation
  checkpoint?: RuntimeTurnCheckpointSnapshot | null
  staleChecked?: boolean
  lastSafeActionRef?: string | null
  sideEffectRefs?: string[]
}

export interface RuntimeLongTaskHarnessResumeTodoContext {
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  blocked: number
  skipped: number
}

export interface RuntimeLongTaskHarnessResumeQualityGateContext {
  status?: RuntimeLongTaskQualityGateSummary['status']
  required: number
  passed: number
  failed: number
  blocked: number
  pending: number
  running: number
}

export interface RuntimeLongTaskHarnessResumeCheckpointContext {
  status: RuntimeTurnCheckpointStatus
  recoverable: boolean
  staleChecked: boolean
  lastSafeActionKnown: boolean
  superseded: boolean
}

export interface RuntimeLongTaskHarnessSafeResumeContext {
  schemaVersion: typeof RUNTIME_LONG_TASK_HARNESS_RESUME_CONTEXT_SCHEMA_VERSION
  taskState: RuntimeLongTaskHarnessState
  checkpoint?: RuntimeLongTaskHarnessResumeCheckpointContext
  todo?: RuntimeLongTaskHarnessResumeTodoContext
  qualityGate?: RuntimeLongTaskHarnessResumeQualityGateContext
  resume: {
    canResume: boolean
    requirements: string[]
    staleCheckRequired: boolean
    currentStateCheckRequired: boolean
    doNotRepeatSideEffectRefs: string[]
  }
  finalAnswer: {
    requirements: string[]
  }
}

export interface RuntimeLongTaskHarnessResumeContext {
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext
  resumeRequirements: string[]
  staleCheckRequirements: string[]
  currentStateRequirements: string[]
  doNotRepeatSideEffectRefs: string[]
  finalAnswerRequirements: string[]
}

const SAFE_RESUME_TASK_STATES = new Set<RuntimeLongTaskHarnessState>([
  'not_started',
  'running',
  'completed',
  'blocked',
  'unverified',
])

const SAFE_RESUME_CHECKPOINT_STATUSES = new Set<RuntimeTurnCheckpointStatus>([
  'running',
  'completed',
  'failed',
  'cancelled',
  'superseded',
])

const SAFE_RESUME_QUALITY_GATE_STATUSES = new Set<NonNullable<RuntimeLongTaskQualityGateSummary['status']>>([
  'none',
  'pending',
  'planned',
  'running',
  'passed',
  'failed',
  'blocked',
  'skipped',
])

const SAFE_RESUME_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_LONG_TASK_HARNESS_LINE_PATTERNS = [
  /^taskState=(?:not_started|running|completed|blocked|unverified)$/,
  /^checkpoint status=(?:running|completed|failed|cancelled|superseded) recoverable=(?:true|false) staleChecked=(?:true|false) lastSafeActionKnown=(?:true|false) superseded=(?:true|false)$/,
  /^todo total=\d+ completed=\d+ pending=\d+ running=\d+ failed=\d+ blocked=\d+ skipped=\d+$/,
  /^qualityGate status=(?:unknown|none|pending|planned|running|passed|failed|blocked|skipped) required=\d+ passed=\d+ failed=\d+ blocked=\d+ pending=\d+ running=\d+$/,
  /^resume canResume=(?:true|false) staleCheckRequired=(?:true|false) currentStateCheckRequired=(?:true|false)$/,
  /^resumeRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^doNotRepeatSideEffectRefs=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^finalAnswerRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

export function sanitizeRuntimeLongTaskHarnessSafeResumeContext(
  value: unknown,
): RuntimeLongTaskHarnessSafeResumeContext | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_HARNESS_RESUME_CONTEXT_SCHEMA_VERSION) {
    return undefined
  }
  const taskState = readEnum(value.taskState, SAFE_RESUME_TASK_STATES)
  const resume = sanitizeResumeBlock(value.resume)
  const finalAnswer = sanitizeFinalAnswerBlock(value.finalAnswer)
  if (!taskState || !resume || !finalAnswer) {
    return undefined
  }
  const checkpoint = sanitizeResumeCheckpoint(value.checkpoint)
  const todo = sanitizeResumeTodo(value.todo)
  const qualityGate = sanitizeResumeQualityGate(value.qualityGate)
  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_RESUME_CONTEXT_SCHEMA_VERSION,
    taskState,
    ...(checkpoint ? { checkpoint } : {}),
    ...(todo ? { todo } : {}),
    ...(qualityGate ? { qualityGate } : {}),
    resume,
    finalAnswer,
  }
}

export function sanitizeRuntimeLongTaskHarnessLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_LONG_TASK_HARNESS_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

export function buildRuntimeLongTaskHarnessResumeContext(
  input: RuntimeLongTaskHarnessResumeContextInput,
): RuntimeLongTaskHarnessResumeContext {
  const checkpoint = adaptCheckpointForContract(input)
  const contractInput: RuntimeLongTaskHarnessContractInput = {
    ...input.contractInput,
    ...(checkpoint ? { checkpoint } : {}),
  }
  const evaluation = shouldUseProvidedEvaluation(input)
    ? input.evaluation!
    : evaluateRuntimeLongTaskHarnessContract(contractInput)
  const checkpointContext = input.checkpoint
    ? summarizeCheckpoint(input.checkpoint, input)
    : summarizeContractCheckpoint(contractInput.checkpoint)
  const resumeRequirements = new Set(evaluation.resumeRequirements)
  const staleCheckRequirements = new Set<string>()
  const currentStateRequirements = new Set<string>()

  if (checkpointContext?.recoverable && !checkpointContext.staleChecked) {
    resumeRequirements.add('resume.must_refresh_stale_checkpoint_state')
    staleCheckRequirements.add('resume.must_refresh_stale_checkpoint_state')
    currentStateRequirements.add('resume.must_confirm_checkpoint_current_or_stale')
  }
  if (checkpointContext?.recoverable && !checkpointContext.lastSafeActionKnown) {
    resumeRequirements.add('resume.must_identify_last_safe_action')
  }
  if (checkpointContext?.recoverable && evaluation.doNotRepeatSideEffectRefs.length > 0) {
    resumeRequirements.add('resume.must_not_repeat_side_effect_refs')
  }

  const sortedResumeRequirements = [...resumeRequirements].sort()
  const sortedFinalAnswerRequirements = [...new Set(evaluation.finalAnswerRequirements)].sort()
  const doNotRepeatSideEffectRefs = [...new Set(evaluation.doNotRepeatSideEffectRefs)].sort()
  const safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext = {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_RESUME_CONTEXT_SCHEMA_VERSION,
    taskState: evaluation.taskState,
    ...(checkpointContext ? { checkpoint: checkpointContext } : {}),
    ...(summarizeTodo(contractInput.todo) ? { todo: summarizeTodo(contractInput.todo)! } : {}),
    ...(summarizeQualityGate(contractInput.qualityGate) ? { qualityGate: summarizeQualityGate(contractInput.qualityGate)! } : {}),
    resume: {
      canResume: Boolean(checkpointContext?.recoverable)
        && sortedResumeRequirements.length === 0
        && (evaluation.taskState === 'running' || evaluation.taskState === 'unverified'),
      requirements: sortedResumeRequirements,
      staleCheckRequired: staleCheckRequirements.size > 0,
      currentStateCheckRequired: currentStateRequirements.size > 0,
      doNotRepeatSideEffectRefs,
    },
    finalAnswer: {
      requirements: sortedFinalAnswerRequirements,
    },
  }

  return {
    safeResumeContext,
    resumeRequirements: sortedResumeRequirements,
    staleCheckRequirements: [...staleCheckRequirements].sort(),
    currentStateRequirements: [...currentStateRequirements].sort(),
    doNotRepeatSideEffectRefs,
    finalAnswerRequirements: sortedFinalAnswerRequirements,
  }
}

function shouldUseProvidedEvaluation(input: RuntimeLongTaskHarnessResumeContextInput) {
  return Boolean(
    input.evaluation
    && !input.checkpoint
    && input.staleChecked === undefined
    && !input.lastSafeActionRef
    && !input.sideEffectRefs?.length,
  )
}

function adaptCheckpointForContract(
  input: RuntimeLongTaskHarnessResumeContextInput,
): RuntimeLongTaskHarnessContractInput['checkpoint'] {
  if (!input.checkpoint) {
    return overlayContractCheckpoint(input.contractInput.checkpoint, input)
  }
  return {
    status: input.checkpoint.status,
    recoverable: isCheckpointRecoverable(input.checkpoint),
    staleChecked: input.staleChecked,
    ...(input.lastSafeActionRef ? { lastSafeActionRef: 'present' } : {}),
    sideEffectRefs: safeSideEffectRefs(input.sideEffectRefs),
  }
}

function overlayContractCheckpoint(
  checkpoint: RuntimeLongTaskHarnessContractInput['checkpoint'],
  input: RuntimeLongTaskHarnessResumeContextInput,
): RuntimeLongTaskHarnessContractInput['checkpoint'] {
  if (!checkpoint) {
    return undefined
  }
  const next = { ...checkpoint }
  if (input.staleChecked !== undefined) {
    next.staleChecked = input.staleChecked
  }
  if (input.lastSafeActionRef !== undefined) {
    if (input.lastSafeActionRef) {
      next.lastSafeActionRef = 'present'
    } else {
      delete next.lastSafeActionRef
    }
  }
  const mergedSideEffectRefs = mergeStringLists(
    checkpoint.sideEffectRefs,
    safeSideEffectRefs(input.sideEffectRefs),
  )
  if (mergedSideEffectRefs) {
    next.sideEffectRefs = mergedSideEffectRefs
  }
  return next
}

function summarizeCheckpoint(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  input: RuntimeLongTaskHarnessResumeContextInput,
): RuntimeLongTaskHarnessResumeCheckpointContext {
  return {
    status: checkpoint.status,
    recoverable: isCheckpointRecoverable(checkpoint),
    staleChecked: input.staleChecked === true,
    lastSafeActionKnown: Boolean(input.lastSafeActionRef),
    superseded: Boolean(checkpoint.supersededByCheckpointId || checkpoint.status === 'superseded'),
  }
}

function summarizeContractCheckpoint(
  checkpoint: RuntimeLongTaskHarnessContractInput['checkpoint'],
): RuntimeLongTaskHarnessResumeCheckpointContext | undefined {
  if (!checkpoint?.status) {
    return undefined
  }
  const superseded = checkpoint.status === 'superseded'
  return {
    status: checkpoint.status,
    recoverable: checkpoint.recoverable ?? (
      checkpoint.status === 'running'
      || checkpoint.status === 'failed'
      || checkpoint.status === 'cancelled'
    ),
    staleChecked: checkpoint.staleChecked === true,
    lastSafeActionKnown: Boolean(checkpoint.lastSafeActionRef),
    superseded,
  }
}

function summarizeTodo(
  todo: RuntimeLongTaskTodoSnapshot | null | undefined,
): RuntimeLongTaskHarnessResumeTodoContext | undefined {
  if (!todo) {
    return undefined
  }
  if (Array.isArray(todo.items)) {
    return {
      total: todo.items.length,
      completed: todo.items.filter((item) => item.status === 'completed').length,
      pending: todo.items.filter((item) => item.status === 'pending').length,
      running: todo.items.filter((item) => item.status === 'in_progress').length,
      failed: todo.items.filter((item) => item.status === 'failed').length,
      blocked: todo.items.filter((item) => item.status === 'blocked').length,
      skipped: todo.items.filter((item) => item.status === 'skipped').length,
    }
  }
  const completed = nonNegativeInteger(todo.completed)
  const pending = nonNegativeInteger(todo.pending)
  const running = nonNegativeInteger(todo.running)
  const failed = nonNegativeInteger(todo.failed)
  const blocked = nonNegativeInteger(todo.blocked)
  const skipped = nonNegativeInteger(todo.skipped)
  return {
    total: nonNegativeInteger(todo.total) || completed + pending + running + failed + blocked + skipped,
    completed,
    pending,
    running,
    failed,
    blocked,
    skipped,
  }
}

function summarizeQualityGate(
  qualityGate: RuntimeLongTaskQualityGateSummary | null | undefined,
): RuntimeLongTaskHarnessResumeQualityGateContext | undefined {
  if (!qualityGate) {
    return undefined
  }
  if (Array.isArray(qualityGate.checks)) {
    const requiredChecks = qualityGate.checks.filter((check) => check.required !== false)
    return {
      status: qualityGate.status,
      required: requiredChecks.length,
      passed: requiredChecks.filter((check) => check.status === 'passed' || check.status === 'skipped').length,
      failed: requiredChecks.filter((check) => check.status === 'failed').length,
      blocked: requiredChecks.filter((check) => check.status === 'blocked').length,
      pending: requiredChecks.filter((check) => check.status === 'planned').length,
      running: requiredChecks.filter((check) => check.status === 'running').length,
    }
  }
  return {
    status: qualityGate.status,
    required: nonNegativeInteger(qualityGate.required),
    passed: nonNegativeInteger(qualityGate.passed),
    failed: nonNegativeInteger(qualityGate.failed),
    blocked: nonNegativeInteger(qualityGate.blocked),
    pending: nonNegativeInteger(qualityGate.pending),
    running: nonNegativeInteger(qualityGate.running),
  }
}

function isCheckpointRecoverable(checkpoint: RuntimeTurnCheckpointSnapshot) {
  if (checkpoint.supersededByCheckpointId || checkpoint.status === 'superseded') {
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
    .map((ref) => `resume_source:fnv1a32:${hashText(ref)}`)
  return safeRefs?.length ? [...new Set(safeRefs)] : undefined
}

function mergeStringLists(
  current: string[] | undefined,
  incoming: string[] | undefined,
) {
  const merged = [...(current ?? []), ...(incoming ?? [])]
    .map((item) => item.trim())
    .filter(Boolean)
  return merged.length ? [...new Set(merged)] : undefined
}

function nonNegativeInteger(value: number | undefined) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readEnum<T extends string>(value: unknown, values: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function safeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_RESUME_CODE_PATTERN.test(item)))]
}

function sanitizeResumeCheckpoint(value: unknown): RuntimeLongTaskHarnessResumeCheckpointContext | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const status = readEnum(value.status, SAFE_RESUME_CHECKPOINT_STATUSES)
  const recoverable = readBoolean(value.recoverable)
  const staleChecked = readBoolean(value.staleChecked)
  const lastSafeActionKnown = readBoolean(value.lastSafeActionKnown)
  const superseded = readBoolean(value.superseded)
  if (!status || recoverable === undefined || staleChecked === undefined || lastSafeActionKnown === undefined || superseded === undefined) {
    return undefined
  }
  return {
    status,
    recoverable,
    staleChecked,
    lastSafeActionKnown,
    superseded,
  }
}

function sanitizeResumeTodo(value: unknown): RuntimeLongTaskHarnessResumeTodoContext | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  return {
    total: nonNegativeInteger(Number(value.total)),
    completed: nonNegativeInteger(Number(value.completed)),
    pending: nonNegativeInteger(Number(value.pending)),
    running: nonNegativeInteger(Number(value.running)),
    failed: nonNegativeInteger(Number(value.failed)),
    blocked: nonNegativeInteger(Number(value.blocked)),
    skipped: nonNegativeInteger(Number(value.skipped)),
  }
}

function sanitizeResumeQualityGate(value: unknown): RuntimeLongTaskHarnessResumeQualityGateContext | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  return {
    ...(readEnum(value.status, SAFE_RESUME_QUALITY_GATE_STATUSES) ? { status: readEnum(value.status, SAFE_RESUME_QUALITY_GATE_STATUSES) } : {}),
    required: nonNegativeInteger(Number(value.required)),
    passed: nonNegativeInteger(Number(value.passed)),
    failed: nonNegativeInteger(Number(value.failed)),
    blocked: nonNegativeInteger(Number(value.blocked)),
    pending: nonNegativeInteger(Number(value.pending)),
    running: nonNegativeInteger(Number(value.running)),
  }
}

function sanitizeResumeBlock(value: unknown): RuntimeLongTaskHarnessSafeResumeContext['resume'] | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const canResume = readBoolean(value.canResume)
  const staleCheckRequired = readBoolean(value.staleCheckRequired)
  const currentStateCheckRequired = readBoolean(value.currentStateCheckRequired)
  if (canResume === undefined || staleCheckRequired === undefined || currentStateCheckRequired === undefined) {
    return undefined
  }
  return {
    canResume,
    requirements: safeStringList(value.requirements),
    staleCheckRequired,
    currentStateCheckRequired,
    doNotRepeatSideEffectRefs: safeStringList(value.doNotRepeatSideEffectRefs),
  }
}

function sanitizeFinalAnswerBlock(value: unknown): RuntimeLongTaskHarnessSafeResumeContext['finalAnswer'] | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  return {
    requirements: safeStringList(value.requirements),
  }
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
