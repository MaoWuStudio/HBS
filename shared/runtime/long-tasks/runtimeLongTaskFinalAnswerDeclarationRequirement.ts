// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeLongTaskCompletionClaimDetection,
  isRuntimeLongTaskCompletionClaimMismatchDetection,
  sanitizeRuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimDetection,
  type RuntimeLongTaskCompletionClaimState,
} from './runtimeLongTaskCompletionClaimDetector'
import {
  sanitizeRuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshot,
  type RuntimeLongTaskDecisionSnapshotState,
} from './runtimeLongTaskDecisionSnapshot'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateContract,
  type RuntimeLongTaskFinalAnswerHardGateContractState,
} from './runtimeLongTaskFinalAnswerHardGateContract'
import {
  buildRuntimeLongTaskFinalAnswerHardGateEnablementPolicy,
  sanitizeRuntimeLongTaskFinalAnswerHardGateEnablementPolicy,
  type RuntimeLongTaskFinalAnswerHardGateEnablementMode,
  type RuntimeLongTaskFinalAnswerHardGateEnablementPolicy,
  type RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput,
} from './runtimeLongTaskFinalAnswerHardGateEnablementPolicy'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness,
  type RuntimeLongTaskFinalAnswerHardGateReadiness,
  type RuntimeLongTaskFinalAnswerHardGateReadinessInput,
  type RuntimeLongTaskFinalAnswerHardGateReadinessState,
} from './runtimeLongTaskFinalAnswerHardGateReadiness'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRunDecision,
} from './runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'
import type { RuntimeLongTaskAuthorityBindingState } from '../runtimeLongTaskAuthorityBinding'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_DECLARATION_REQUIREMENT_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-declaration-requirement.v1' as const

export type RuntimeLongTaskFinalAnswerDeclarationRequirementFlag =
  | 'off'
  | 'observe_only'
  | 'require_declaration'

export type RuntimeLongTaskFinalAnswerDeclarationRequirementState =
  | 'not_required'
  | 'required'
  | 'satisfied'
  | 'failed_open'

export type RuntimeLongTaskFinalAnswerDeclarationKind =
  | 'none'
  | 'blocked'
  | 'unverified'

export interface RuntimeLongTaskFinalAnswerDeclarationRequirementInput {
  featureFlag?: RuntimeLongTaskFinalAnswerDeclarationRequirementFlag | null
  finalAnswerText?: string | null
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
  completionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null
  decisionSnapshot?: RuntimeLongTaskDecisionSnapshot | null
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null
  hardGateReadiness?: RuntimeLongTaskFinalAnswerHardGateReadiness | null
  readinessSource?: RuntimeLongTaskFinalAnswerHardGateReadinessInput | null
  enablementPolicy?: RuntimeLongTaskFinalAnswerHardGateEnablementPolicy | null
  enablementPolicySource?: RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput | null
}

export interface RuntimeLongTaskFinalAnswerDeclarationRequirement {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_DECLARATION_REQUIREMENT_SCHEMA_VERSION
  declarationRequirementState: RuntimeLongTaskFinalAnswerDeclarationRequirementState
  requestedFlag: RuntimeLongTaskFinalAnswerDeclarationRequirementFlag
  policyMode?: RuntimeLongTaskFinalAnswerHardGateEnablementMode
  claimState?: RuntimeLongTaskCompletionClaimState
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  decisionState?: RuntimeLongTaskDecisionSnapshotState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  readinessState?: RuntimeLongTaskFinalAnswerHardGateReadinessState
  authorityState?: RuntimeLongTaskAuthorityBindingState
  requiredDeclaration: RuntimeLongTaskFinalAnswerDeclarationKind
  canRecordMetadata: boolean
  canChangeAnswerNow: false
  canAppendVisibleHostNoteNow: false
  canExecuteTools: false
  canRequestPermissions: false
  canRetry: false
  canBlockFinalizationNow: false
  mustFailOpen: true
  mustNotExecuteTools: true
  mustNotMutateAnswerSilently: true
  visibleHostNoteDefaultEnabled: false
  visibleHostNoteRequiresFeatureFlag: true
  hasTrustedPolicySource: boolean
  hasTrustedReadinessSource: boolean
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  hasCompletionClaimMismatch: boolean
  answerRef?: string
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface DeclarationFacts {
  hasContext: boolean
  requestedFlag: RuntimeLongTaskFinalAnswerDeclarationRequirementFlag
  hasTrustedPolicySource: boolean
  hasTrustedReadinessSource: boolean
  policyMode?: RuntimeLongTaskFinalAnswerHardGateEnablementMode
  policyCanInterceptNow: boolean
  readinessState?: RuntimeLongTaskFinalAnswerHardGateReadinessState
  authorityState?: RuntimeLongTaskAuthorityBindingState
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  claimState?: RuntimeLongTaskCompletionClaimState
  claimDetected: boolean
  ambiguousClaim: boolean
  hasBlockedDeclarationSignal: boolean
  hasUnverifiedDeclarationSignal: boolean
  hasCompletionClaimMismatch: boolean
  guardCanClaimCompleted: boolean
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  decisionState?: RuntimeLongTaskDecisionSnapshotState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  softGuardCanClaimCompleted: boolean
  persistedActiveClaimed: boolean
  answerRef?: string
  persistedRequirements: string[]
  persistedRisks: string[]
}

const SAFE_FLAGS = new Set<RuntimeLongTaskFinalAnswerDeclarationRequirementFlag>([
  'off',
  'observe_only',
  'require_declaration',
])

const SAFE_STATES = new Set<RuntimeLongTaskFinalAnswerDeclarationRequirementState>([
  'not_required',
  'required',
  'satisfied',
  'failed_open',
])

const SAFE_DECLARATION_KINDS = new Set<RuntimeLongTaskFinalAnswerDeclarationKind>([
  'none',
  'blocked',
  'unverified',
])

const SAFE_POLICY_MODES = new Set<RuntimeLongTaskFinalAnswerHardGateEnablementMode>([
  'off',
  'observe_only',
  'require_declaration',
  'hard_block_candidate',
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

const SAFE_READINESS_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateReadinessState>([
  'no_context',
  'not_applicable',
  'insufficient_context',
  'eligible',
])

const SAFE_AUTHORITY_STATES = new Set<RuntimeLongTaskAuthorityBindingState>([
  'no_context',
  'authoritative',
  'supporting',
  'non_authoritative',
  'stale',
  'mismatch',
])

const SAFE_REQUIREMENT_CODES = new Set([
  'final_answer_declaration.ambiguous_claim_fails_open',
  'final_answer_declaration.authoritative_verification_required',
  'final_answer_declaration.completed_claim_required',
  'final_answer_declaration.completion_claim_mismatch_required',
  'final_answer_declaration.declaration_required',
  'final_answer_declaration.declaration_satisfied',
  'final_answer_declaration.decision_snapshot_mismatch_required',
  'final_answer_declaration.eligible_readiness_required',
  'final_answer_declaration.fail_open_required',
  'final_answer_declaration.feature_flag_required',
  'final_answer_declaration.hard_gate_contract_mismatch_required',
  'final_answer_declaration.hard_gate_dry_run_must_not_pass',
  'final_answer_declaration.host_note_feature_flag_required',
  'final_answer_declaration.live_source_recompute_required',
  'final_answer_declaration.no_current_runtime_effect',
  'final_answer_declaration.no_declaration_required',
  'final_answer_declaration.policy_require_declaration_required',
  'final_answer_declaration.readiness_source_required',
  'final_answer_declaration.soft_guard_must_not_claim_completed',
  'final_answer_declaration.source_recompute_required',
  'final_answer_declaration.trusted_policy_source_required',
])

const SAFE_RISK_CODES = new Set([
  'final_answer_declaration.risk_ambiguous_completion_language',
  'final_answer_declaration.risk_authoritative_failure_declares_blocked',
  'final_answer_declaration.risk_completed_claim_without_authority',
  'final_answer_declaration.risk_metadata_only_observation',
  'final_answer_declaration.risk_missing_authority_source',
  'final_answer_declaration.risk_persisted_metadata_not_authority',
  'final_answer_declaration.risk_regex_detector_limited',
  'final_answer_declaration.risk_visible_note_not_default',
])

const SAFE_ANSWER_REF_PATTERN = /^final_answer:fnv1a32:[a-z0-9]+$/

const TRUSTED_DECLARATION_LINE_PATTERNS = [
  /^finalAnswerDeclarationRequirement state=(?:not_required|required|satisfied|failed_open) flag=(?:off|observe_only|require_declaration) policy=(?:missing|off|observe_only|require_declaration|hard_block_candidate) claim=(?:missing|no_claim|claims_completed|ambiguous) declaration=(?:none|blocked|unverified) canChangeAnswer=false mustFailOpen=true$/,
  /^finalAnswerDeclarationRequirementSources trustedPolicy=(?:true|false) trustedReadiness=(?:true|false) readiness=(?:missing|no_context|not_applicable|insufficient_context|eligible) authority=(?:missing|no_context|authoritative|supporting|non_authoritative|stale|mismatch) dryRun=(?:missing|pass|block|unverified) contract=(?:missing|no_context|pass|mismatch|unverified|blocked) decision=(?:missing|no_context|continue|resume_required|verify_required|review_required|blocked|completed_ready|mismatch)$/,
  /^finalAnswerDeclarationRequirementBounds metadata=true visibleNoteDefault=false visibleNoteRequiresFeatureFlag=true executeTools=false requestPermissions=false retry=false mutateAnswer=false blockFinalization=false$/,
  /^finalAnswerDeclarationRequirementAnswer answerRef=final_answer:fnv1a32:[a-z0-9]+$/,
  /^finalAnswerDeclarationRequirementRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^finalAnswerDeclarationRequirementRisks=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

const PUBLIC_DECLARATION_LINE_PATTERNS = [
  /^finalAnswerDeclarationRequirement state=(?:not_required|failed_open) flag=(?:off|observe_only|require_declaration) policy=(?:missing|off|observe_only) claim=(?:missing|no_claim|ambiguous) declaration=none canChangeAnswer=false mustFailOpen=true$/,
  /^finalAnswerDeclarationRequirementSources trustedPolicy=false trustedReadiness=false readiness=(?:missing|no_context|not_applicable|insufficient_context|eligible) authority=(?:missing|no_context|supporting|non_authoritative|stale|mismatch) dryRun=(?:missing|pass|block|unverified) contract=(?:missing|no_context|pass|mismatch|unverified|blocked) decision=(?:missing|no_context|continue|resume_required|verify_required|review_required|blocked|completed_ready|mismatch)$/,
  /^finalAnswerDeclarationRequirementBounds metadata=true visibleNoteDefault=false visibleNoteRequiresFeatureFlag=true executeTools=false requestPermissions=false retry=false mutateAnswer=false blockFinalization=false$/,
  /^finalAnswerDeclarationRequirementAnswer answerRef=final_answer:fnv1a32:[a-z0-9]+$/,
]

export function buildRuntimeLongTaskFinalAnswerDeclarationRequirement(
  input: RuntimeLongTaskFinalAnswerDeclarationRequirementInput,
): RuntimeLongTaskFinalAnswerDeclarationRequirement | undefined {
  const facts = factsFromSources(input)
  if (!facts.hasContext) {
    return undefined
  }
  return createDeclarationRequirementFromFacts(facts, { trustedSourceFacts: true })
}

export function sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement(
  value: unknown,
  sourceInput?: RuntimeLongTaskFinalAnswerDeclarationRequirementInput,
): RuntimeLongTaskFinalAnswerDeclarationRequirement | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskFinalAnswerDeclarationRequirement(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_DECLARATION_REQUIREMENT_SCHEMA_VERSION) {
    return undefined
  }
  const facts = factsFromPersistedObject(value)
  if (!facts.hasContext) {
    return undefined
  }
  return createDeclarationRequirementFromFacts(facts, { trustedSourceFacts: false })
}

export function formatRuntimeLongTaskFinalAnswerDeclarationRequirementLines(
  requirement: RuntimeLongTaskFinalAnswerDeclarationRequirement,
): string[] {
  return sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirement(requirement)?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskFinalAnswerDeclarationRequirementLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafePublicLine(item)))]
}

function factsFromSources(input: RuntimeLongTaskFinalAnswerDeclarationRequirementInput): DeclarationFacts {
  const requestedFlag = readEnum(input.featureFlag, SAFE_FLAGS) ?? 'off'
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, { softGuard })
  const completionClaimDetection = input.finalAnswerText !== undefined
    ? buildRuntimeLongTaskCompletionClaimDetection({
      finalAnswerText: input.finalAnswerText,
      softGuard,
      hardGateDryRun,
    })
    : sanitizeRuntimeLongTaskCompletionClaimDetection(input.completionClaimDetection, {
      ...(softGuard ? { softGuard } : {}),
      ...(hardGateDryRun ? { hardGateDryRun } : {}),
    })
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract, {
    ...(softGuard ? { softGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
    ...(completionClaimDetection ? { completionClaimDetection } : {}),
  })
  const policySource = createPolicySource(input, requestedFlag)
  const readinessSource = input.readinessSource ?? policySource?.readinessSource
  const decisionSnapshot = sanitizeRuntimeLongTaskDecisionSnapshot(input.decisionSnapshot)
  const readiness = sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness(
    input.hardGateReadiness,
    readinessSource ?? undefined,
  )
  const enablementPolicy = policySource
    ? buildRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(policySource)
    : sanitizeRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(input.enablementPolicy)
  const hasTrustedPolicySource = Boolean(policySource && enablementPolicy)
  const hasTrustedReadinessSource = Boolean(readinessSource && readiness)
  const hasCompletionClaimMismatch = isRuntimeLongTaskCompletionClaimMismatchDetection(completionClaimDetection)
  const answerRef = answerRefFromText(input.finalAnswerText)
  const hasContext = Boolean(
    requestedFlag !== 'off'
    || softGuard
    || hardGateDryRun
    || completionClaimDetection
    || hardGateContract
    || decisionSnapshot
    || readiness
    || enablementPolicy
    || answerRef
  )
  return {
    hasContext,
    requestedFlag,
    hasTrustedPolicySource,
    hasTrustedReadinessSource,
    ...(enablementPolicy?.mode ? { policyMode: enablementPolicy.mode } : {}),
    policyCanInterceptNow: enablementPolicy?.canInterceptNow === true,
    ...(readiness?.readinessState ? { readinessState: readiness.readinessState } : {}),
    ...(readiness?.authorityState ? { authorityState: readiness.authorityState } : {}),
    hasAuthoritativeVerification: readiness?.hasAuthoritativeVerification === true || enablementPolicy?.hasAuthoritativeVerification === true,
    hasAuthoritativePass: readiness?.hasAuthoritativePass === true || enablementPolicy?.hasAuthoritativePass === true,
    hasAuthoritativeFail: readiness?.hasAuthoritativeFail === true || enablementPolicy?.hasAuthoritativeFail === true,
    ...(completionClaimDetection?.claimState ? { claimState: completionClaimDetection.claimState } : {}),
    claimDetected: completionClaimDetection?.completionClaimDetected === true,
    ambiguousClaim: completionClaimDetection?.claimState === 'ambiguous'
      || completionClaimDetection?.ambiguousCompletionLanguage === true,
    hasBlockedDeclarationSignal: (completionClaimDetection?.signalCounts.blocked ?? 0) > 0,
    hasUnverifiedDeclarationSignal: (completionClaimDetection?.signalCounts.unverified ?? 0) > 0,
    hasCompletionClaimMismatch,
    guardCanClaimCompleted: completionClaimDetection?.guardCanClaimCompleted === true,
    ...(hardGateDryRun?.decision || completionClaimDetection?.dryRunDecision ? { dryRunDecision: hardGateDryRun?.decision ?? completionClaimDetection?.dryRunDecision } : {}),
    ...(decisionSnapshot?.decisionState ? { decisionState: decisionSnapshot.decisionState } : {}),
    ...(hardGateContract?.state ? { hardGateContractState: hardGateContract.state } : {}),
    softGuardCanClaimCompleted: softGuard?.canClaimCompleted === true,
    persistedActiveClaimed: Boolean(input.enablementPolicy && !policySource),
    ...(answerRef ? { answerRef } : {}),
    persistedRequirements: [],
    persistedRisks: [],
  }
}

function factsFromPersistedObject(value: Record<string, unknown>): DeclarationFacts {
  const requestedFlag = readEnum(value.requestedFlag, SAFE_FLAGS) ?? 'off'
  const requestedState = readEnum(value.declarationRequirementState, SAFE_STATES)
  const policyMode = readEnum(value.policyMode, SAFE_POLICY_MODES)
  const claimState = readEnum(value.claimState, SAFE_CLAIM_STATES)
  const dryRunDecision = readEnum(value.dryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const decisionState = readEnum(value.decisionState, SAFE_DECISION_STATES)
  const hardGateContractState = readEnum(value.hardGateContractState, SAFE_HARD_GATE_STATES)
  const readinessState = readEnum(value.readinessState, SAFE_READINESS_STATES)
  const authorityState = readEnum(value.authorityState, SAFE_AUTHORITY_STATES)
  const requiredDeclaration = readEnum(value.requiredDeclaration, SAFE_DECLARATION_KINDS)
  const persistedActiveClaimed = requestedState === 'required'
    || requestedState === 'satisfied'
    || readBoolean(value.canChangeAnswerNow) === true
    || readBoolean(value.canAppendVisibleHostNoteNow) === true
    || readBoolean(value.canExecuteTools) === true
    || readBoolean(value.canRequestPermissions) === true
    || readBoolean(value.canRetry) === true
    || readBoolean(value.canBlockFinalizationNow) === true
    || readBoolean(value.hasTrustedPolicySource) === true
    || readBoolean(value.hasTrustedReadinessSource) === true
    || readBoolean(value.hasAuthoritativeVerification) === true
  const persistedRequirements = mergeSafeRequirementLists(value.requirements)
  const persistedRisks = mergeSafeRiskLists(value.risks)
  const answerRef = isSafeRef(value.answerRef) ? value.answerRef.trim() : undefined
  const hasContext = Boolean(
    requestedState
    || requestedFlag !== 'off'
    || policyMode
    || claimState
    || dryRunDecision
    || decisionState
    || hardGateContractState
    || readinessState
    || authorityState
    || requiredDeclaration
    || persistedActiveClaimed
    || persistedRequirements.length
    || persistedRisks.length
    || answerRef
  )
  return {
    hasContext,
    requestedFlag,
    hasTrustedPolicySource: false,
    hasTrustedReadinessSource: false,
    ...(policyMode ? { policyMode } : {}),
    policyCanInterceptNow: false,
    ...(readinessState ? { readinessState } : {}),
    ...(authorityState ? { authorityState } : {}),
    hasAuthoritativeVerification: false,
    hasAuthoritativePass: false,
    hasAuthoritativeFail: false,
    ...(claimState ? { claimState } : {}),
    claimDetected: claimState === 'claims_completed',
    ambiguousClaim: claimState === 'ambiguous',
    hasBlockedDeclarationSignal: requiredDeclaration === 'blocked',
    hasUnverifiedDeclarationSignal: requiredDeclaration === 'unverified',
    hasCompletionClaimMismatch: false,
    guardCanClaimCompleted: false,
    ...(dryRunDecision ? { dryRunDecision } : {}),
    ...(decisionState ? { decisionState } : {}),
    ...(hardGateContractState ? { hardGateContractState } : {}),
    softGuardCanClaimCompleted: false,
    persistedActiveClaimed,
    ...(answerRef ? { answerRef } : {}),
    persistedRequirements,
    persistedRisks,
  }
}

function createDeclarationRequirementFromFacts(
  facts: DeclarationFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerDeclarationRequirement {
  const declarationRequirementState = selectDeclarationRequirementState(facts, options)
  const requiredDeclaration = selectRequiredDeclaration(facts, declarationRequirementState)
  const requirement: RuntimeLongTaskFinalAnswerDeclarationRequirement = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_DECLARATION_REQUIREMENT_SCHEMA_VERSION,
    declarationRequirementState,
    requestedFlag: facts.requestedFlag,
    ...(facts.policyMode ? { policyMode: facts.policyMode } : {}),
    ...(facts.claimState ? { claimState: facts.claimState } : {}),
    ...(facts.dryRunDecision ? { dryRunDecision: facts.dryRunDecision } : {}),
    ...(facts.decisionState ? { decisionState: facts.decisionState } : {}),
    ...(facts.hardGateContractState ? { hardGateContractState: facts.hardGateContractState } : {}),
    ...(facts.readinessState ? { readinessState: facts.readinessState } : {}),
    ...(facts.authorityState ? { authorityState: facts.authorityState } : {}),
    requiredDeclaration,
    canRecordMetadata: true,
    canChangeAnswerNow: false,
    canAppendVisibleHostNoteNow: false,
    canExecuteTools: false,
    canRequestPermissions: false,
    canRetry: false,
    canBlockFinalizationNow: false,
    mustFailOpen: true,
    mustNotExecuteTools: true,
    mustNotMutateAnswerSilently: true,
    visibleHostNoteDefaultEnabled: false,
    visibleHostNoteRequiresFeatureFlag: true,
    hasTrustedPolicySource: options.trustedSourceFacts && facts.hasTrustedPolicySource,
    hasTrustedReadinessSource: options.trustedSourceFacts && facts.hasTrustedReadinessSource,
    hasAuthoritativeVerification: options.trustedSourceFacts && facts.hasAuthoritativeVerification,
    hasAuthoritativePass: options.trustedSourceFacts && facts.hasAuthoritativePass,
    hasAuthoritativeFail: options.trustedSourceFacts && facts.hasAuthoritativeFail,
    hasCompletionClaimMismatch: options.trustedSourceFacts && facts.hasCompletionClaimMismatch,
    ...(facts.answerRef ? { answerRef: facts.answerRef } : {}),
    requirements: buildRequirements(facts, declarationRequirementState, requiredDeclaration, options),
    risks: buildRisks(facts, declarationRequirementState, requiredDeclaration, options),
    safeSummaryLines: [],
  }
  requirement.safeSummaryLines = formatTrustedRuntimeLongTaskFinalAnswerDeclarationRequirementLines(requirement)
  return requirement
}

function selectDeclarationRequirementState(
  facts: DeclarationFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerDeclarationRequirementState {
  if (facts.requestedFlag === 'off') {
    return 'not_required'
  }
  if (!options.trustedSourceFacts || !facts.hasTrustedPolicySource || !facts.hasTrustedReadinessSource) {
    return 'failed_open'
  }
  if (facts.ambiguousClaim) {
    return 'failed_open'
  }
  if (facts.requestedFlag === 'require_declaration' && facts.claimState === 'claims_completed' && !facts.hasAuthoritativeVerification) {
    return 'failed_open'
  }
  if (facts.requestedFlag === 'observe_only' || facts.policyMode === 'observe_only') {
    return 'not_required'
  }
  if (facts.policyMode !== 'require_declaration' || facts.policyCanInterceptNow !== true) {
    return 'failed_open'
  }
  if (facts.claimState !== 'claims_completed') {
    return hasExplicitDeclarationSignal(facts) ? 'satisfied' : 'not_required'
  }
  if (!isTriggerComplete(facts)) {
    return missingLiveAuthoritySource(facts) ? 'failed_open' : 'not_required'
  }
  return 'required'
}

function isTriggerComplete(facts: DeclarationFacts) {
  return facts.claimDetected
    && facts.hasCompletionClaimMismatch
    && facts.guardCanClaimCompleted !== true
    && facts.softGuardCanClaimCompleted !== true
    && facts.dryRunDecision !== 'pass'
    && (facts.decisionState === 'mismatch' || facts.decisionState === 'review_required' || facts.decisionState === 'blocked')
    && (facts.hardGateContractState === 'mismatch' || facts.hardGateContractState === 'blocked')
    && facts.readinessState === 'eligible'
    && facts.hasAuthoritativeVerification
}

function missingLiveAuthoritySource(facts: DeclarationFacts) {
  return !facts.hasAuthoritativeVerification
    || facts.readinessState !== 'eligible'
    || !facts.hasTrustedReadinessSource
    || !facts.hasTrustedPolicySource
}

function hasExplicitDeclarationSignal(facts: DeclarationFacts) {
  return facts.hasBlockedDeclarationSignal || facts.hasUnverifiedDeclarationSignal
}

function selectRequiredDeclaration(
  facts: DeclarationFacts,
  state: RuntimeLongTaskFinalAnswerDeclarationRequirementState,
): RuntimeLongTaskFinalAnswerDeclarationKind {
  if (state === 'not_required' || state === 'failed_open') {
    return 'none'
  }
  if (facts.hasAuthoritativeFail || facts.dryRunDecision === 'block' || facts.hardGateContractState === 'blocked' || facts.hasBlockedDeclarationSignal) {
    return 'blocked'
  }
  return 'unverified'
}

function buildRequirements(
  facts: DeclarationFacts,
  state: RuntimeLongTaskFinalAnswerDeclarationRequirementState,
  requiredDeclaration: RuntimeLongTaskFinalAnswerDeclarationKind,
  options: { trustedSourceFacts: boolean },
) {
  return mergeSafeRequirementLists(
    facts.persistedRequirements,
    ['final_answer_declaration.fail_open_required', 'final_answer_declaration.no_current_runtime_effect'],
    facts.requestedFlag === 'off' ? ['final_answer_declaration.feature_flag_required'] : undefined,
    facts.requestedFlag === 'observe_only' ? ['final_answer_declaration.no_declaration_required'] : undefined,
    facts.requestedFlag !== 'off' && (!options.trustedSourceFacts || !facts.hasTrustedPolicySource)
      ? ['final_answer_declaration.trusted_policy_source_required', 'final_answer_declaration.source_recompute_required']
      : undefined,
    facts.requestedFlag !== 'off' && (!options.trustedSourceFacts || !facts.hasTrustedReadinessSource)
      ? ['final_answer_declaration.readiness_source_required', 'final_answer_declaration.live_source_recompute_required']
      : undefined,
    facts.requestedFlag !== 'off' && options.trustedSourceFacts && !facts.hasAuthoritativeVerification
      ? ['final_answer_declaration.authoritative_verification_required']
      : undefined,
    facts.requestedFlag !== 'off' && facts.policyMode !== 'require_declaration'
      ? ['final_answer_declaration.policy_require_declaration_required']
      : undefined,
    state === 'failed_open' && facts.ambiguousClaim ? ['final_answer_declaration.ambiguous_claim_fails_open'] : undefined,
    state === 'required' ? ['final_answer_declaration.declaration_required'] : undefined,
    state === 'satisfied' ? ['final_answer_declaration.declaration_satisfied'] : undefined,
    state === 'not_required' ? ['final_answer_declaration.no_declaration_required'] : undefined,
    facts.claimState !== 'claims_completed' && state !== 'satisfied' ? ['final_answer_declaration.completed_claim_required'] : undefined,
    facts.claimState === 'claims_completed' && !facts.hasCompletionClaimMismatch ? ['final_answer_declaration.completion_claim_mismatch_required'] : undefined,
    facts.guardCanClaimCompleted || facts.softGuardCanClaimCompleted ? ['final_answer_declaration.soft_guard_must_not_claim_completed'] : undefined,
    facts.dryRunDecision === 'pass' ? ['final_answer_declaration.hard_gate_dry_run_must_not_pass'] : undefined,
    facts.decisionState && facts.decisionState !== 'mismatch' && facts.decisionState !== 'review_required'
      ? ['final_answer_declaration.decision_snapshot_mismatch_required']
      : undefined,
    facts.hardGateContractState && facts.hardGateContractState !== 'mismatch' && facts.hardGateContractState !== 'blocked'
      ? ['final_answer_declaration.hard_gate_contract_mismatch_required']
      : undefined,
    facts.readinessState && facts.readinessState !== 'eligible' ? ['final_answer_declaration.eligible_readiness_required'] : undefined,
    requiredDeclaration !== 'none' ? ['final_answer_declaration.host_note_feature_flag_required'] : undefined,
    facts.persistedActiveClaimed ? ['final_answer_declaration.source_recompute_required'] : undefined,
  )
}

function buildRisks(
  facts: DeclarationFacts,
  state: RuntimeLongTaskFinalAnswerDeclarationRequirementState,
  requiredDeclaration: RuntimeLongTaskFinalAnswerDeclarationKind,
  options: { trustedSourceFacts: boolean },
) {
  return mergeSafeRiskLists(
    facts.persistedRisks,
    facts.requestedFlag !== 'off' ? ['final_answer_declaration.risk_metadata_only_observation'] : undefined,
    state === 'required' ? ['final_answer_declaration.risk_completed_claim_without_authority'] : undefined,
    state === 'failed_open' && facts.ambiguousClaim ? ['final_answer_declaration.risk_ambiguous_completion_language'] : undefined,
    requiredDeclaration === 'blocked' ? ['final_answer_declaration.risk_authoritative_failure_declares_blocked'] : undefined,
    requiredDeclaration !== 'none' ? ['final_answer_declaration.risk_visible_note_not_default'] : undefined,
    facts.claimState === 'claims_completed' ? ['final_answer_declaration.risk_regex_detector_limited'] : undefined,
    facts.requestedFlag !== 'off' && (!options.trustedSourceFacts || !facts.hasTrustedPolicySource || !facts.hasTrustedReadinessSource || !facts.hasAuthoritativeVerification)
      ? ['final_answer_declaration.risk_missing_authority_source']
      : undefined,
    facts.persistedActiveClaimed || (!options.trustedSourceFacts && facts.requestedFlag !== 'off')
      ? ['final_answer_declaration.risk_persisted_metadata_not_authority']
      : undefined,
  )
}

function createPolicySource(
  input: RuntimeLongTaskFinalAnswerDeclarationRequirementInput,
  requestedFlag: RuntimeLongTaskFinalAnswerDeclarationRequirementFlag,
): RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput | undefined {
  if (input.enablementPolicySource) {
    return {
      ...input.enablementPolicySource,
      featureFlag: requestedFlag,
    }
  }
  if (!input.readinessSource) {
    return undefined
  }
  return {
    featureFlag: requestedFlag,
    readinessSource: input.readinessSource,
    ...input.readinessSource,
  }
}

function formatTrustedRuntimeLongTaskFinalAnswerDeclarationRequirementLines(
  requirement: RuntimeLongTaskFinalAnswerDeclarationRequirement,
): string[] {
  const lines = [
    [
      `finalAnswerDeclarationRequirement state=${requirement.declarationRequirementState}`,
      `flag=${requirement.requestedFlag}`,
      `policy=${requirement.policyMode ?? 'missing'}`,
      `claim=${requirement.claimState ?? 'missing'}`,
      `declaration=${requirement.requiredDeclaration}`,
      'canChangeAnswer=false',
      'mustFailOpen=true',
    ].join(' '),
    [
      `finalAnswerDeclarationRequirementSources trustedPolicy=${requirement.hasTrustedPolicySource ? 'true' : 'false'}`,
      `trustedReadiness=${requirement.hasTrustedReadinessSource ? 'true' : 'false'}`,
      `readiness=${requirement.readinessState ?? 'missing'}`,
      `authority=${requirement.authorityState ?? 'missing'}`,
      `dryRun=${requirement.dryRunDecision ?? 'missing'}`,
      `contract=${requirement.hardGateContractState ?? 'missing'}`,
      `decision=${requirement.decisionState ?? 'missing'}`,
    ].join(' '),
    'finalAnswerDeclarationRequirementBounds metadata=true visibleNoteDefault=false visibleNoteRequiresFeatureFlag=true executeTools=false requestPermissions=false retry=false mutateAnswer=false blockFinalization=false',
  ]
  if (requirement.answerRef) {
    lines.push(`finalAnswerDeclarationRequirementAnswer answerRef=${requirement.answerRef}`)
  }
  const requirements = mergeSafeRequirementLists(requirement.requirements)
  if (requirements.length) {
    lines.push(`finalAnswerDeclarationRequirementRequirements=${requirements.join(', ')}`)
  }
  const risks = mergeSafeRiskLists(requirement.risks)
  if (risks.length) {
    lines.push(`finalAnswerDeclarationRequirementRisks=${risks.join(', ')}`)
  }
  return sanitizeTrustedRuntimeLongTaskFinalAnswerDeclarationRequirementLines(lines)
}

function sanitizeTrustedRuntimeLongTaskFinalAnswerDeclarationRequirementLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafeTrustedLine(item)))]
}

function isSafeTrustedLine(line: string) {
  if (TRUSTED_DECLARATION_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    if (line.startsWith('finalAnswerDeclarationRequirementRequirements=')) {
      return safeCodeLine(line, 'finalAnswerDeclarationRequirementRequirements=', SAFE_REQUIREMENT_CODES)
    }
    if (line.startsWith('finalAnswerDeclarationRequirementRisks=')) {
      return safeCodeLine(line, 'finalAnswerDeclarationRequirementRisks=', SAFE_RISK_CODES)
    }
    return true
  }
  return false
}

function isSafePublicLine(line: string) {
  return PUBLIC_DECLARATION_LINE_PATTERNS.some((pattern) => pattern.test(line))
}

function safeCodeLine(line: string, prefix: string, allowed: Set<string>) {
  const payload = line.slice(prefix.length)
  const codes = payload.split(',').map((item) => item.trim()).filter(Boolean)
  return codes.length > 0 && codes.every((code) => allowed.has(code))
}

function mergeSafeRequirementLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value, SAFE_REQUIREMENT_CODES)))].sort()
}

function mergeSafeRiskLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value, SAFE_RISK_CODES)))].sort()
}

function safeCodeList(value: unknown, allowedCodes: Set<string>): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && allowedCodes.has(item)))]
}

function answerRefFromText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined
  }
  return `final_answer:fnv1a32:${hashText(value.trim())}`
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function isSafeRef(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ANSWER_REF_PATTERN.test(value.trim())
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
