// SPDX-License-Identifier: MPL-2.0
import {
  isRuntimeLongTaskCompletionClaimMismatchDetection,
  sanitizeRuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimDetection,
} from './runtimeLongTaskCompletionClaimDetector'
import {
  sanitizeRuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerContract,
} from './runtimeLongTaskFinalAnswerContract'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateContractState,
} from './runtimeLongTaskFinalAnswerHardGateContract'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRunDecision,
} from './runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'
import type { RuntimeLongTaskHarnessState } from './runtimeLongTaskHarnessContract'
import {
  sanitizeRuntimeLongTaskHarnessReadbackCard,
  type RuntimeLongTaskHarnessReadbackCard,
} from './runtimeLongTaskHarnessReadback'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'
import {
  sanitizeRuntimeLongTaskSoftPolicy,
  type RuntimeLongTaskSoftPolicy,
  type RuntimeLongTaskSoftPolicyNextAction,
  type RuntimeLongTaskSoftPolicyState,
} from './runtimeLongTaskSoftPolicy'
import {
  sanitizeRuntimeLongTaskToolReconciliation,
  type RuntimeLongTaskToolReconciliation,
  type RuntimeLongTaskToolReconciliationState,
} from './runtimeLongTaskToolReconciliation'

export const RUNTIME_LONG_TASK_DECISION_SNAPSHOT_SCHEMA_VERSION = '2026-06-11.long-task-decision-snapshot.v1' as const

export type RuntimeLongTaskDecisionSnapshotState =
  | 'no_context'
  | 'continue'
  | 'resume_required'
  | 'verify_required'
  | 'review_required'
  | 'blocked'
  | 'completed_ready'
  | 'mismatch'

export type RuntimeLongTaskDecisionSnapshotNextAction =
  | 'none'
  | 'continue_task'
  | 'refresh_resume'
  | 'verify_or_state_unverified'
  | 'state_blocked'
  | 'state_completed_verified'
  | 'review_reconciliation'
  | 'review_final_answer_claim'

export type RuntimeLongTaskDecisionSnapshotTaskState = RuntimeLongTaskHarnessState | 'no_context'

export interface RuntimeLongTaskDecisionSnapshotInput {
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract | null
  finalAnswerSoftGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null
  completionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null
  longTaskReadback?: RuntimeLongTaskHarnessReadbackCard | null
  longTaskSoftPolicy?: RuntimeLongTaskSoftPolicy | null
  toolReconciliation?: RuntimeLongTaskToolReconciliation | null
}

export interface RuntimeLongTaskDecisionSnapshot {
  schemaVersion: typeof RUNTIME_LONG_TASK_DECISION_SNAPSHOT_SCHEMA_VERSION
  decisionState: RuntimeLongTaskDecisionSnapshotState
  nextAction: RuntimeLongTaskDecisionSnapshotNextAction
  currentTaskState: RuntimeLongTaskDecisionSnapshotTaskState
  canResume: boolean
  canClaimCompleted: boolean
  wouldHardGateBlock: boolean
  hasCompletionClaimMismatch: boolean
  hasReconciliationMismatch: boolean
  softPolicyNextAction?: RuntimeLongTaskSoftPolicyNextAction
  hardGateDryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  toolReconciliationState?: RuntimeLongTaskToolReconciliationState
  requirements: string[]
  risks: string[]
  doNotRepeatSideEffectRefs: string[]
  safeSummaryLines: string[]
}

const SAFE_DECISION_STATES = new Set<RuntimeLongTaskDecisionSnapshotState>([
  'no_context',
  'continue',
  'resume_required',
  'verify_required',
  'review_required',
  'blocked',
  'completed_ready',
  'mismatch',
])
const SAFE_NEXT_ACTIONS = new Set<RuntimeLongTaskDecisionSnapshotNextAction>([
  'none',
  'continue_task',
  'refresh_resume',
  'verify_or_state_unverified',
  'state_blocked',
  'state_completed_verified',
  'review_reconciliation',
  'review_final_answer_claim',
])
const SAFE_TASK_STATES = new Set<RuntimeLongTaskDecisionSnapshotTaskState>([
  'no_context',
  'not_started',
  'running',
  'completed',
  'blocked',
  'unverified',
])
const SAFE_SOFT_POLICY_ACTIONS = new Set<RuntimeLongTaskSoftPolicyNextAction>([
  'none',
  'refresh_resume',
  'continue',
  'verify_or_state_unverified',
  'state_blocked',
  'state_completed_verified',
])
const SAFE_DRY_RUN_DECISIONS = new Set<RuntimeLongTaskFinalAnswerHardGateDryRunDecision>([
  'pass',
  'block',
  'unverified',
])
const SAFE_HARD_GATE_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateContractState>([
  'no_context',
  'pass',
  'mismatch',
  'unverified',
  'blocked',
])
const SAFE_TOOL_RECONCILIATION_STATES = new Set<RuntimeLongTaskToolReconciliationState>([
  'no_context',
  'aligned',
  'needs_todo_update',
  'needs_quality_gate_update',
  'blocked',
  'unverified',
])
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_SNAPSHOT_LINE_PATTERNS = [
  /^decisionSnapshot state=(?:no_context|continue|resume_required|verify_required|review_required|blocked|completed_ready|mismatch) nextAction=(?:none|continue_task|refresh_resume|verify_or_state_unverified|state_blocked|state_completed_verified|review_reconciliation|review_final_answer_claim) taskState=(?:no_context|not_started|running|completed|blocked|unverified) canResume=(?:true|false) canClaimCompleted=(?:true|false)$/,
  /^decisionSnapshotFlags hardGateBlock=(?:true|false) completionMismatch=(?:true|false) reconciliationMismatch=(?:true|false)$/,
  /^decisionSnapshotSources softPolicy=(?:missing|none|refresh_resume|continue|verify_or_state_unverified|state_blocked|state_completed_verified) hardGateDryRun=(?:missing|pass|block|unverified) hardGateContract=(?:missing|no_context|pass|mismatch|unverified|blocked) toolReconciliation=(?:missing|no_context|aligned|needs_todo_update|needs_quality_gate_update|blocked|unverified)$/,
  /^decisionSnapshotRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^decisionSnapshotRisks=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^decisionSnapshotDoNotRepeatRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]

interface DecisionSnapshotFacts {
  hasContext: boolean
  currentTaskState: RuntimeLongTaskDecisionSnapshotTaskState
  sourceCanResume: boolean
  sourceCanClaimCompleted: boolean
  resumeRequired: boolean
  blocked: boolean
  unverified: boolean
  hasCompletionClaimMismatch: boolean
  hasReconciliationMismatch: boolean
  wouldHardGateBlock: boolean
  softPolicyNextAction?: RuntimeLongTaskSoftPolicyNextAction
  hardGateDryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  toolReconciliationState?: RuntimeLongTaskToolReconciliationState
  requirements: string[]
  risks: string[]
  doNotRepeatSideEffectRefs: string[]
}

export function buildRuntimeLongTaskDecisionSnapshot(
  input: RuntimeLongTaskDecisionSnapshotInput,
): RuntimeLongTaskDecisionSnapshot | undefined {
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(input.safeResumeContext)
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(input.finalAnswerContract)
  const finalAnswerSoftGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.finalAnswerSoftGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard: finalAnswerSoftGuard,
  })
  const completionClaimDetection = sanitizeRuntimeLongTaskCompletionClaimDetection(input.completionClaimDetection, {
    softGuard: finalAnswerSoftGuard,
    hardGateDryRun,
  })
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract, {
    ...(finalAnswerSoftGuard ? { softGuard: finalAnswerSoftGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
    ...(completionClaimDetection ? { completionClaimDetection } : {}),
  })
  const longTaskReadback = sanitizeRuntimeLongTaskHarnessReadbackCard(input.longTaskReadback)
  const longTaskSoftPolicy = sanitizeRuntimeLongTaskSoftPolicy(input.longTaskSoftPolicy)
  const toolReconciliation = sanitizeRuntimeLongTaskToolReconciliation(input.toolReconciliation)
  const facts = factsFromSources({
    safeResumeContext,
    finalAnswerContract,
    finalAnswerSoftGuard,
    hardGateDryRun,
    hardGateContract,
    completionClaimDetection,
    longTaskReadback,
    longTaskSoftPolicy,
    toolReconciliation,
  })
  if (!facts.hasContext) {
    return undefined
  }
  return createSnapshotFromFacts(facts)
}

export function sanitizeRuntimeLongTaskDecisionSnapshot(
  value: unknown,
  sourceInput?: RuntimeLongTaskDecisionSnapshotInput,
): RuntimeLongTaskDecisionSnapshot | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_DECISION_SNAPSHOT_SCHEMA_VERSION) {
    return undefined
  }
  const facts = factsFromSnapshot(value)
  const sourceFacts = sourceInput ? factsFromSanitizedSources(sourceInput) : undefined
  const resolvedFacts = sourceFacts ? mergeDecisionFacts(facts, sourceFacts) : facts
  if (!resolvedFacts.hasContext) {
    return undefined
  }
  return createSnapshotFromFacts(resolvedFacts)
}

export function formatRuntimeLongTaskDecisionSnapshotLines(
  snapshot: RuntimeLongTaskDecisionSnapshot,
): string[] {
  const normalized = createSnapshotFromFacts(factsFromSnapshot(snapshot as unknown as Record<string, unknown>), {
    includeSummaryLines: false,
  })
  return formatTrustedRuntimeLongTaskDecisionSnapshotLines(normalized)
}

function formatTrustedRuntimeLongTaskDecisionSnapshotLines(
  snapshot: RuntimeLongTaskDecisionSnapshot,
): string[] {
  const lines = [
    [
      `decisionSnapshot state=${snapshot.decisionState}`,
      `nextAction=${snapshot.nextAction}`,
      `taskState=${snapshot.currentTaskState}`,
      `canResume=${snapshot.canResume ? 'true' : 'false'}`,
      `canClaimCompleted=${snapshot.canClaimCompleted ? 'true' : 'false'}`,
    ].join(' '),
    [
      `decisionSnapshotFlags hardGateBlock=${snapshot.wouldHardGateBlock ? 'true' : 'false'}`,
      `completionMismatch=${snapshot.hasCompletionClaimMismatch ? 'true' : 'false'}`,
      `reconciliationMismatch=${snapshot.hasReconciliationMismatch ? 'true' : 'false'}`,
    ].join(' '),
    [
      `decisionSnapshotSources softPolicy=${snapshot.softPolicyNextAction ?? 'missing'}`,
      `hardGateDryRun=${snapshot.hardGateDryRunDecision ?? 'missing'}`,
      `hardGateContract=${snapshot.hardGateContractState ?? 'missing'}`,
      `toolReconciliation=${snapshot.toolReconciliationState ?? 'missing'}`,
    ].join(' '),
  ]
  if (snapshot.requirements.length) {
    lines.push(`decisionSnapshotRequirements=${snapshot.requirements.join(', ')}`)
  }
  if (snapshot.risks.length) {
    lines.push(`decisionSnapshotRisks=${snapshot.risks.join(', ')}`)
  }
  if (snapshot.doNotRepeatSideEffectRefs.length) {
    lines.push(`decisionSnapshotDoNotRepeatRefs=${snapshot.doNotRepeatSideEffectRefs.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskDecisionSnapshotLines(lines)
}

export function sanitizeRuntimeLongTaskDecisionSnapshotLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_SNAPSHOT_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

function factsFromSources(input: {
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined
  finalAnswerSoftGuard: RuntimeLongTaskFinalAnswerSoftGuard | undefined
  hardGateDryRun: RuntimeLongTaskFinalAnswerHardGateDryRun | undefined
  hardGateContract: RuntimeLongTaskFinalAnswerHardGateContract | undefined
  completionClaimDetection: RuntimeLongTaskCompletionClaimDetection | undefined
  longTaskReadback: RuntimeLongTaskHarnessReadbackCard | undefined
  longTaskSoftPolicy: RuntimeLongTaskSoftPolicy | undefined
  toolReconciliation: RuntimeLongTaskToolReconciliation | undefined
}): DecisionSnapshotFacts {
  return factsFromSanitizedSources(input)
}

function factsFromSanitizedSources(input: {
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null | undefined
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract | null | undefined
  finalAnswerSoftGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null | undefined
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null | undefined
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null | undefined
  completionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null | undefined
  longTaskReadback?: RuntimeLongTaskHarnessReadbackCard | null | undefined
  longTaskSoftPolicy?: RuntimeLongTaskSoftPolicy | null | undefined
  toolReconciliation?: RuntimeLongTaskToolReconciliation | null | undefined
}): DecisionSnapshotFacts {
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(input.safeResumeContext)
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(input.finalAnswerContract)
  const finalAnswerSoftGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.finalAnswerSoftGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard: finalAnswerSoftGuard,
  })
  const completionClaimDetection = sanitizeRuntimeLongTaskCompletionClaimDetection(input.completionClaimDetection, {
    softGuard: finalAnswerSoftGuard,
    hardGateDryRun,
  })
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract, {
    ...(finalAnswerSoftGuard ? { softGuard: finalAnswerSoftGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
    ...(completionClaimDetection ? { completionClaimDetection } : {}),
  })
  const longTaskReadback = sanitizeRuntimeLongTaskHarnessReadbackCard(input.longTaskReadback)
  const longTaskSoftPolicy = sanitizeRuntimeLongTaskSoftPolicy(input.longTaskSoftPolicy)
  const toolReconciliation = sanitizeRuntimeLongTaskToolReconciliation(input.toolReconciliation)
  const currentTaskState = combineTaskStates([
    safeResumeContext?.taskState,
    finalAnswerContract?.taskState,
    readbackTaskState(longTaskReadback),
    softPolicyTaskState(longTaskSoftPolicy?.policyState),
    toolReconciliation?.reconciliationState === 'blocked' ? 'blocked' : undefined,
  ])
  const resumeRequired = Boolean(safeResumeContext?.resume.requirements.length)
    || safeResumeContext?.resume.staleCheckRequired
    || safeResumeContext?.resume.currentStateCheckRequired
    || longTaskSoftPolicy?.policyState === 'resume_required'
  const hasCompletionClaimMismatch = isRuntimeLongTaskCompletionClaimMismatchDetection(completionClaimDetection)
    || hardGateContract?.state === 'mismatch'
  const hasReconciliationMismatch = Boolean(toolReconciliation
    && toolReconciliation.reconciliationState !== 'no_context'
    && toolReconciliation.reconciliationState !== 'aligned')
  const wouldHardGateBlock = hardGateDryRun?.wouldBlock === true
    || hardGateContract?.state === 'blocked'
  const blocked = currentTaskState === 'blocked'
    || finalAnswerContract?.answerStatus === 'blocked'
    || finalAnswerSoftGuard?.guardState === 'blocked'
    || hardGateDryRun?.decision === 'block'
    || hardGateContract?.state === 'blocked'
    || longTaskSoftPolicy?.policyState === 'blocked'
    || toolReconciliation?.reconciliationState === 'blocked'
  const unverified = currentTaskState === 'unverified'
    || finalAnswerContract?.verificationStatus === 'unverified'
    || finalAnswerContract?.answerStatus === 'unverified'
    || finalAnswerSoftGuard?.guardState === 'unverified'
    || hardGateDryRun?.decision === 'unverified'
    || hardGateContract?.state === 'unverified'
    || longTaskSoftPolicy?.policyState === 'unverified'
    || toolReconciliation?.reconciliationState === 'unverified'
    || longTaskReadback?.overallState === 'unverified'

  return {
    hasContext: Boolean(
      safeResumeContext
      || finalAnswerContract
      || finalAnswerSoftGuard
      || hardGateDryRun
      || hardGateContract
      || completionClaimDetection
      || longTaskReadback
      || longTaskSoftPolicy
      || toolReconciliation,
    ),
    currentTaskState,
    sourceCanResume: safeResumeContext?.resume.canResume === true
      || longTaskSoftPolicy?.canResume === true
      || longTaskReadback?.canResume === true,
    sourceCanClaimCompleted: finalAnswerContract?.canClaimCompleted === true
      || finalAnswerSoftGuard?.canClaimCompleted === true
      || hardGateDryRun?.canClaimCompleted === true
      || longTaskReadback?.canClaimCompleted === true
      || longTaskSoftPolicy?.canClaimCompleted === true,
    resumeRequired,
    blocked,
    unverified,
    hasCompletionClaimMismatch,
    hasReconciliationMismatch,
    wouldHardGateBlock,
    ...(longTaskSoftPolicy?.nextAction ? { softPolicyNextAction: longTaskSoftPolicy.nextAction } : {}),
    ...(hardGateDryRun?.decision ? { hardGateDryRunDecision: hardGateDryRun.decision } : {}),
    ...(hardGateContract?.state ? { hardGateContractState: hardGateContract.state } : {}),
    ...(toolReconciliation?.reconciliationState ? { toolReconciliationState: toolReconciliation.reconciliationState } : {}),
    requirements: mergeSafeCodeLists(
      safeResumeContext?.resume.requirements,
      safeResumeContext?.finalAnswer.requirements,
      finalAnswerContract?.finalAnswerRequirements,
      finalAnswerContract?.blockingRequirements,
      finalAnswerSoftGuard?.requirements,
      finalAnswerSoftGuard?.blockers,
      hardGateDryRun?.requirements,
      hardGateDryRun?.blockers,
      hardGateContract?.requiredEnablements,
      hardGateContract?.requirements,
      longTaskReadback?.requirements,
      longTaskReadback?.blockers,
      longTaskSoftPolicy?.requirements,
      toolReconciliation?.requirements,
      resumeRequired ? ['decision_snapshot.resume_required'] : undefined,
      hasCompletionClaimMismatch ? ['decision_snapshot.completion_claim_mismatch'] : undefined,
      toolReconciliationRequirement(toolReconciliation?.reconciliationState),
      unverified ? ['decision_snapshot.verification_required'] : undefined,
      blocked ? ['decision_snapshot.blocked_status'] : undefined,
    ),
    risks: mergeSafeCodeLists(
      completionClaimDetection?.risks,
      hardGateContract?.risks,
      toolReconciliation?.risks,
      hasCompletionClaimMismatch ? ['decision_snapshot.risk_completion_claim_guard_mismatch'] : undefined,
      hasReconciliationMismatch ? ['decision_snapshot.risk_tool_reconciliation_mismatch'] : undefined,
      wouldHardGateBlock ? ['decision_snapshot.risk_hard_gate_would_block'] : undefined,
      safeResumeContext?.resume.doNotRepeatSideEffectRefs.length
        ? ['decision_snapshot.risk_repeat_side_effects']
        : undefined,
    ),
    doNotRepeatSideEffectRefs: mergeSafeRefLists(
      safeResumeContext?.resume.doNotRepeatSideEffectRefs,
      longTaskReadback?.refs,
      longTaskSoftPolicy?.doNotRepeatSideEffectRefs,
      toolReconciliation?.sideEffectRefs,
    ),
  }
}

function mergeDecisionFacts(
  snapshotFacts: DecisionSnapshotFacts,
  sourceFacts: DecisionSnapshotFacts,
): DecisionSnapshotFacts {
  const currentTaskState = combineTaskStates([
    taskStateOrUndefined(sourceFacts.currentTaskState),
    taskStateOrUndefined(snapshotFacts.currentTaskState),
  ])
  const resumeRequired = sourceFacts.resumeRequired || snapshotFacts.resumeRequired
  const hasCompletionClaimMismatch = sourceFacts.hasCompletionClaimMismatch || snapshotFacts.hasCompletionClaimMismatch
  const hasReconciliationMismatch = sourceFacts.hasReconciliationMismatch || snapshotFacts.hasReconciliationMismatch
  const wouldHardGateBlock = sourceFacts.wouldHardGateBlock || snapshotFacts.wouldHardGateBlock
  const blocked = sourceFacts.blocked || snapshotFacts.blocked || currentTaskState === 'blocked'
  const unverified = sourceFacts.unverified || snapshotFacts.unverified || currentTaskState === 'unverified'

  return {
    hasContext: sourceFacts.hasContext || snapshotFacts.hasContext,
    currentTaskState,
    sourceCanResume: sourceFacts.sourceCanResume || snapshotFacts.sourceCanResume,
    sourceCanClaimCompleted: sourceFacts.sourceCanClaimCompleted,
    resumeRequired,
    blocked,
    unverified,
    hasCompletionClaimMismatch,
    hasReconciliationMismatch,
    wouldHardGateBlock,
    ...(sourceFacts.softPolicyNextAction ?? snapshotFacts.softPolicyNextAction
      ? { softPolicyNextAction: sourceFacts.softPolicyNextAction ?? snapshotFacts.softPolicyNextAction }
      : {}),
    ...(sourceFacts.hardGateDryRunDecision ?? snapshotFacts.hardGateDryRunDecision
      ? { hardGateDryRunDecision: sourceFacts.hardGateDryRunDecision ?? snapshotFacts.hardGateDryRunDecision }
      : {}),
    ...(sourceFacts.hardGateContractState ?? snapshotFacts.hardGateContractState
      ? { hardGateContractState: sourceFacts.hardGateContractState ?? snapshotFacts.hardGateContractState }
      : {}),
    ...(sourceFacts.toolReconciliationState ?? snapshotFacts.toolReconciliationState
      ? { toolReconciliationState: sourceFacts.toolReconciliationState ?? snapshotFacts.toolReconciliationState }
      : {}),
    requirements: mergeSafeCodeLists(
      snapshotFacts.requirements,
      sourceFacts.requirements,
      resumeRequired ? ['decision_snapshot.resume_required'] : undefined,
      hasCompletionClaimMismatch ? ['decision_snapshot.completion_claim_mismatch'] : undefined,
      hasReconciliationMismatch ? ['decision_snapshot.tool_reconciliation_required'] : undefined,
      unverified ? ['decision_snapshot.verification_required'] : undefined,
      blocked ? ['decision_snapshot.blocked_status'] : undefined,
    ),
    risks: mergeSafeCodeLists(
      snapshotFacts.risks,
      sourceFacts.risks,
      hasCompletionClaimMismatch ? ['decision_snapshot.risk_completion_claim_guard_mismatch'] : undefined,
      hasReconciliationMismatch ? ['decision_snapshot.risk_tool_reconciliation_mismatch'] : undefined,
      wouldHardGateBlock ? ['decision_snapshot.risk_hard_gate_would_block'] : undefined,
    ),
    doNotRepeatSideEffectRefs: mergeSafeRefLists(
      snapshotFacts.doNotRepeatSideEffectRefs,
      sourceFacts.doNotRepeatSideEffectRefs,
    ),
  }
}

function taskStateOrUndefined(
  value: RuntimeLongTaskDecisionSnapshotTaskState,
): RuntimeLongTaskHarnessState | undefined {
  return value === 'no_context' ? undefined : value
}

function factsFromSnapshot(value: Record<string, unknown>): DecisionSnapshotFacts {
  const requestedDecisionState = readEnum(value.decisionState, SAFE_DECISION_STATES)
  const currentTaskState = readEnum(value.currentTaskState, SAFE_TASK_STATES) ?? 'no_context'
  const softPolicyNextAction = readEnum(value.softPolicyNextAction, SAFE_SOFT_POLICY_ACTIONS)
  const hardGateDryRunDecision = readEnum(value.hardGateDryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const hardGateContractState = readEnum(value.hardGateContractState, SAFE_HARD_GATE_STATES)
  const toolReconciliationState = readEnum(value.toolReconciliationState, SAFE_TOOL_RECONCILIATION_STATES)
  const requirements = mergeSafeCodeLists(value.requirements)
  const risks = mergeSafeCodeLists(value.risks)
  const doNotRepeatSideEffectRefs = mergeSafeRefLists(value.doNotRepeatSideEffectRefs)
  const hasCompletionClaimMismatch = readBoolean(value.hasCompletionClaimMismatch) === true
    || hardGateContractState === 'mismatch'
    || requirements.includes('decision_snapshot.completion_claim_mismatch')
  const hasReconciliationMismatch = readBoolean(value.hasReconciliationMismatch) === true
    || Boolean(toolReconciliationState && toolReconciliationState !== 'no_context' && toolReconciliationState !== 'aligned')
    || requirements.includes('decision_snapshot.tool_reconciliation_required')
  const wouldHardGateBlock = readBoolean(value.wouldHardGateBlock) === true
    || hardGateDryRunDecision === 'block'
    || hardGateContractState === 'blocked'
  const blocked = requestedDecisionState === 'blocked'
    || currentTaskState === 'blocked'
    || hardGateDryRunDecision === 'block'
    || hardGateContractState === 'blocked'
    || toolReconciliationState === 'blocked'
    || requirements.includes('decision_snapshot.blocked_status')
  const unverified = requestedDecisionState === 'verify_required'
    || currentTaskState === 'unverified'
    || hardGateDryRunDecision === 'unverified'
    || hardGateContractState === 'unverified'
    || toolReconciliationState === 'unverified'
    || requirements.includes('decision_snapshot.verification_required')
  return {
    hasContext: snapshotHasContext({
      currentTaskState,
      softPolicyNextAction,
      hardGateDryRunDecision,
      hardGateContractState,
      toolReconciliationState,
      requirements,
      risks,
      doNotRepeatSideEffectRefs,
      hasCompletionClaimMismatch,
      hasReconciliationMismatch,
      wouldHardGateBlock,
      blocked,
      unverified,
    }),
    currentTaskState,
    sourceCanResume: readBoolean(value.canResume) === true,
    sourceCanClaimCompleted: false,
    resumeRequired: requestedDecisionState === 'resume_required'
      || requirements.includes('decision_snapshot.resume_required'),
    blocked,
    unverified,
    hasCompletionClaimMismatch,
    hasReconciliationMismatch,
    wouldHardGateBlock,
    ...(softPolicyNextAction ? { softPolicyNextAction } : {}),
    ...(hardGateDryRunDecision ? { hardGateDryRunDecision } : {}),
    ...(hardGateContractState ? { hardGateContractState } : {}),
    ...(toolReconciliationState ? { toolReconciliationState } : {}),
    requirements: mergeSafeCodeLists(
      requirements,
      requestedDecisionState === 'resume_required' ? ['decision_snapshot.resume_required'] : undefined,
      hasCompletionClaimMismatch ? ['decision_snapshot.completion_claim_mismatch'] : undefined,
      hasReconciliationMismatch ? ['decision_snapshot.tool_reconciliation_required'] : undefined,
      unverified ? ['decision_snapshot.verification_required'] : undefined,
      blocked ? ['decision_snapshot.blocked_status'] : undefined,
    ),
    risks,
    doNotRepeatSideEffectRefs,
  }
}

function createSnapshotFromFacts(
  facts: DecisionSnapshotFacts,
  options: { includeSummaryLines?: boolean } = {},
): RuntimeLongTaskDecisionSnapshot {
  const decisionState = selectDecisionState(facts)
  const nextAction = selectNextAction(decisionState, facts)
  const canClaimCompleted = decisionState === 'completed_ready'
    && facts.sourceCanClaimCompleted === true
  const canResume = facts.sourceCanResume === true
    && decisionState !== 'blocked'
    && decisionState !== 'completed_ready'
  const snapshot: RuntimeLongTaskDecisionSnapshot = {
    schemaVersion: RUNTIME_LONG_TASK_DECISION_SNAPSHOT_SCHEMA_VERSION,
    decisionState,
    nextAction,
    currentTaskState: facts.currentTaskState,
    canResume,
    canClaimCompleted,
    wouldHardGateBlock: facts.wouldHardGateBlock,
    hasCompletionClaimMismatch: facts.hasCompletionClaimMismatch,
    hasReconciliationMismatch: facts.hasReconciliationMismatch,
    ...(facts.softPolicyNextAction ? { softPolicyNextAction: facts.softPolicyNextAction } : {}),
    ...(facts.hardGateDryRunDecision ? { hardGateDryRunDecision: facts.hardGateDryRunDecision } : {}),
    ...(facts.hardGateContractState ? { hardGateContractState: facts.hardGateContractState } : {}),
    ...(facts.toolReconciliationState ? { toolReconciliationState: facts.toolReconciliationState } : {}),
    requirements: normalizeRequirementsForState(facts.requirements, decisionState),
    risks: normalizeRisksForState(facts.risks, decisionState, facts),
    doNotRepeatSideEffectRefs: mergeSafeRefLists(facts.doNotRepeatSideEffectRefs),
    safeSummaryLines: [],
  }
  if (options.includeSummaryLines !== false) {
    snapshot.safeSummaryLines = formatTrustedRuntimeLongTaskDecisionSnapshotLines(snapshot)
  }
  return snapshot
}

function selectDecisionState(facts: DecisionSnapshotFacts): RuntimeLongTaskDecisionSnapshotState {
  if (!facts.hasContext) {
    return 'no_context'
  }
  if (facts.blocked || facts.wouldHardGateBlock) {
    return 'blocked'
  }
  if (facts.hasCompletionClaimMismatch) {
    return 'mismatch'
  }
  if (facts.resumeRequired) {
    return 'resume_required'
  }
  if (facts.hasReconciliationMismatch) {
    return facts.toolReconciliationState === 'needs_quality_gate_update'
      || facts.toolReconciliationState === 'unverified'
      ? 'verify_required'
      : 'review_required'
  }
  if (facts.unverified) {
    return 'verify_required'
  }
  if (facts.currentTaskState === 'completed' && facts.sourceCanClaimCompleted) {
    return 'completed_ready'
  }
  if (facts.currentTaskState === 'completed') {
    return 'verify_required'
  }
  if (facts.currentTaskState === 'running' || facts.currentTaskState === 'not_started') {
    return 'continue'
  }
  return facts.hasContext ? 'continue' : 'no_context'
}

function snapshotHasContext(input: {
  currentTaskState: RuntimeLongTaskDecisionSnapshotTaskState
  softPolicyNextAction: RuntimeLongTaskSoftPolicyNextAction | undefined
  hardGateDryRunDecision: RuntimeLongTaskFinalAnswerHardGateDryRunDecision | undefined
  hardGateContractState: RuntimeLongTaskFinalAnswerHardGateContractState | undefined
  toolReconciliationState: RuntimeLongTaskToolReconciliationState | undefined
  requirements: string[]
  risks: string[]
  doNotRepeatSideEffectRefs: string[]
  hasCompletionClaimMismatch: boolean
  hasReconciliationMismatch: boolean
  wouldHardGateBlock: boolean
  blocked: boolean
  unverified: boolean
}) {
  return Boolean(
    input.currentTaskState !== 'no_context'
    || input.softPolicyNextAction
    || input.hardGateDryRunDecision
    || input.hardGateContractState
    || input.toolReconciliationState
    || input.requirements.length
    || input.risks.length
    || input.doNotRepeatSideEffectRefs.length
    || input.hasCompletionClaimMismatch
    || input.hasReconciliationMismatch
    || input.wouldHardGateBlock
    || input.blocked
    || input.unverified,
  )
}

function selectNextAction(
  decisionState: RuntimeLongTaskDecisionSnapshotState,
  facts: DecisionSnapshotFacts,
): RuntimeLongTaskDecisionSnapshotNextAction {
  switch (decisionState) {
    case 'blocked':
      return 'state_blocked'
    case 'mismatch':
      return 'review_final_answer_claim'
    case 'resume_required':
      return 'refresh_resume'
    case 'verify_required':
      return facts.hasReconciliationMismatch ? 'review_reconciliation' : 'verify_or_state_unverified'
    case 'review_required':
      return 'review_reconciliation'
    case 'completed_ready':
      return 'state_completed_verified'
    case 'continue':
      return 'continue_task'
    case 'no_context':
      return 'none'
  }
}

function normalizeRequirementsForState(
  requirements: string[],
  decisionState: RuntimeLongTaskDecisionSnapshotState,
) {
  return mergeSafeCodeLists(
    requirements,
    decisionState === 'resume_required' ? ['decision_snapshot.resume_required'] : undefined,
    decisionState === 'mismatch' ? ['decision_snapshot.completion_claim_mismatch'] : undefined,
    decisionState === 'verify_required' ? ['decision_snapshot.verification_required'] : undefined,
    decisionState === 'review_required' ? ['decision_snapshot.review_required'] : undefined,
    decisionState === 'blocked' ? ['decision_snapshot.blocked_status'] : undefined,
  )
}

function normalizeRisksForState(
  risks: string[],
  decisionState: RuntimeLongTaskDecisionSnapshotState,
  facts: DecisionSnapshotFacts,
) {
  return mergeSafeCodeLists(
    risks,
    decisionState === 'mismatch' ? ['decision_snapshot.risk_completion_claim_guard_mismatch'] : undefined,
    facts.hasReconciliationMismatch ? ['decision_snapshot.risk_tool_reconciliation_mismatch'] : undefined,
    facts.wouldHardGateBlock ? ['decision_snapshot.risk_hard_gate_would_block'] : undefined,
    facts.doNotRepeatSideEffectRefs.length ? ['decision_snapshot.risk_repeat_side_effects'] : undefined,
  )
}

function combineTaskStates(
  states: Array<RuntimeLongTaskHarnessState | undefined>,
): RuntimeLongTaskDecisionSnapshotTaskState {
  const safeStates = states.filter((state): state is RuntimeLongTaskHarnessState => Boolean(state))
  if (!safeStates.length) {
    return 'no_context'
  }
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
  return safeStates.includes('completed') ? 'completed' : 'no_context'
}

function readbackTaskState(
  readback: RuntimeLongTaskHarnessReadbackCard | undefined,
): RuntimeLongTaskHarnessState | undefined {
  if (readback?.taskState) {
    return readback.taskState
  }
  if (
    readback?.overallState
    && readback.overallState !== 'no_context'
  ) {
    return readback.overallState
  }
  return undefined
}

function softPolicyTaskState(
  state: RuntimeLongTaskSoftPolicyState | undefined,
): RuntimeLongTaskHarnessState | undefined {
  switch (state) {
    case 'blocked':
      return 'blocked'
    case 'running':
    case 'resume_required':
      return 'running'
    case 'completed':
      return 'completed'
    case 'unverified':
      return 'unverified'
    case 'no_context':
    case undefined:
      return undefined
  }
}

function toolReconciliationRequirement(
  state: RuntimeLongTaskToolReconciliationState | undefined,
) {
  switch (state) {
    case 'needs_todo_update':
      return ['decision_snapshot.tool_reconciliation_required', 'decision_snapshot.todo_reconciliation_required']
    case 'needs_quality_gate_update':
      return ['decision_snapshot.tool_reconciliation_required', 'decision_snapshot.quality_gate_reconciliation_required']
    case 'blocked':
    case 'unverified':
      return ['decision_snapshot.tool_reconciliation_required']
    case 'aligned':
    case 'no_context':
    case undefined:
      return []
  }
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

function mergeSafeRefLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeRefList(value)))].sort()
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
