// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLongTaskHarnessContractEvaluation,
  RuntimeLongTaskHarnessState,
} from './runtimeLongTaskHarnessContract'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessResumeQualityGateContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_CONTRACT_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-contract.v1' as const

export type RuntimeLongTaskFinalAnswerStatus = 'completed' | 'blocked' | 'unverified'
export type RuntimeLongTaskFinalAnswerVerificationStatus = 'verified' | 'blocked' | 'unverified'

export interface RuntimeLongTaskFinalAnswerContractInput {
  evaluation?: RuntimeLongTaskHarnessContractEvaluation | null
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
}

export interface RuntimeLongTaskFinalAnswerContract {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_CONTRACT_SCHEMA_VERSION
  taskState: RuntimeLongTaskHarnessState
  answerStatus: RuntimeLongTaskFinalAnswerStatus
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
  canClaimCompleted: boolean
  requiredDeclarations: string[]
  finalAnswerRequirements: string[]
  sourceFinalAnswerRequirements: string[]
  blockingRequirements: string[]
  safeSummaryLines: string[]
}

const SAFE_HARNESS_STATES = new Set<RuntimeLongTaskHarnessState>([
  'not_started',
  'running',
  'completed',
  'blocked',
  'unverified',
])

const SAFE_FINAL_ANSWER_STATUSES = new Set<RuntimeLongTaskFinalAnswerStatus>([
  'completed',
  'blocked',
  'unverified',
])

const SAFE_FINAL_ANSWER_VERIFICATION_STATUSES = new Set<RuntimeLongTaskFinalAnswerVerificationStatus>([
  'verified',
  'blocked',
  'unverified',
])

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_FINAL_ANSWER_LINE_PATTERNS = [
  /^finalAnswer status=(?:completed|blocked|unverified) canClaimCompleted=(?:true|false) verification=(?:verified|blocked|unverified)$/,
  /^finalAnswerRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^finalAnswerBlockedBy=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

export function sanitizeRuntimeLongTaskFinalAnswerContract(
  value: unknown,
): RuntimeLongTaskFinalAnswerContract | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_CONTRACT_SCHEMA_VERSION) {
    return undefined
  }
  const taskState = readEnum(value.taskState, SAFE_HARNESS_STATES)
  const answerStatus = readEnum(value.answerStatus, SAFE_FINAL_ANSWER_STATUSES)
  const verificationStatus = readEnum(value.verificationStatus, SAFE_FINAL_ANSWER_VERIFICATION_STATUSES)
  const canClaimCompleted = readBoolean(value.canClaimCompleted)
  if (!taskState || !answerStatus || !verificationStatus || canClaimCompleted === undefined) {
    return undefined
  }
  const contract: RuntimeLongTaskFinalAnswerContract = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_CONTRACT_SCHEMA_VERSION,
    taskState,
    answerStatus,
    verificationStatus,
    canClaimCompleted,
    requiredDeclarations: safeCodeList(value.requiredDeclarations),
    finalAnswerRequirements: safeCodeList(value.finalAnswerRequirements),
    sourceFinalAnswerRequirements: safeCodeList(value.sourceFinalAnswerRequirements),
    blockingRequirements: safeCodeList(value.blockingRequirements),
    safeSummaryLines: [],
  }
  contract.safeSummaryLines = formatRuntimeLongTaskFinalAnswerContractLines(contract)
  return contract
}

export function sanitizeRuntimeLongTaskFinalAnswerLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_FINAL_ANSWER_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

export function buildRuntimeLongTaskFinalAnswerContract(
  input: RuntimeLongTaskFinalAnswerContractInput,
): RuntimeLongTaskFinalAnswerContract {
  const evaluation = sanitizeEvaluation(input.evaluation)
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(input.safeResumeContext)
  const taskState = combineTaskStates([
    evaluation?.taskState,
    safeResumeContext?.taskState,
  ])
  const qualityGate = safeResumeContext?.qualityGate
  const hasActiveQualityGate = hasConfiguredQualityGate(qualityGate)
  const hasQualityGateMissingInvariant = Boolean(
    evaluation?.missingInvariants.some((item) => item.startsWith('quality_gate.')),
  )
  const verificationStatus = evaluateVerificationStatus(
    qualityGate,
    taskState,
    hasActiveQualityGate,
    hasQualityGateMissingInvariant,
  )
  const sourceFinalAnswerRequirements = mergeSafeCodeLists(
    evaluation?.finalAnswerRequirements,
    safeResumeContext?.finalAnswer.requirements,
  )
  const blockingRequirements = deriveBlockingRequirements({
    evaluation,
    safeResumeContext,
    taskState,
    verificationStatus,
    hasActiveQualityGate,
    hasContractInput: Boolean(evaluation || safeResumeContext),
  })
  const canClaimCompleted = taskState === 'completed'
    && verificationStatus === 'verified'
    && blockingRequirements.length === 0
  const answerStatus = selectAnswerStatus(taskState, verificationStatus, canClaimCompleted)
  const requiredDeclarations = deriveRequiredDeclarations(answerStatus, verificationStatus)
  const finalAnswerRequirements = mergeSafeCodeLists(
    compatibleSourceRequirements(sourceFinalAnswerRequirements, answerStatus),
    requiredDeclarations,
  )
  const contract: RuntimeLongTaskFinalAnswerContract = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_CONTRACT_SCHEMA_VERSION,
    taskState,
    answerStatus,
    verificationStatus,
    canClaimCompleted,
    requiredDeclarations,
    finalAnswerRequirements,
    sourceFinalAnswerRequirements,
    blockingRequirements,
    safeSummaryLines: [],
  }
  contract.safeSummaryLines = formatRuntimeLongTaskFinalAnswerContractLines(contract)
  return contract
}

export function formatRuntimeLongTaskFinalAnswerContractLines(
  contract: RuntimeLongTaskFinalAnswerContract,
): string[] {
  const answerStatus = readEnum(contract.answerStatus, SAFE_FINAL_ANSWER_STATUSES) ?? 'unverified'
  const verificationStatus = readEnum(contract.verificationStatus, SAFE_FINAL_ANSWER_VERIFICATION_STATUSES) ?? 'unverified'
  const lines = [
    `finalAnswer status=${answerStatus} canClaimCompleted=${contract.canClaimCompleted === true ? 'true' : 'false'} verification=${verificationStatus}`,
  ]
  const finalAnswerRequirements = safeCodeList(contract.finalAnswerRequirements)
  if (finalAnswerRequirements.length > 0) {
    lines.push(`finalAnswerRequirements=${finalAnswerRequirements.join(', ')}`)
  }
  const blockingRequirements = safeCodeList(contract.blockingRequirements)
  if (blockingRequirements.length > 0) {
    lines.push(`finalAnswerBlockedBy=${blockingRequirements.join(', ')}`)
  }
  return lines
}

function sanitizeEvaluation(
  value: RuntimeLongTaskHarnessContractEvaluation | null | undefined,
): RuntimeLongTaskHarnessContractEvaluation | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const taskState = readEnum(value.taskState, SAFE_HARNESS_STATES)
  if (!taskState) {
    return undefined
  }
  return {
    taskState,
    missingInvariants: safeCodeList(value.missingInvariants),
    finalAnswerRequirements: safeCodeList(value.finalAnswerRequirements),
    resumeRequirements: safeCodeList(value.resumeRequirements),
    doNotRepeatSideEffectRefs: safeCodeList(value.doNotRepeatSideEffectRefs),
  }
}

function combineTaskStates(states: Array<RuntimeLongTaskHarnessState | undefined>): RuntimeLongTaskHarnessState {
  const safeStates = states.filter((state): state is RuntimeLongTaskHarnessState => Boolean(state))
  if (safeStates.includes('blocked')) {
    return 'blocked'
  }
  if (safeStates.includes('running')) {
    return 'running'
  }
  if (safeStates.includes('not_started')) {
    return 'not_started'
  }
  if (safeStates.includes('unverified')) {
    return 'unverified'
  }
  return safeStates.includes('completed') ? 'completed' : 'not_started'
}

function hasConfiguredQualityGate(
  qualityGate: RuntimeLongTaskHarnessResumeQualityGateContext | undefined,
): boolean {
  if (!qualityGate) {
    return false
  }
  if (
    qualityGate.required > 0
    || qualityGate.passed > 0
    || qualityGate.failed > 0
    || qualityGate.blocked > 0
    || qualityGate.pending > 0
    || qualityGate.running > 0
  ) {
    return true
  }
  return Boolean(
    qualityGate.status
    && qualityGate.status !== 'none'
    && qualityGate.status !== 'skipped',
  )
}

function evaluateVerificationStatus(
  qualityGate: RuntimeLongTaskHarnessResumeQualityGateContext | undefined,
  taskState: RuntimeLongTaskHarnessState,
  hasActiveQualityGate: boolean,
  hasQualityGateMissingInvariant: boolean,
): RuntimeLongTaskFinalAnswerVerificationStatus {
  if (!hasActiveQualityGate || !qualityGate) {
    if (taskState === 'blocked') {
      return 'blocked'
    }
    if (hasQualityGateMissingInvariant) {
      return 'unverified'
    }
    return taskState === 'completed' ? 'verified' : 'unverified'
  }
  if (
    qualityGate.status === 'failed'
    || qualityGate.status === 'blocked'
    || qualityGate.failed > 0
    || qualityGate.blocked > 0
  ) {
    return 'blocked'
  }
  if (
    qualityGate.status === 'pending'
    || qualityGate.status === 'planned'
    || qualityGate.status === 'running'
    || qualityGate.pending > 0
    || qualityGate.running > 0
  ) {
    return 'unverified'
  }
  if (qualityGate.required > 0) {
    return qualityGate.passed >= qualityGate.required ? 'verified' : 'unverified'
  }
  return qualityGate.status === 'passed' ? 'verified' : 'unverified'
}

function deriveBlockingRequirements(input: {
  evaluation: RuntimeLongTaskHarnessContractEvaluation | undefined
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined
  taskState: RuntimeLongTaskHarnessState
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
  hasActiveQualityGate: boolean
  hasContractInput: boolean
}) {
  const blockers = new Set<string>()
  if (!input.hasContractInput) {
    blockers.add('final_answer.contract_input_required')
  }
  for (const invariant of input.evaluation?.missingInvariants ?? []) {
    blockers.add(invariant)
  }
  for (const requirement of input.evaluation?.resumeRequirements ?? []) {
    blockers.add(requirement)
  }
  for (const requirement of input.safeResumeContext?.resume.requirements ?? []) {
    blockers.add(requirement)
  }
  if (input.taskState === 'blocked') {
    blockers.add('task_state.blocked')
  } else if (input.taskState !== 'completed') {
    blockers.add('task_state.not_completed')
  }
  if (
    input.verificationStatus === 'blocked'
    && (input.hasActiveQualityGate || blockers.has('quality_gate.required_checks_failed_or_blocked'))
  ) {
    blockers.add('quality_gate.verification_blocked')
  } else if (
    input.verificationStatus === 'unverified'
    && (input.hasActiveQualityGate || !input.hasContractInput || blockers.has('quality_gate.required_checks_unverified'))
  ) {
    blockers.add('quality_gate.verification_missing')
  }
  return [...blockers].filter((item) => SAFE_CODE_PATTERN.test(item)).sort()
}

function selectAnswerStatus(
  taskState: RuntimeLongTaskHarnessState,
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus,
  canClaimCompleted: boolean,
): RuntimeLongTaskFinalAnswerStatus {
  if (canClaimCompleted) {
    return 'completed'
  }
  return taskState === 'blocked' || verificationStatus === 'blocked' ? 'blocked' : 'unverified'
}

function deriveRequiredDeclarations(
  answerStatus: RuntimeLongTaskFinalAnswerStatus,
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus,
) {
  const declarations = new Set<string>([`final_answer.declare_status_${answerStatus}`])
  switch (verificationStatus) {
    case 'verified':
      declarations.add('final_answer.declare_verification_passed')
      break
    case 'blocked':
      declarations.add('final_answer.declare_verification_blocked')
      break
    case 'unverified':
      declarations.add('final_answer.declare_verification_unverified')
      break
  }
  if (answerStatus === 'blocked') {
    declarations.add('final_answer.declare_next_action')
  }
  if (answerStatus === 'unverified') {
    declarations.add('final_answer.declare_unverified_evidence_or_gap')
  }
  return [...declarations].sort()
}

function compatibleSourceRequirements(
  requirements: string[],
  answerStatus: RuntimeLongTaskFinalAnswerStatus,
) {
  return requirements.filter((requirement) => {
    if (answerStatus !== 'completed' && requirement === 'final_answer.must_state_completed_with_verification') {
      return false
    }
    if (answerStatus === 'completed') {
      return ![
        'final_answer.must_not_claim_completed_before_start',
        'final_answer.must_not_claim_completed_while_running',
        'final_answer.must_not_claim_completed_without_ledger',
        'final_answer.must_state_blocked_and_next_action',
        'final_answer.must_state_unverified_evidence',
      ].includes(requirement)
    }
    return true
  })
}

function mergeSafeCodeLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value)))].sort()
}

function safeCodeList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_CODE_PATTERN.test(item)))]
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
