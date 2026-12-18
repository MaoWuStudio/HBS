// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshotState,
  type RuntimeLongTaskDecisionSnapshotTaskState,
} from './runtimeLongTaskDecisionSnapshot'
import type { RuntimeLongTaskHarnessState } from './runtimeLongTaskHarnessContract'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'

export const RUNTIME_LONG_TASK_CONTINUATION_SNAPSHOT_SCHEMA_VERSION = '2026-06-18.long-task-continuation-snapshot.v0' as const

export type RuntimeLongTaskContinuationReason =
  | 'user_continue'
  | 'interrupted_turn'
  | 'context_compaction'
  | 'tool_loop_finalization'
  | 'manual_resume'

export type RuntimeLongTaskContinuationTaskState = RuntimeLongTaskHarnessState | 'unknown'

export type RuntimeLongTaskContinuationVerificationState =
  | 'unknown'
  | 'pending'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'unverified'

export interface RuntimeLongTaskContinuationSnapshotInput {
  reason: RuntimeLongTaskContinuationReason
  now?: Date | number | string
  objective?: unknown
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
  decisionSnapshot?: RuntimeLongTaskDecisionSnapshot | null
  checkpointRefs?: readonly unknown[]
  toolResultRefs?: readonly unknown[]
  changedFileRefs?: readonly unknown[]
  verificationRefs?: readonly unknown[]
  blockedRefs?: readonly unknown[]
  doNotRepeatSideEffectRefs?: readonly unknown[]
  nextSteps?: readonly unknown[]
}

export interface RuntimeLongTaskContinuationRefs {
  checkpointRefs: string[]
  toolResultRefs: string[]
  changedFileRefs: string[]
  verificationRefs: string[]
  blockedRefs: string[]
  doNotRepeatSideEffectRefs: string[]
}

export interface RuntimeLongTaskContinuationSafety {
  inputAccepted: boolean
  canAutoContinue: boolean
  requiresReobserve: boolean
  requiresVerification: boolean
  mustNotRepeatSideEffects: boolean
}

export interface RuntimeLongTaskContinuationSnapshot {
  schemaVersion: typeof RUNTIME_LONG_TASK_CONTINUATION_SNAPSHOT_SCHEMA_VERSION
  id: string
  source: 'runtime-long-task-continuation-snapshot'
  createdAt: string
  reason: RuntimeLongTaskContinuationReason
  objectiveSummary?: string
  taskState: RuntimeLongTaskContinuationTaskState
  verificationState: RuntimeLongTaskContinuationVerificationState
  refs: RuntimeLongTaskContinuationRefs
  safety: RuntimeLongTaskContinuationSafety
  nextSteps: string[]
  modelInstruction: string
  userSummary: string
  safeSummaryLines: string[]
}

interface InertRuntimeLongTaskContinuationInput {
  reason?: unknown
  now?: unknown
  objective?: unknown
  safeResumeContext?: unknown
  decisionSnapshot?: unknown
  checkpointRefs?: unknown
  toolResultRefs?: unknown
  changedFileRefs?: unknown
  verificationRefs?: unknown
  blockedRefs?: unknown
  doNotRepeatSideEffectRefs?: unknown
  nextSteps?: unknown
}

const ALLOWED_INPUT_KEYS = new Set([
  'reason',
  'now',
  'objective',
  'safeResumeContext',
  'decisionSnapshot',
  'checkpointRefs',
  'toolResultRefs',
  'changedFileRefs',
  'verificationRefs',
  'blockedRefs',
  'doNotRepeatSideEffectRefs',
  'nextSteps',
])

const CONTINUATION_REASONS = new Set<RuntimeLongTaskContinuationReason>([
  'user_continue',
  'interrupted_turn',
  'context_compaction',
  'tool_loop_finalization',
  'manual_resume',
])

const RAW_LEAK_PATTERN = /(bearer\s+\S+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]|cmd\s*[:=]|argv\s*[:=]|shell\s*[:=]|cwd\s*[:=]|env\s*[:=]|host[_ -]?error|https?:\/\/|[A-Za-z]:\\|\\\\|\/[^/\s]+\/)/i
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]{0,48}:[a-z0-9][a-z0-9._:-]{0,160}$/i
const MAX_REFS_PER_BUCKET = 8
const MAX_NEXT_STEPS = 5

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTimestamp(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  return new Date().toISOString()
}

function normalizeReason(value: unknown): RuntimeLongTaskContinuationReason {
  return typeof value === 'string' && CONTINUATION_REASONS.has(value as RuntimeLongTaskContinuationReason)
    ? value as RuntimeLongTaskContinuationReason
    : 'manual_resume'
}

function normalizeSummary(value: unknown, max = 180): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized || RAW_LEAK_PATTERN.test(normalized)) return undefined
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function normalizeRef(value: unknown, fallbackPrefix: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const ref = value.replace(/\s+/g, ' ').trim()
  if (!ref) return undefined
  if (SAFE_REF_PATTERN.test(ref) && !RAW_LEAK_PATTERN.test(ref)) {
    return ref
  }
  return `${fallbackPrefix}:fnv1a32:${hashText(ref)}`
}

function normalizeRefs(values: readonly unknown[] | undefined, fallbackPrefix: string): string[] {
  const refs: string[] = []
  for (const value of values ?? []) {
    const ref = normalizeRef(value, fallbackPrefix)
    if (!ref || refs.includes(ref)) continue
    refs.push(ref)
    if (refs.length >= MAX_REFS_PER_BUCKET) break
  }
  return refs
}

function mergeRefs(...groups: readonly string[][]): string[] {
  const refs: string[] = []
  for (const group of groups) {
    for (const ref of group) {
      const safeRef = normalizeRef(ref, 'continuation_ref')
      if (!safeRef || refs.includes(safeRef)) continue
      refs.push(safeRef)
      if (refs.length >= MAX_REFS_PER_BUCKET) break
    }
    if (refs.length >= MAX_REFS_PER_BUCKET) break
  }
  return refs
}

function readInertKnownInput(value: unknown): {
  inputAccepted: boolean
  input: InertRuntimeLongTaskContinuationInput
} {
  if (!isRecord(value)) {
    return { inputAccepted: false, input: {} }
  }
  const input: InertRuntimeLongTaskContinuationInput = {}
  let keys: Array<string | symbol>
  try {
    keys = Reflect.ownKeys(value)
  } catch {
    return { inputAccepted: false, input: {} }
  }
  for (const key of keys) {
    if (typeof key !== 'string') {
      return { inputAccepted: false, input: {} }
    }
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key)
    } catch {
      return { inputAccepted: false, input: {} }
    }
    if (!descriptor || !('value' in descriptor)) {
      return { inputAccepted: false, input: {} }
    }
    if (descriptor.value === undefined) continue
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      return { inputAccepted: false, input: {} }
    }
    const target = input as Record<string, unknown>
    target[key] = descriptor.value
  }
  return { inputAccepted: true, input }
}

function asReadonlyArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function hasOwnInputKey(
  input: InertRuntimeLongTaskContinuationInput,
  key: keyof InertRuntimeLongTaskContinuationInput,
): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function readSafeResumeContext(value: unknown, present: boolean): {
  accepted: boolean
  value?: RuntimeLongTaskHarnessSafeResumeContext
} {
  if (!present || value === null || value === undefined) {
    return { accepted: true }
  }
  try {
    const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(value)
    return safeResumeContext
      ? { accepted: true, value: safeResumeContext }
      : { accepted: false }
  } catch {
    return { accepted: false }
  }
}

function readDecisionSnapshot(value: unknown, present: boolean): {
  accepted: boolean
  value?: RuntimeLongTaskDecisionSnapshot
} {
  if (!present || value === null || value === undefined) {
    return { accepted: true }
  }
  try {
    const decisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(value)
    return decisionSnapshot
      ? { accepted: true, value: decisionSnapshot }
      : { accepted: false }
  } catch {
    return { accepted: false }
  }
}

function taskStateFromSources(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
  decisionSnapshot: RuntimeLongTaskDecisionSnapshot | undefined,
): RuntimeLongTaskContinuationTaskState {
  const decisionTaskState = normalizeDecisionTaskState(decisionSnapshot?.currentTaskState)
  return decisionTaskState ?? safeResumeContext?.taskState ?? 'unknown'
}

function normalizeDecisionTaskState(
  value: RuntimeLongTaskDecisionSnapshotTaskState | undefined,
): RuntimeLongTaskContinuationTaskState | undefined {
  if (!value || value === 'no_context') return undefined
  return value
}

function verificationStateFromSources(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
  decisionSnapshot: RuntimeLongTaskDecisionSnapshot | undefined,
): RuntimeLongTaskContinuationVerificationState {
  if (decisionSnapshot?.decisionState === 'blocked' || decisionSnapshot?.currentTaskState === 'blocked') {
    return 'blocked'
  }
  if (decisionSnapshot?.currentTaskState === 'unverified') {
    return 'unverified'
  }
  if (decisionSnapshot?.decisionState === 'verify_required') {
    return 'pending'
  }
  const qualityGate = safeResumeContext?.qualityGate
  if (!qualityGate) {
    return decisionSnapshot?.decisionState === 'completed_ready' ? 'passed' : 'unknown'
  }
  if (qualityGate.status === 'failed' || qualityGate.failed > 0) return 'failed'
  if (qualityGate.status === 'blocked' || qualityGate.blocked > 0) return 'blocked'
  if (qualityGate.status === 'pending' || qualityGate.status === 'planned' || qualityGate.status === 'running' || qualityGate.pending > 0 || qualityGate.running > 0) {
    return 'pending'
  }
  if (qualityGate.status === 'passed' || (qualityGate.required > 0 && qualityGate.passed >= qualityGate.required)) {
    return 'passed'
  }
  if (safeResumeContext?.taskState === 'unverified') return 'unverified'
  return 'unknown'
}

function reasonRequiresReobserve(reason: RuntimeLongTaskContinuationReason): boolean {
  return reason === 'user_continue'
    || reason === 'interrupted_turn'
    || reason === 'manual_resume'
}

function decisionRequiresVerification(decisionState: RuntimeLongTaskDecisionSnapshotState | undefined): boolean {
  return decisionState === 'verify_required'
    || decisionState === 'review_required'
    || decisionState === 'mismatch'
}

function normalizeNextSteps(values: readonly unknown[] | undefined): string[] {
  const steps: string[] = []
  for (const value of values ?? []) {
    const step = normalizeSummary(value, 180)
    if (!step || steps.includes(step)) continue
    steps.push(step)
    if (steps.length >= MAX_NEXT_STEPS) break
  }
  return steps
}

function defaultNextSteps(input: {
  inputAccepted: boolean
  requiresReobserve: boolean
  requiresVerification: boolean
  mustNotRepeatSideEffects: boolean
  verificationState: RuntimeLongTaskContinuationVerificationState
}): string[] {
  const steps: string[] = []
  if (!input.inputAccepted) {
    steps.push('Re-observe current task state before continuing; unsafe continuation input was dropped.')
  }
  if (input.requiresReobserve) {
    steps.push('Refresh the current checkpoint or task state before choosing the next action.')
  }
  if (input.mustNotRepeatSideEffects) {
    steps.push('Treat do-not-repeat side-effect refs as already attempted; do not replay them without fresh evidence.')
  }
  if (input.requiresVerification) {
    steps.push('Run or inspect the required verification evidence before claiming completion.')
  }
  if (input.verificationState === 'failed' || input.verificationState === 'blocked') {
    steps.push('Explain the failed or blocked state and ask for recovery scope if needed.')
  }
  if (!steps.length) {
    steps.push('Continue from the latest safe checkpoint and keep verification state explicit.')
  }
  return steps.slice(0, MAX_NEXT_STEPS)
}

function buildUserSummary(input: {
  taskState: RuntimeLongTaskContinuationTaskState
  verificationState: RuntimeLongTaskContinuationVerificationState
  requiresReobserve: boolean
  requiresVerification: boolean
  mustNotRepeatSideEffects: boolean
}): string {
  const parts = [
    `Continuation snapshot is ready: task=${input.taskState}, verification=${input.verificationState}.`,
  ]
  if (input.requiresReobserve) parts.push('Refresh current state before acting.')
  if (input.requiresVerification) parts.push('Verification is still required before completion.')
  if (input.mustNotRepeatSideEffects) parts.push('Some side effects are marked do-not-repeat.')
  return parts.join(' ')
}

function buildModelInstruction(input: {
  canAutoContinue: boolean
  requiresReobserve: boolean
  requiresVerification: boolean
  mustNotRepeatSideEffects: boolean
}): string {
  if (!input.canAutoContinue) {
    const clauses = ['Use this snapshot only as continuity state.']
    if (input.requiresReobserve) clauses.push('Refresh the current task/checkpoint state before making new edits or tool calls.')
    if (input.requiresVerification) clauses.push('Do not claim completion until fixed verification evidence is current.')
    if (input.mustNotRepeatSideEffects) clauses.push('Do not repeat side-effecting actions represented by do-not-repeat refs unless fresh evidence requires a new scoped action.')
    return clauses.join(' ')
  }
  return 'Continue from the latest safe checkpoint. Keep verification explicit, and do not repeat side-effecting actions unless fresh evidence requires a new scoped action.'
}

function safeSummaryLines(snapshot: Omit<RuntimeLongTaskContinuationSnapshot, 'safeSummaryLines'>): string[] {
  const lines = [
    [
      `continuationSnapshot reason=${snapshot.reason}`,
      `task=${snapshot.taskState}`,
      `verification=${snapshot.verificationState}`,
      `canAutoContinue=${snapshot.safety.canAutoContinue ? 'true' : 'false'}`,
      `requiresReobserve=${snapshot.safety.requiresReobserve ? 'true' : 'false'}`,
      `requiresVerification=${snapshot.safety.requiresVerification ? 'true' : 'false'}`,
    ].join(' '),
    [
      `continuationSnapshotRefs checkpoints=${snapshot.refs.checkpointRefs.length}`,
      `toolResults=${snapshot.refs.toolResultRefs.length}`,
      `changes=${snapshot.refs.changedFileRefs.length}`,
      `verifications=${snapshot.refs.verificationRefs.length}`,
      `blocked=${snapshot.refs.blockedRefs.length}`,
      `doNotRepeat=${snapshot.refs.doNotRepeatSideEffectRefs.length}`,
    ].join(' '),
  ]
  if (snapshot.nextSteps.length) {
    lines.push(`continuationSnapshotNextSteps=${snapshot.nextSteps.map((_, index) => `step_${index + 1}`).join(', ')}`)
  }
  return lines
}

export function buildRuntimeLongTaskContinuationSnapshot(
  input: RuntimeLongTaskContinuationSnapshotInput,
): RuntimeLongTaskContinuationSnapshot {
  const inertInput = readInertKnownInput(input)
  let inputAccepted = inertInput.inputAccepted
  const safeInput = inertInput.input
  const reason = normalizeReason(safeInput.reason)
  const createdAt = normalizeTimestamp(safeInput.now)
  const safeResumeContextResult = inputAccepted
    ? readSafeResumeContext(safeInput.safeResumeContext, hasOwnInputKey(safeInput, 'safeResumeContext'))
    : { accepted: false }
  const decisionSnapshotResult = inputAccepted
    ? readDecisionSnapshot(safeInput.decisionSnapshot, hasOwnInputKey(safeInput, 'decisionSnapshot'))
    : { accepted: false }
  inputAccepted = inputAccepted && safeResumeContextResult.accepted && decisionSnapshotResult.accepted
  const safeResumeContext = inputAccepted ? safeResumeContextResult.value : undefined
  const decisionSnapshot = inputAccepted ? decisionSnapshotResult.value : undefined
  const taskState = taskStateFromSources(safeResumeContext, decisionSnapshot)
  const verificationState = verificationStateFromSources(safeResumeContext, decisionSnapshot)
  const doNotRepeatSideEffectRefs = inputAccepted
    ? mergeRefs(
      normalizeRefs(asReadonlyArray(safeInput.doNotRepeatSideEffectRefs), 'side_effect'),
      normalizeRefs(safeResumeContext?.resume.doNotRepeatSideEffectRefs, 'side_effect'),
      normalizeRefs(decisionSnapshot?.doNotRepeatSideEffectRefs, 'side_effect'),
    )
    : []
  const refs: RuntimeLongTaskContinuationRefs = {
    checkpointRefs: inputAccepted ? normalizeRefs(asReadonlyArray(safeInput.checkpointRefs), 'checkpoint') : [],
    toolResultRefs: inputAccepted ? normalizeRefs(asReadonlyArray(safeInput.toolResultRefs), 'tool_result') : [],
    changedFileRefs: inputAccepted ? normalizeRefs(asReadonlyArray(safeInput.changedFileRefs), 'file_change') : [],
    verificationRefs: inputAccepted ? normalizeRefs(asReadonlyArray(safeInput.verificationRefs), 'verification') : [],
    blockedRefs: inputAccepted ? normalizeRefs(asReadonlyArray(safeInput.blockedRefs), 'blocked') : [],
    doNotRepeatSideEffectRefs,
  }
  const requiresReobserve = !inputAccepted
    || reasonRequiresReobserve(reason)
    || safeResumeContext?.resume.staleCheckRequired === true
    || safeResumeContext?.resume.currentStateCheckRequired === true
    || decisionSnapshot?.nextAction === 'refresh_resume'
  const requiresVerification = !inputAccepted
    || verificationState === 'pending'
    || verificationState === 'failed'
    || verificationState === 'blocked'
    || verificationState === 'unverified'
    || refs.changedFileRefs.length > 0 && verificationState !== 'passed'
    || decisionRequiresVerification(decisionSnapshot?.decisionState)
  const mustNotRepeatSideEffects = refs.doNotRepeatSideEffectRefs.length > 0
  const canAutoContinue = inputAccepted
    && !requiresReobserve
    && !requiresVerification
    && !mustNotRepeatSideEffects
    && (safeResumeContext?.resume.canResume === true || decisionSnapshot?.canResume === true || reason === 'context_compaction')
  const nextSteps = [
    ...defaultNextSteps({
      inputAccepted,
      requiresReobserve,
      requiresVerification,
      mustNotRepeatSideEffects,
      verificationState,
    }),
    ...normalizeNextSteps(inputAccepted ? asReadonlyArray(safeInput.nextSteps) : undefined),
  ].slice(0, MAX_NEXT_STEPS)
  const snapshotWithoutLines: Omit<RuntimeLongTaskContinuationSnapshot, 'safeSummaryLines'> = {
    schemaVersion: RUNTIME_LONG_TASK_CONTINUATION_SNAPSHOT_SCHEMA_VERSION,
    id: `runtime-long-task-continuation:${hashText(JSON.stringify({
      createdAt,
      reason,
      taskState,
      verificationState,
      refs,
      inputAccepted,
    }))}`,
    source: 'runtime-long-task-continuation-snapshot',
    createdAt,
    reason,
    ...(inputAccepted && normalizeSummary(safeInput.objective) ? { objectiveSummary: normalizeSummary(safeInput.objective)! } : {}),
    taskState,
    verificationState,
    refs,
    safety: {
      inputAccepted,
      canAutoContinue,
      requiresReobserve,
      requiresVerification,
      mustNotRepeatSideEffects,
    },
    nextSteps,
    modelInstruction: buildModelInstruction({
      canAutoContinue,
      requiresReobserve,
      requiresVerification,
      mustNotRepeatSideEffects,
    }),
    userSummary: buildUserSummary({
      taskState,
      verificationState,
      requiresReobserve,
      requiresVerification,
      mustNotRepeatSideEffects,
    }),
  }
  return {
    ...snapshotWithoutLines,
    safeSummaryLines: safeSummaryLines(snapshotWithoutLines),
  }
}
