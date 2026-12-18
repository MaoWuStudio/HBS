// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerContract,
} from './runtimeLongTaskFinalAnswerContract'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateContract,
} from './runtimeLongTaskFinalAnswerHardGateContract'
import {
  sanitizeRuntimeLongTaskHarnessReadbackCard,
  type RuntimeLongTaskHarnessReadbackCard,
} from './runtimeLongTaskHarnessReadback'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'

export const RUNTIME_LONG_TASK_SOFT_POLICY_SCHEMA_VERSION = '2026-06-11.long-task-soft-policy.v1' as const

export type RuntimeLongTaskSoftPolicyState =
  | 'no_context'
  | 'resume_required'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'unverified'

export type RuntimeLongTaskSoftPolicyNextAction =
  | 'none'
  | 'refresh_resume'
  | 'continue'
  | 'verify_or_state_unverified'
  | 'state_blocked'
  | 'state_completed_verified'

export interface RuntimeLongTaskSoftPolicyInput {
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract | null
  longTaskReadback?: RuntimeLongTaskHarnessReadbackCard | null
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null
}

export interface RuntimeLongTaskSoftPolicy {
  schemaVersion: typeof RUNTIME_LONG_TASK_SOFT_POLICY_SCHEMA_VERSION
  policyState: RuntimeLongTaskSoftPolicyState
  nextAction: RuntimeLongTaskSoftPolicyNextAction
  canResume: boolean
  canClaimCompleted: boolean
  requirements: string[]
  forbiddenActions: string[]
  doNotRepeatSideEffectRefs: string[]
  safeSummaryLines: string[]
}

const SAFE_STATES = new Set<RuntimeLongTaskSoftPolicyState>([
  'no_context',
  'resume_required',
  'running',
  'completed',
  'blocked',
  'unverified',
])
const SAFE_NEXT_ACTIONS = new Set<RuntimeLongTaskSoftPolicyNextAction>([
  'none',
  'refresh_resume',
  'continue',
  'verify_or_state_unverified',
  'state_blocked',
  'state_completed_verified',
])
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_POLICY_LINE_PATTERNS = [
  /^softPolicy state=(?:no_context|resume_required|running|completed|blocked|unverified) nextAction=(?:none|refresh_resume|continue|verify_or_state_unverified|state_blocked|state_completed_verified) canResume=(?:true|false) canClaimCompleted=(?:true|false)$/,
  /^softPolicyRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^softPolicyForbidden=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^softPolicyDoNotRepeatRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]

const BASE_FORBIDDEN_ACTIONS = [
  'long_task_soft_policy.auto_retry_tool_calls',
  'long_task_soft_policy.block_finalization',
  'long_task_soft_policy.change_permission_boundary',
  'long_task_soft_policy.mutate_existing_answer',
  'long_task_soft_policy.request_permissions',
  'long_task_soft_policy.repeat_side_effects',
]

export function buildRuntimeLongTaskSoftPolicy(
  input: RuntimeLongTaskSoftPolicyInput,
): RuntimeLongTaskSoftPolicy | undefined {
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(input.safeResumeContext)
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(input.finalAnswerContract)
  const readback = sanitizeRuntimeLongTaskHarnessReadbackCard(input.longTaskReadback)
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract)

  if (!safeResumeContext && !finalAnswerContract && !readback && !hardGateContract) {
    return undefined
  }

  const policyState = selectPolicyState({
    safeResumeContext,
    finalAnswerContract,
    readback,
    hardGateContract,
  })
  const nextAction = selectNextAction(policyState)
  const canResume = safeResumeContext?.resume.canResume === true
    && policyState !== 'blocked'
    && policyState !== 'completed'
  const canClaimCompleted = canSoftPolicyClaimCompleted({
    policyState,
    finalAnswerContract,
    readback,
  })
  const requirements = buildRequirements({
    policyState,
    safeResumeContext,
    finalAnswerContract,
    readback,
    hardGateContract,
  })
  const doNotRepeatSideEffectRefs = mergeSafeRefLists(safeResumeContext?.resume.doNotRepeatSideEffectRefs)
  const policy: RuntimeLongTaskSoftPolicy = {
    schemaVersion: RUNTIME_LONG_TASK_SOFT_POLICY_SCHEMA_VERSION,
    policyState,
    nextAction,
    canResume,
    canClaimCompleted,
    requirements,
    forbiddenActions: policyState === 'no_context' ? [] : safeForbiddenActions(BASE_FORBIDDEN_ACTIONS),
    doNotRepeatSideEffectRefs,
    safeSummaryLines: [],
  }
  policy.safeSummaryLines = formatRuntimeLongTaskSoftPolicyLines(policy)
  return policy
}

export function sanitizeRuntimeLongTaskSoftPolicy(value: unknown): RuntimeLongTaskSoftPolicy | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_SOFT_POLICY_SCHEMA_VERSION) {
    return undefined
  }
  const policyState = readEnum(value.policyState, SAFE_STATES)
  const nextAction = readEnum(value.nextAction, SAFE_NEXT_ACTIONS)
  const canResume = readBoolean(value.canResume)
  const requestedCanClaimCompleted = readBoolean(value.canClaimCompleted)
  if (!policyState || !nextAction || canResume === undefined || requestedCanClaimCompleted === undefined) {
    return undefined
  }
  const canClaimCompleted = policyState === 'completed'
    && nextAction === 'state_completed_verified'
    && requestedCanClaimCompleted === true
  const policy: RuntimeLongTaskSoftPolicy = {
    schemaVersion: RUNTIME_LONG_TASK_SOFT_POLICY_SCHEMA_VERSION,
    policyState,
    nextAction,
    canResume: policyState === 'completed' || policyState === 'blocked' ? false : canResume,
    canClaimCompleted,
    requirements: mergeSafeCodeLists(value.requirements),
    forbiddenActions: safeForbiddenActions(value.forbiddenActions),
    doNotRepeatSideEffectRefs: mergeSafeRefLists(value.doNotRepeatSideEffectRefs),
    safeSummaryLines: [],
  }
  policy.safeSummaryLines = formatRuntimeLongTaskSoftPolicyLines(policy)
  return policy
}

export function formatRuntimeLongTaskSoftPolicyLines(policy: RuntimeLongTaskSoftPolicy): string[] {
  const policyState = readEnum(policy.policyState, SAFE_STATES) ?? 'no_context'
  const nextAction = readEnum(policy.nextAction, SAFE_NEXT_ACTIONS) ?? 'none'
  const canClaimCompleted = policyState === 'completed'
    && nextAction === 'state_completed_verified'
    && policy.canClaimCompleted === true
  const canResume = policyState !== 'completed'
    && policyState !== 'blocked'
    && policy.canResume === true
  const lines = [
    `softPolicy state=${policyState} nextAction=${nextAction} canResume=${canResume ? 'true' : 'false'} canClaimCompleted=${canClaimCompleted ? 'true' : 'false'}`,
  ]
  const requirements = mergeSafeCodeLists(policy.requirements)
  if (requirements.length) {
    lines.push(`softPolicyRequirements=${requirements.join(', ')}`)
  }
  const forbiddenActions = safeForbiddenActions(policy.forbiddenActions)
  if (forbiddenActions.length) {
    lines.push(`softPolicyForbidden=${forbiddenActions.join(', ')}`)
  }
  const doNotRepeatSideEffectRefs = mergeSafeRefLists(policy.doNotRepeatSideEffectRefs)
  if (doNotRepeatSideEffectRefs.length) {
    lines.push(`softPolicyDoNotRepeatRefs=${doNotRepeatSideEffectRefs.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskSoftPolicyLines(lines)
}

export function sanitizeRuntimeLongTaskSoftPolicyLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_POLICY_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

function selectPolicyState(input: {
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined
  readback: RuntimeLongTaskHarnessReadbackCard | undefined
  hardGateContract: RuntimeLongTaskFinalAnswerHardGateContract | undefined
}): RuntimeLongTaskSoftPolicyState {
  if (
    input.finalAnswerContract?.answerStatus === 'blocked'
    || input.safeResumeContext?.taskState === 'blocked'
    || input.readback?.overallState === 'blocked'
    || input.hardGateContract?.state === 'blocked'
  ) {
    return 'blocked'
  }
  if (
    input.safeResumeContext?.resume.requirements.length
    || input.safeResumeContext?.resume.staleCheckRequired
    || input.safeResumeContext?.resume.currentStateCheckRequired
  ) {
    return 'resume_required'
  }
  if (canSoftPolicyClaimCompleted(input)) {
    return 'completed'
  }
  if (
    input.finalAnswerContract?.answerStatus === 'unverified'
    || input.finalAnswerContract?.verificationStatus === 'unverified'
    || input.safeResumeContext?.taskState === 'unverified'
    || input.readback?.overallState === 'unverified'
    || (input.readback?.overallState === 'completed' && !canSoftPolicyClaimCompleted(input))
    || input.hardGateContract?.state === 'mismatch'
    || input.hardGateContract?.state === 'unverified'
  ) {
    return 'unverified'
  }
  if (
    input.safeResumeContext?.taskState === 'running'
    || input.safeResumeContext?.taskState === 'not_started'
    || input.readback?.overallState === 'running'
    || input.finalAnswerContract
  ) {
    return 'running'
  }
  return 'no_context'
}

function selectNextAction(policyState: RuntimeLongTaskSoftPolicyState): RuntimeLongTaskSoftPolicyNextAction {
  switch (policyState) {
    case 'resume_required':
      return 'refresh_resume'
    case 'running':
      return 'continue'
    case 'completed':
      return 'state_completed_verified'
    case 'blocked':
      return 'state_blocked'
    case 'unverified':
      return 'verify_or_state_unverified'
    case 'no_context':
    default:
      return 'none'
  }
}

function canSoftPolicyClaimCompleted(input: {
  policyState?: RuntimeLongTaskSoftPolicyState
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract
  readback?: RuntimeLongTaskHarnessReadbackCard
}) {
  if (input.policyState && input.policyState !== 'completed') {
    return false
  }
  if (
    input.finalAnswerContract?.answerStatus !== 'completed'
    || input.finalAnswerContract.verificationStatus !== 'verified'
    || input.finalAnswerContract.canClaimCompleted !== true
  ) {
    return false
  }
  return !input.readback
    || input.readback.canClaimCompleted === true
    || input.readback.overallState === 'completed'
}

function buildRequirements(input: {
  policyState: RuntimeLongTaskSoftPolicyState
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined
  readback: RuntimeLongTaskHarnessReadbackCard | undefined
  hardGateContract: RuntimeLongTaskFinalAnswerHardGateContract | undefined
}) {
  return mergeSafeCodeLists(
    input.policyState === 'resume_required' ? ['long_task_soft_policy.refresh_resume_state_required'] : undefined,
    input.policyState === 'running' ? ['long_task_soft_policy.continue_current_task_before_final_answer'] : undefined,
    input.policyState === 'completed' ? ['long_task_soft_policy.completed_summary_requires_verification'] : undefined,
    input.policyState === 'blocked' ? ['long_task_soft_policy.state_blocked_required'] : undefined,
    input.policyState === 'unverified' ? ['long_task_soft_policy.verify_or_declare_unverified'] : undefined,
    input.safeResumeContext?.resume.requirements,
    input.safeResumeContext?.finalAnswer.requirements,
    input.finalAnswerContract?.finalAnswerRequirements,
    input.finalAnswerContract?.blockingRequirements,
    input.readback?.requirements,
    input.readback?.blockers,
    input.hardGateContract?.requirements,
    input.hardGateContract?.risks,
  )
}

function safeForbiddenActions(value: unknown) {
  const allowed = new Set(BASE_FORBIDDEN_ACTIONS)
  return mergeSafeCodeLists(value)
    .filter((item) => allowed.has(item))
}

function mergeSafeCodeLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value)))].sort()
}

function mergeSafeRefLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeRefList(value)))].sort()
}

function safeCodeList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_CODE_PATTERN.test(item)))]
}

function safeRefList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_REF_PATTERN.test(item)))]
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readEnum<T extends string>(value: unknown, values: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
