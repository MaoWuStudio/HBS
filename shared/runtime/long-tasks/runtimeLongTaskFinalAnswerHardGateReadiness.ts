// SPDX-License-Identifier: MPL-2.0
import {
  isRuntimeLongTaskCompletionClaimMismatchDetection,
  sanitizeRuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimState,
} from './runtimeLongTaskCompletionClaimDetector'
import {
  sanitizeRuntimeLongTaskAuthorityBinding,
  type RuntimeLongTaskAuthorityBinding,
  type RuntimeLongTaskAuthorityBindingInput,
  type RuntimeLongTaskAuthorityBindingState,
} from '../runtimeLongTaskAuthorityBinding'
import {
  sanitizeRuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshotState,
} from './runtimeLongTaskDecisionSnapshot'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateBoundary,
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

export const RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_READINESS_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-hard-gate-readiness.v1' as const

export type RuntimeLongTaskFinalAnswerHardGateReadinessState =
  | 'no_context'
  | 'not_applicable'
  | 'insufficient_context'
  | 'eligible'

export interface RuntimeLongTaskFinalAnswerHardGateReadinessInput {
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
  completionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null
  decisionSnapshot?: RuntimeLongTaskDecisionSnapshot | null
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null
  authorityBinding?: RuntimeLongTaskAuthorityBinding | null
  authorityBindingSource?: RuntimeLongTaskAuthorityBindingInput | null
}

export interface RuntimeLongTaskFinalAnswerHardGateReadiness {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_READINESS_SCHEMA_VERSION
  readinessState: RuntimeLongTaskFinalAnswerHardGateReadinessState
  eligibleForHardGate: boolean
  canBlockNow: false
  canAppendCorrectionTurnNow: false
  canExecuteTools: false
  canMutateExistingAnswer: false
  claimState?: RuntimeLongTaskCompletionClaimState
  guardCanClaimCompleted: boolean
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  decisionState?: RuntimeLongTaskDecisionSnapshotState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  requestedBoundary?: RuntimeLongTaskFinalAnswerHardGateBoundary
  effectiveBoundary?: RuntimeLongTaskFinalAnswerHardGateBoundary
  authorityState?: RuntimeLongTaskAuthorityBindingState
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface ReadinessFacts {
  hasContext: boolean
  hasCompletionClaimMismatch: boolean
  claimState?: RuntimeLongTaskCompletionClaimState
  guardCanClaimCompleted: boolean
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  decisionState?: RuntimeLongTaskDecisionSnapshotState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  requestedBoundary?: RuntimeLongTaskFinalAnswerHardGateBoundary
  effectiveBoundary?: RuntimeLongTaskFinalAnswerHardGateBoundary
  hasSoftGuard: boolean
  hasDryRun: boolean
  hasClaimDetection: boolean
  hasDecisionSnapshot: boolean
  hasHardGateContract: boolean
  hasAuthorityBinding: boolean
  decisionReportsMismatch: boolean
  contractReportsMismatch: boolean
  authorityState?: RuntimeLongTaskAuthorityBindingState
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  hasStaleAuthorityEvidence: boolean
  persistedAuthorityClaimed: boolean
  persistedRequirements: string[]
  persistedRisks: string[]
}

const SAFE_READINESS_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateReadinessState>([
  'no_context',
  'not_applicable',
  'insufficient_context',
  'eligible',
])
const SAFE_CLAIM_STATES = new Set<RuntimeLongTaskCompletionClaimState>([
  'no_claim',
  'claims_completed',
  'ambiguous',
])
const SAFE_DRY_RUN_DECISIONS = new Set<RuntimeLongTaskFinalAnswerHardGateDryRunDecision>([
  'pass',
  'block',
  'unverified',
])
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
const SAFE_HARD_GATE_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateContractState>([
  'no_context',
  'pass',
  'mismatch',
  'unverified',
  'blocked',
])
const SAFE_AUTHORITY_STATES = new Set<RuntimeLongTaskAuthorityBindingState>([
  'no_context',
  'authoritative',
  'supporting',
  'non_authoritative',
  'stale',
  'mismatch',
])
const SAFE_BOUNDARIES = new Set<RuntimeLongTaskFinalAnswerHardGateBoundary>([
  'observe_only',
  'metadata_only',
  'correction_turn',
  'hard_block',
])
const SAFE_READINESS_REQUIREMENT_CODES = new Set([
  'hard_gate_readiness.completed_claim_mismatch',
  'hard_gate_readiness.completion_claim_detection_required',
  'hard_gate_readiness.decision_snapshot_mismatch_required',
  'hard_gate_readiness.decision_snapshot_required',
  'hard_gate_readiness.dry_run_required',
  'hard_gate_readiness.future_hard_gate_feature_gate_required',
  'hard_gate_readiness.hard_gate_contract_mismatch_required',
  'hard_gate_readiness.hard_gate_contract_required',
  'hard_gate_readiness.authority_binding_required',
  'hard_gate_readiness.current_authoritative_fail_required_for_hard_block',
  'hard_gate_readiness.current_authoritative_pass_required_for_hard_allow',
  'hard_gate_readiness.current_authoritative_verification_required',
  'hard_gate_readiness.live_source_recompute_required',
  'hard_gate_readiness.no_completed_claim_mismatch',
  'hard_gate_readiness.no_current_runtime_effect',
  'hard_gate_readiness.persisted_authority_not_accepted',
  'hard_gate_readiness.soft_guard_required',
  'hard_gate_readiness.source_context_required',
  'hard_gate_readiness.source_recompute_required',
  'hard_gate_readiness.stale_authority_requires_rerun',
])
const SAFE_READINESS_RISK_CODES = new Set([
  'hard_gate_readiness.risk_authority_binding_missing',
  'hard_gate_readiness.risk_authority_not_current',
  'hard_gate_readiness.risk_authoritative_failure_detected',
  'hard_gate_readiness.risk_completed_claim_without_guard_pass',
  'hard_gate_readiness.risk_hard_gate_not_enabled',
  'hard_gate_readiness.risk_hard_gate_would_not_pass',
  'hard_gate_readiness.risk_metadata_only_observation',
  'hard_gate_readiness.risk_persisted_metadata_not_authority',
])
const SAFE_READINESS_SIMPLE_LINE_PATTERNS = [
  /^finalAnswerHardGateReadiness state=(?:no_context|not_applicable|insufficient_context|eligible) eligible=(?:true|false) canBlockNow=false claim=(?:no_claim|claims_completed|ambiguous|missing) guardCanClaimCompleted=(?:true|false) dryRun=(?:pass|block|unverified|missing)$/,
  /^finalAnswerHardGateReadinessSources decision=(?:no_context|continue|resume_required|verify_required|review_required|blocked|completed_ready|mismatch|missing) contract=(?:no_context|pass|mismatch|unverified|blocked|missing)$/,
  /^finalAnswerHardGateReadinessBoundary requested=(?:observe_only|metadata_only|correction_turn|hard_block|missing) effective=(?:observe_only|metadata_only|correction_turn|hard_block|missing)$/,
  /^finalAnswerHardGateReadinessAuthority state=(?:no_context|supporting|non_authoritative|stale|mismatch|missing) authoritativeVerification=false authoritativePass=false authoritativeFail=false$/,
]

const TRUSTED_READINESS_SIMPLE_LINE_PATTERNS = [
  /^finalAnswerHardGateReadiness state=(?:no_context|not_applicable|insufficient_context|eligible) eligible=(?:true|false) canBlockNow=false claim=(?:no_claim|claims_completed|ambiguous|missing) guardCanClaimCompleted=(?:true|false) dryRun=(?:pass|block|unverified|missing)$/,
  /^finalAnswerHardGateReadinessSources decision=(?:no_context|continue|resume_required|verify_required|review_required|blocked|completed_ready|mismatch|missing) contract=(?:no_context|pass|mismatch|unverified|blocked|missing)$/,
  /^finalAnswerHardGateReadinessBoundary requested=(?:observe_only|metadata_only|correction_turn|hard_block|missing) effective=(?:observe_only|metadata_only|correction_turn|hard_block|missing)$/,
  /^finalAnswerHardGateReadinessAuthority state=(?:no_context|authoritative|supporting|non_authoritative|stale|mismatch|missing) authoritativeVerification=(?:true|false) authoritativePass=(?:true|false) authoritativeFail=(?:true|false)$/,
]

export function buildRuntimeLongTaskFinalAnswerHardGateReadiness(
  input: RuntimeLongTaskFinalAnswerHardGateReadinessInput,
): RuntimeLongTaskFinalAnswerHardGateReadiness | undefined {
  const facts = factsFromSources(input)
  if (!facts.hasContext) {
    return undefined
  }
  return createReadinessFromFacts(facts, { trustedSourceFacts: true })
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness(
  value: unknown,
  sourceInput?: RuntimeLongTaskFinalAnswerHardGateReadinessInput,
): RuntimeLongTaskFinalAnswerHardGateReadiness | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskFinalAnswerHardGateReadiness(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_READINESS_SCHEMA_VERSION) {
    return undefined
  }
  const facts = factsFromPersistedObject(value)
  if (!facts.hasContext) {
    return undefined
  }
  return createReadinessFromFacts(facts, { trustedSourceFacts: false })
}

export function formatRuntimeLongTaskFinalAnswerHardGateReadinessLines(
  readiness: RuntimeLongTaskFinalAnswerHardGateReadiness,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness(readiness)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateReadinessLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafeReadinessLine(item)))]
}

function factsFromSources(input: RuntimeLongTaskFinalAnswerHardGateReadinessInput): ReadinessFacts {
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard,
  })
  const completionClaimDetection = sanitizeRuntimeLongTaskCompletionClaimDetection(input.completionClaimDetection, {
    softGuard,
    hardGateDryRun,
  })
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract, {
    ...(softGuard ? { softGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
    ...(completionClaimDetection ? { completionClaimDetection } : {}),
  })
  const decisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(input.decisionSnapshot, {
    ...(softGuard ? { finalAnswerSoftGuard: softGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
    ...(completionClaimDetection ? { completionClaimDetection } : {}),
    ...(hardGateContract ? { hardGateContract } : {}),
  })
  const authorityBinding = sanitizeRuntimeLongTaskAuthorityBinding(
    input.authorityBinding,
    input.authorityBindingSource ?? undefined,
  )
  const hasCompletionClaimMismatch = isRuntimeLongTaskCompletionClaimMismatchDetection(completionClaimDetection)
  const decisionReportsMismatch = decisionSnapshot?.hasCompletionClaimMismatch === true
    || decisionSnapshot?.decisionState === 'mismatch'
  const contractReportsMismatch = hardGateContract?.state === 'mismatch'
  const authorityFacts = summarizeAuthorityBinding(authorityBinding)
  return {
    hasContext: Boolean(
      softGuard
      || hardGateDryRun
      || completionClaimDetection
      || decisionSnapshot
      || hardGateContract,
    ),
    hasCompletionClaimMismatch,
    ...(completionClaimDetection?.claimState ? { claimState: completionClaimDetection.claimState } : {}),
    guardCanClaimCompleted: softGuard?.canClaimCompleted === true,
    ...(hardGateDryRun?.decision ? { dryRunDecision: hardGateDryRun.decision } : {}),
    ...(decisionSnapshot?.decisionState ? { decisionState: decisionSnapshot.decisionState } : {}),
    ...(hardGateContract?.state ? { hardGateContractState: hardGateContract.state } : {}),
    ...(hardGateContract?.requestedBoundary ? { requestedBoundary: hardGateContract.requestedBoundary } : {}),
    ...(hardGateContract?.effectiveBoundary ? { effectiveBoundary: hardGateContract.effectiveBoundary } : {}),
    hasSoftGuard: Boolean(softGuard),
    hasDryRun: Boolean(hardGateDryRun),
    hasClaimDetection: Boolean(completionClaimDetection),
    hasDecisionSnapshot: Boolean(decisionSnapshot),
    hasHardGateContract: Boolean(hardGateContract),
    hasAuthorityBinding: Boolean(authorityBinding),
    decisionReportsMismatch,
    contractReportsMismatch,
    ...authorityFacts,
    persistedAuthorityClaimed: false,
    persistedRequirements: [],
    persistedRisks: [],
  }
}

function factsFromPersistedObject(value: Record<string, unknown>): ReadinessFacts {
  const claimState = readEnum(value.claimState, SAFE_CLAIM_STATES)
  const dryRunDecision = readEnum(value.dryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const decisionState = readEnum(value.decisionState, SAFE_DECISION_STATES)
  const hardGateContractState = readEnum(value.hardGateContractState, SAFE_HARD_GATE_STATES)
  const requestedBoundary = readEnum(value.requestedBoundary, SAFE_BOUNDARIES)
  const effectiveBoundary = readEnum(value.effectiveBoundary, SAFE_BOUNDARIES)
  const rawAuthorityState = readEnum(value.authorityState, SAFE_AUTHORITY_STATES)
  const authorityState = rawAuthorityState === 'authoritative' ? undefined : rawAuthorityState
  const persistedAuthorityClaimed = rawAuthorityState === 'authoritative'
    || readBoolean(value.hasAuthoritativeVerification) === true
    || readBoolean(value.hasAuthoritativePass) === true
    || readBoolean(value.hasAuthoritativeFail) === true
  const persistedRequirements = mergeSafeRequirementLists(value.requirements)
  const persistedRisks = mergeSafeRiskLists(value.risks)
  const guardCanClaimCompleted = readBoolean(value.guardCanClaimCompleted) === true
  const hasCompletionClaimMismatch = claimState === 'claims_completed'
    && (guardCanClaimCompleted !== true || dryRunDecision !== 'pass')
  const decisionReportsMismatch = decisionState === 'mismatch'
    || persistedRequirements.includes('hard_gate_readiness.decision_snapshot_mismatch_required')
  const contractReportsMismatch = hardGateContractState === 'mismatch'
    || persistedRequirements.includes('hard_gate_readiness.hard_gate_contract_mismatch_required')
  const hasContext = Boolean(
    claimState
    || dryRunDecision
    || decisionState
    || hardGateContractState
    || requestedBoundary
    || effectiveBoundary
    || authorityState
    || persistedAuthorityClaimed
    || persistedRequirements.length
    || persistedRisks.length
  )
  return {
    hasContext,
    hasCompletionClaimMismatch,
    ...(claimState ? { claimState } : {}),
    guardCanClaimCompleted,
    ...(dryRunDecision ? { dryRunDecision } : {}),
    ...(decisionState ? { decisionState } : {}),
    ...(hardGateContractState ? { hardGateContractState } : {}),
    ...(requestedBoundary ? { requestedBoundary } : {}),
    ...(effectiveBoundary ? { effectiveBoundary } : {}),
    hasSoftGuard: false,
    hasDryRun: Boolean(dryRunDecision),
    hasClaimDetection: Boolean(claimState),
    hasDecisionSnapshot: Boolean(decisionState),
    hasHardGateContract: Boolean(hardGateContractState),
    hasAuthorityBinding: Boolean(authorityState),
    decisionReportsMismatch,
    contractReportsMismatch,
    ...(authorityState ? { authorityState } : {}),
    hasAuthoritativeVerification: false,
    hasAuthoritativePass: false,
    hasAuthoritativeFail: false,
    hasStaleAuthorityEvidence: authorityState === 'stale',
    persistedAuthorityClaimed,
    persistedRequirements,
    persistedRisks,
  }
}

function createReadinessFromFacts(
  facts: ReadinessFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerHardGateReadiness {
  const readinessState = selectReadinessState(facts, options)
  const eligibleForHardGate = readinessState === 'eligible'
  const readiness: RuntimeLongTaskFinalAnswerHardGateReadiness = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_READINESS_SCHEMA_VERSION,
    readinessState,
    eligibleForHardGate,
    canBlockNow: false,
    canAppendCorrectionTurnNow: false,
    canExecuteTools: false,
    canMutateExistingAnswer: false,
    ...(facts.claimState ? { claimState: facts.claimState } : {}),
    guardCanClaimCompleted: facts.guardCanClaimCompleted === true,
    ...(facts.dryRunDecision ? { dryRunDecision: facts.dryRunDecision } : {}),
    ...(facts.decisionState ? { decisionState: facts.decisionState } : {}),
    ...(facts.hardGateContractState ? { hardGateContractState: facts.hardGateContractState } : {}),
    ...(facts.requestedBoundary ? { requestedBoundary: facts.requestedBoundary } : {}),
    ...(facts.effectiveBoundary ? { effectiveBoundary: facts.effectiveBoundary } : {}),
    ...(facts.authorityState ? { authorityState: facts.authorityState } : {}),
    hasAuthoritativeVerification: facts.hasAuthoritativeVerification === true,
    hasAuthoritativePass: facts.hasAuthoritativePass === true,
    hasAuthoritativeFail: facts.hasAuthoritativeFail === true,
    requirements: buildRequirements(facts, readinessState),
    risks: buildRisks(facts, readinessState),
    safeSummaryLines: [],
  }
  readiness.safeSummaryLines = formatTrustedRuntimeLongTaskFinalAnswerHardGateReadinessLines(readiness)
  return readiness
}

function selectReadinessState(
  facts: ReadinessFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerHardGateReadinessState {
  if (!facts.hasContext) {
    return 'no_context'
  }
  if (!facts.hasCompletionClaimMismatch && completedClaimWouldNeedHardAllowAuthority(facts)) {
    return 'insufficient_context'
  }
  if (!facts.hasCompletionClaimMismatch) {
    return 'not_applicable'
  }
  if (!options.trustedSourceFacts || !hasAllRequiredMismatchSources(facts)) {
    return 'insufficient_context'
  }
  return 'eligible'
}

function hasAllRequiredMismatchSources(facts: ReadinessFacts) {
  return facts.hasSoftGuard
    && facts.hasDryRun
    && facts.hasClaimDetection
    && facts.hasDecisionSnapshot
    && facts.hasHardGateContract
    && facts.hasAuthorityBinding
    && facts.hasAuthoritativeVerification
    && facts.guardCanClaimCompleted !== true
    && facts.dryRunDecision !== 'pass'
    && facts.decisionReportsMismatch
    && facts.contractReportsMismatch
}

function buildRequirements(
  facts: ReadinessFacts,
  readinessState: RuntimeLongTaskFinalAnswerHardGateReadinessState,
) {
  return mergeSafeRequirementLists(
    facts.persistedRequirements,
    readinessState === 'no_context' ? ['hard_gate_readiness.source_context_required'] : undefined,
    readinessState === 'not_applicable' ? ['hard_gate_readiness.no_completed_claim_mismatch'] : undefined,
    readinessState === 'eligible' ? [
      'hard_gate_readiness.completed_claim_mismatch',
      'hard_gate_readiness.future_hard_gate_feature_gate_required',
      'hard_gate_readiness.live_source_recompute_required',
    ] : undefined,
    readinessState === 'insufficient_context' ? [
      'hard_gate_readiness.source_recompute_required',
      ...missingSourceRequirements(facts),
    ] : undefined,
    facts.hasCompletionClaimMismatch && !facts.decisionReportsMismatch
      ? ['hard_gate_readiness.decision_snapshot_mismatch_required']
      : undefined,
    facts.hasCompletionClaimMismatch && !facts.contractReportsMismatch
      ? ['hard_gate_readiness.hard_gate_contract_mismatch_required']
      : undefined,
    facts.persistedAuthorityClaimed ? ['hard_gate_readiness.persisted_authority_not_accepted'] : undefined,
    !facts.hasAuthorityBinding && completedClaimNeedsAuthorityContext(facts)
      ? ['hard_gate_readiness.authority_binding_required']
      : undefined,
    facts.hasAuthorityBinding && !facts.hasAuthoritativeVerification && completedClaimNeedsAuthorityContext(facts)
      ? ['hard_gate_readiness.current_authoritative_verification_required']
      : undefined,
    facts.hasStaleAuthorityEvidence ? ['hard_gate_readiness.stale_authority_requires_rerun'] : undefined,
    completedClaimWouldNeedHardAllowAuthority(facts) && !facts.hasAuthoritativePass
      ? ['hard_gate_readiness.current_authoritative_pass_required_for_hard_allow']
      : undefined,
    completedClaimWouldNeedHardBlockAuthority(facts) && !facts.hasAuthoritativeFail
      ? ['hard_gate_readiness.current_authoritative_fail_required_for_hard_block']
      : undefined,
    ['hard_gate_readiness.no_current_runtime_effect'],
  )
}

function buildRisks(
  facts: ReadinessFacts,
  readinessState: RuntimeLongTaskFinalAnswerHardGateReadinessState,
) {
  return mergeSafeRiskLists(
    facts.persistedRisks,
    facts.hasCompletionClaimMismatch ? [
      'hard_gate_readiness.risk_completed_claim_without_guard_pass',
      'hard_gate_readiness.risk_hard_gate_would_not_pass',
    ] : undefined,
    completedClaimNeedsAuthorityContext(facts) && !facts.hasAuthorityBinding
      ? ['hard_gate_readiness.risk_authority_binding_missing']
      : undefined,
    facts.hasStaleAuthorityEvidence || (facts.hasAuthorityBinding && !facts.hasAuthoritativeVerification)
      ? ['hard_gate_readiness.risk_authority_not_current']
      : undefined,
    facts.hasAuthoritativeFail ? ['hard_gate_readiness.risk_authoritative_failure_detected'] : undefined,
    readinessState === 'eligible' ? [
      'hard_gate_readiness.risk_hard_gate_not_enabled',
      'hard_gate_readiness.risk_metadata_only_observation',
    ] : undefined,
    readinessState === 'insufficient_context' ? ['hard_gate_readiness.risk_persisted_metadata_not_authority'] : undefined,
  )
}

function missingSourceRequirements(facts: ReadinessFacts) {
  return mergeSafeRequirementLists(
    !facts.hasSoftGuard ? ['hard_gate_readiness.soft_guard_required'] : undefined,
    !facts.hasDryRun ? ['hard_gate_readiness.dry_run_required'] : undefined,
    !facts.hasClaimDetection ? ['hard_gate_readiness.completion_claim_detection_required'] : undefined,
    !facts.hasDecisionSnapshot ? ['hard_gate_readiness.decision_snapshot_required'] : undefined,
    !facts.hasHardGateContract ? ['hard_gate_readiness.hard_gate_contract_required'] : undefined,
    !facts.hasAuthorityBinding ? ['hard_gate_readiness.authority_binding_required'] : undefined,
    facts.hasAuthorityBinding && !facts.hasAuthoritativeVerification
      ? ['hard_gate_readiness.current_authoritative_verification_required']
      : undefined,
  )
}

function formatTrustedRuntimeLongTaskFinalAnswerHardGateReadinessLines(
  readiness: RuntimeLongTaskFinalAnswerHardGateReadiness,
): string[] {
  const lines = [
    [
      `finalAnswerHardGateReadiness state=${readiness.readinessState}`,
      `eligible=${readiness.eligibleForHardGate ? 'true' : 'false'}`,
      'canBlockNow=false',
      `claim=${readiness.claimState ?? 'missing'}`,
      `guardCanClaimCompleted=${readiness.guardCanClaimCompleted ? 'true' : 'false'}`,
      `dryRun=${readiness.dryRunDecision ?? 'missing'}`,
    ].join(' '),
    [
      `finalAnswerHardGateReadinessSources decision=${readiness.decisionState ?? 'missing'}`,
      `contract=${readiness.hardGateContractState ?? 'missing'}`,
    ].join(' '),
    [
      `finalAnswerHardGateReadinessBoundary requested=${readiness.requestedBoundary ?? 'missing'}`,
      `effective=${readiness.effectiveBoundary ?? 'missing'}`,
    ].join(' '),
    [
      `finalAnswerHardGateReadinessAuthority state=${readiness.authorityState ?? 'missing'}`,
      `authoritativeVerification=${readiness.hasAuthoritativeVerification ? 'true' : 'false'}`,
      `authoritativePass=${readiness.hasAuthoritativePass ? 'true' : 'false'}`,
      `authoritativeFail=${readiness.hasAuthoritativeFail ? 'true' : 'false'}`,
    ].join(' '),
  ]
  const requirements = mergeSafeRequirementLists(readiness.requirements)
  if (requirements.length) {
    lines.push(`finalAnswerHardGateReadinessRequirements=${requirements.join(', ')}`)
  }
  const risks = mergeSafeRiskLists(readiness.risks)
  if (risks.length) {
    lines.push(`finalAnswerHardGateReadinessRisks=${risks.join(', ')}`)
  }
  return sanitizeTrustedRuntimeLongTaskFinalAnswerHardGateReadinessLines(lines)
}

function summarizeAuthorityBinding(binding: RuntimeLongTaskAuthorityBinding | undefined) {
  const authoritativeEvidence = binding?.evidence.filter((item) => item.authorityLevel === 'authoritative') ?? []
  return {
    ...(binding?.authorityState ? { authorityState: binding.authorityState } : {}),
    hasAuthoritativeVerification: authoritativeEvidence.some((item) => item.evidenceKind === 'verification_run'),
    hasAuthoritativePass: authoritativeEvidence.some((item) => item.evidenceKind === 'verification_run' && item.outcome === 'pass'),
    hasAuthoritativeFail: authoritativeEvidence.some((item) => item.evidenceKind === 'verification_run' && item.outcome === 'fail'),
    hasStaleAuthorityEvidence: binding?.counts.stale ? binding.counts.stale > 0 : false,
  }
}

function completedClaimNeedsAuthorityContext(facts: ReadinessFacts) {
  return facts.claimState === 'claims_completed'
    || facts.guardCanClaimCompleted
    || facts.dryRunDecision === 'pass'
    || facts.dryRunDecision === 'block'
    || facts.decisionState === 'completed_ready'
    || facts.hardGateContractState === 'pass'
    || facts.hardGateContractState === 'blocked'
    || facts.hasCompletionClaimMismatch
}

function completedClaimWouldNeedHardAllowAuthority(facts: ReadinessFacts) {
  return facts.claimState === 'claims_completed'
    && !facts.hasCompletionClaimMismatch
    && (
      facts.guardCanClaimCompleted
      || facts.dryRunDecision === 'pass'
      || facts.decisionState === 'completed_ready'
      || facts.hardGateContractState === 'pass'
    )
    && !facts.hasAuthoritativePass
}

function completedClaimWouldNeedHardBlockAuthority(facts: ReadinessFacts) {
  return facts.claimState === 'claims_completed'
    && facts.hasCompletionClaimMismatch
    && (
      facts.dryRunDecision === 'block'
      || facts.hardGateContractState === 'blocked'
      || facts.hasAuthoritativeFail
    )
}

function isSafeReadinessLine(line: string) {
  if (SAFE_READINESS_SIMPLE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('finalAnswerHardGateReadinessRequirements=')) {
    const codes = line.slice('finalAnswerHardGateReadinessRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_READINESS_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateReadinessRisks=')) {
    const codes = line.slice('finalAnswerHardGateReadinessRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_READINESS_RISK_CODES.has(code))
  }
  return false
}

function sanitizeTrustedRuntimeLongTaskFinalAnswerHardGateReadinessLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isTrustedReadinessLine(item)))]
}

function isTrustedReadinessLine(line: string) {
  if (TRUSTED_READINESS_SIMPLE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('finalAnswerHardGateReadinessRequirements=')) {
    const codes = line.slice('finalAnswerHardGateReadinessRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_READINESS_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateReadinessRisks=')) {
    const codes = line.slice('finalAnswerHardGateReadinessRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_READINESS_RISK_CODES.has(code))
  }
  return false
}

function mergeSafeRequirementLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value, SAFE_READINESS_REQUIREMENT_CODES)))].sort()
}

function mergeSafeRiskLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value, SAFE_READINESS_RISK_CODES)))].sort()
}

function safeCodeList(value: unknown, allowedCodes: Set<string>): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && allowedCodes.has(item)))]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}
