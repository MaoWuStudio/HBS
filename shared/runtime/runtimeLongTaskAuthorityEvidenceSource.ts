// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeLongTaskAuthorityBinding,
  type RuntimeLongTaskAuthorityBindingInput,
  type RuntimeLongTaskAuthorityBindingToolIdentityInput,
  type RuntimeLongTaskAuthorityEvidenceKind,
  type RuntimeLongTaskAuthorityEvidenceOutcome,
  type RuntimeLongTaskAuthorityEvidenceProvenance,
} from './runtimeLongTaskAuthorityBinding'

export const RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_SOURCE_SCHEMA_VERSION = '2026-06-11.long-task-authority-evidence-source.v1' as const

export type RuntimeLongTaskAuthorityEvidenceSourceState =
  | 'no_context'
  | 'ready'
  | 'supporting_only'
  | 'stale'
  | 'mismatch'

export type RuntimeLongTaskAuthorityEvidenceSourceBindingMethod =
  | 'exact_check_identity'
  | 'quality_gate_status'
  | 'command_exact'
  | 'kind_regex'
  | 'workflow_run'
  | 'evidence_promotion'
  | 'none'

export type RuntimeLongTaskAuthorityEvidenceSourceKind =
  | 'runtime_tool_result'
  | 'quality_gate_status'
  | 'workflow_run'
  | 'runtime_evidence_promotion'
  | 'hydrated'
  | 'model_asserted'

export type RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus =
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'pending'
  | 'running'
  | 'skipped'

export interface RuntimeLongTaskAuthorityEvidenceSourceCheckFact {
  policyId?: string
  checkId?: string
  kind?: string
  required?: boolean
  normalizedCommandRef?: string
  normalizedFilesRef?: string
}

export interface RuntimeLongTaskAuthorityEvidenceSourcePolicyFact {
  policyId?: string
  checks?: RuntimeLongTaskAuthorityEvidenceSourceCheckFact[]
}

export interface RuntimeLongTaskAuthorityEvidenceSourceObservedFact {
  eventId?: string
  sourceKind?: RuntimeLongTaskAuthorityEvidenceSourceKind
  bindingMethod?: RuntimeLongTaskAuthorityEvidenceSourceBindingMethod
  evidenceKind?: RuntimeLongTaskAuthorityEvidenceKind
  provenance?: RuntimeLongTaskAuthorityEvidenceProvenance
  outcome?: RuntimeLongTaskAuthorityEvidenceOutcome
  qualityGateStatus?: RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus
  policyId?: string
  checkId?: string
  kind?: string
  required?: boolean
  normalizedCommandRef?: string
  normalizedFilesRef?: string
  stateVersionAtEvidence?: string
  stateVersionAtFinalize?: string
  toolCallRef?: string
  toolIdentity?: RuntimeLongTaskAuthorityBindingToolIdentityInput | string
  toolName?: string
  toolVersion?: string
  executorIdentity?: string
  mcpServerIdentity?: string
}

export interface RuntimeLongTaskAuthorityEvidenceSourceInput {
  policy?: RuntimeLongTaskAuthorityEvidenceSourcePolicyFact | null
  observedFacts?: RuntimeLongTaskAuthorityEvidenceSourceObservedFact[]
  stateVersionAtFinalize?: string
  workflowRunEvidence?: unknown[]
  runtimeEvidencePromotion?: unknown[]
}

export interface RuntimeLongTaskAuthorityEvidenceSourceCounts {
  requiredChecks: number
  observedFacts: number
  ready: number
  supporting: number
  stale: number
  mismatch: number
  fuzzyMatches: number
  statusOnly: number
  workflowRun: number
  promotedEvidence: number
  authorityInputs: number
}

export interface RuntimeLongTaskAuthorityEvidenceSource {
  schemaVersion: typeof RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_SOURCE_SCHEMA_VERSION
  sourceState: RuntimeLongTaskAuthorityEvidenceSourceState
  counts: RuntimeLongTaskAuthorityEvidenceSourceCounts
  authorityInput?: RuntimeLongTaskAuthorityBindingInput
  observedCheckIdentityRefs: string[]
  expectedCheckIdentityRefs: string[]
  stateVersionAtEvidenceRefs: string[]
  stateVersionAtFinalizeRefs: string[]
  toolIdentityRefs: string[]
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface EvaluatedFact {
  state: Exclude<RuntimeLongTaskAuthorityEvidenceSourceState, 'no_context'>
  authorityEvidence?: NonNullable<RuntimeLongTaskAuthorityBindingInput['evidence']>[number]
  expectedCheckIdentityRef?: string
  observedCheckIdentityRef?: string
  stateVersionAtEvidenceRef?: string
  stateVersionAtFinalizeRef?: string
  toolIdentityRef?: string
  requiredCheckKey?: string
  requirements: string[]
  risks: string[]
  flags: {
    fuzzyMatch: boolean
    statusOnly: boolean
    workflowRun: boolean
    promotedEvidence: boolean
  }
}

const SAFE_SOURCE_STATES = new Set<RuntimeLongTaskAuthorityEvidenceSourceState>([
  'no_context',
  'ready',
  'supporting_only',
  'stale',
  'mismatch',
])

const SAFE_PUBLIC_SOURCE_STATES = new Set<RuntimeLongTaskAuthorityEvidenceSourceState>([
  'no_context',
  'supporting_only',
  'stale',
  'mismatch',
])

const SAFE_SOURCE_KINDS = new Set<RuntimeLongTaskAuthorityEvidenceSourceKind>([
  'runtime_tool_result',
  'quality_gate_status',
  'workflow_run',
  'runtime_evidence_promotion',
  'hydrated',
  'model_asserted',
])

const SAFE_BINDING_METHODS = new Set<RuntimeLongTaskAuthorityEvidenceSourceBindingMethod>([
  'exact_check_identity',
  'quality_gate_status',
  'command_exact',
  'kind_regex',
  'workflow_run',
  'evidence_promotion',
  'none',
])

const SAFE_EVIDENCE_KINDS = new Set<RuntimeLongTaskAuthorityEvidenceKind>([
  'mutation',
  'read_only_observation',
  'verification_run',
])

const SAFE_PROVENANCE = new Set<RuntimeLongTaskAuthorityEvidenceProvenance>([
  'live_execution',
  'hydrated',
  'model_asserted',
])

const SAFE_OUTCOMES = new Set<RuntimeLongTaskAuthorityEvidenceOutcome>([
  'pass',
  'fail',
  'inconclusive',
])

const SAFE_QUALITY_GATE_STATUSES = new Set<RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus>([
  'passed',
  'failed',
  'blocked',
  'pending',
  'running',
  'skipped',
])

const SAFE_REQUIREMENT_CODES = new Set([
  'authority_evidence_source.current_state_version_required',
  'authority_evidence_source.check_identity_mismatch',
  'authority_evidence_source.command_files_identity_required',
  'authority_evidence_source.exact_check_identity_required',
  'authority_evidence_source.independent_observed_identity_required',
  'authority_evidence_source.live_execution_required',
  'authority_evidence_source.live_policy_required',
  'authority_evidence_source.live_source_required',
  'authority_evidence_source.policy_expected_check_required',
  'authority_evidence_source.policy_identity_mismatch',
  'authority_evidence_source.quality_gate_status_not_authority',
  'authority_evidence_source.quality_gate_status_mismatch',
  'authority_evidence_source.required_check_authority_required',
  'authority_evidence_source.required_check_required',
  'authority_evidence_source.state_version_mismatch',
  'authority_evidence_source.tool_identity_required',
  'authority_evidence_source.verification_outcome_required',
  'authority_evidence_source.verification_run_required',
])

const SAFE_RISK_CODES = new Set([
  'authority_evidence_source.risk_fuzzy_binding_not_authority',
  'authority_evidence_source.risk_hydrated_not_authority',
  'authority_evidence_source.risk_model_asserted_not_authority',
  'authority_evidence_source.risk_persisted_policy_not_evidence',
  'authority_evidence_source.risk_promotion_not_authority',
  'authority_evidence_source.risk_stale_after_mutation',
  'authority_evidence_source.risk_status_only_not_authority',
  'authority_evidence_source.risk_workflow_run_not_authority',
])

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_CHECK_IDENTITY_REF_PATTERN = /^quality_check_identity:fnv1a32:[a-z0-9]+$/
const SAFE_STATE_VERSION_REF_PATTERN = /^state_version:fnv1a32:[a-z0-9]+$/

const TRUSTED_SOURCE_LINE_PATTERNS = [
  /^authorityEvidenceSource state=(?:no_context|ready|supporting_only|stale|mismatch) checks=\d+ facts=\d+ ready=\d+ supporting=\d+ stale=\d+ mismatch=\d+ fuzzy=\d+ statusOnly=\d+ workflow=\d+ promoted=\d+ authorityInputs=\d+$/,
  /^authorityEvidenceSourceExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceStateVersions evidence=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)* finalize=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
]

const PUBLIC_SOURCE_LINE_PATTERNS = [
  /^authorityEvidenceSource state=(?:no_context|supporting_only|stale|mismatch) checks=\d+ facts=\d+ ready=0 supporting=\d+ stale=\d+ mismatch=\d+ fuzzy=\d+ statusOnly=\d+ workflow=\d+ promoted=\d+ authorityInputs=0$/,
  /^authorityEvidenceSourceExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceStateVersions evidence=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)* finalize=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceSourceToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
]

export function buildRuntimeLongTaskAuthorityEvidenceSource(
  input: RuntimeLongTaskAuthorityEvidenceSourceInput,
): RuntimeLongTaskAuthorityEvidenceSource {
  const requiredChecks = normalizedRequiredChecks(input.policy)
  const observedFacts = Array.isArray(input.observedFacts) ? input.observedFacts.filter(isRecord) : []
  const evaluations = observedFacts.map((fact, index) => evaluateObservedFact(fact, {
    index,
    requiredChecks,
    stateVersionAtFinalize: safeOptionalString(input.stateVersionAtFinalize),
  }))
  const missingRequiredCheckKeys = requiredChecks
    .map((check) => check.key)
    .filter((key) => !evaluations.some((evaluation) => evaluation.state === 'ready' && evaluation.requiredCheckKey === key))
  const workflowRunEvidenceCount = Array.isArray(input.workflowRunEvidence) ? input.workflowRunEvidence.length : 0
  const promotedEvidenceCount = Array.isArray(input.runtimeEvidencePromotion) ? input.runtimeEvidencePromotion.length : 0
  const sourceState = selectSourceState({
    hasPolicy: isRecord(input.policy),
    requiredChecks: requiredChecks.length,
    observedFacts: observedFacts.length,
    evaluations,
    missingRequiredCheckKeys,
    workflowRunEvidenceCount,
    promotedEvidenceCount,
  })
  const authorityEvidence = evaluations
    .map((evaluation) => evaluation.authorityEvidence)
    .filter((item): item is NonNullable<RuntimeLongTaskAuthorityBindingInput['evidence']>[number] => Boolean(item))
  const finalizeStateVersionRef = firstDefined(evaluations.map((evaluation) => evaluation.stateVersionAtFinalizeRef))
  const requirements = mergeSafeRequirementLists(
    !isRecord(input.policy) ? ['authority_evidence_source.live_policy_required'] : undefined,
    requiredChecks.length === 0 ? ['authority_evidence_source.required_check_required'] : undefined,
    policyHasRequiredCheckMissingIdentity(input.policy) ? ['authority_evidence_source.command_files_identity_required'] : undefined,
    missingRequiredCheckKeys.length > 0 ? ['authority_evidence_source.required_check_authority_required'] : undefined,
    evaluations.flatMap((evaluation) => evaluation.requirements),
    workflowRunEvidenceCount > 0 || promotedEvidenceCount > 0 ? ['authority_evidence_source.live_source_required'] : undefined,
  )
  const risks = mergeSafeRiskLists(
    evaluations.flatMap((evaluation) => evaluation.risks),
    workflowRunEvidenceCount > 0 ? ['authority_evidence_source.risk_workflow_run_not_authority'] : undefined,
    promotedEvidenceCount > 0 ? ['authority_evidence_source.risk_promotion_not_authority'] : undefined,
  )
  const counts = countSource({
    requiredChecks: requiredChecks.length,
    observedFacts: observedFacts.length,
    evaluations,
    workflowRunEvidenceCount,
    promotedEvidenceCount,
    authorityInputs: authorityEvidence.length,
  })
  const source: RuntimeLongTaskAuthorityEvidenceSource = {
    schemaVersion: RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_SOURCE_SCHEMA_VERSION,
    sourceState,
    counts,
    ...(authorityEvidence.length > 0 && finalizeStateVersionRef
      ? { authorityInput: { currentStateVersion: finalizeStateVersionRef, evidence: authorityEvidence } }
      : {}),
    expectedCheckIdentityRefs: uniqueSorted([
      ...requiredChecks.map((check) => check.identityRef),
      ...evaluations.map((evaluation) => evaluation.expectedCheckIdentityRef),
    ]),
    observedCheckIdentityRefs: uniqueSorted(evaluations.map((evaluation) => evaluation.observedCheckIdentityRef)),
    stateVersionAtEvidenceRefs: uniqueSorted(evaluations.map((evaluation) => evaluation.stateVersionAtEvidenceRef)),
    stateVersionAtFinalizeRefs: uniqueSorted(evaluations.map((evaluation) => evaluation.stateVersionAtFinalizeRef)),
    toolIdentityRefs: uniqueSorted(evaluations.map((evaluation) => evaluation.toolIdentityRef)),
    requirements,
    risks,
    safeSummaryLines: [],
  }
  source.safeSummaryLines = formatTrustedRuntimeLongTaskAuthorityEvidenceSourceLines(source)
  return source
}

export function sanitizeRuntimeLongTaskAuthorityEvidenceSource(
  value: unknown,
  sourceInput?: RuntimeLongTaskAuthorityEvidenceSourceInput,
): RuntimeLongTaskAuthorityEvidenceSource | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskAuthorityEvidenceSource(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_SOURCE_SCHEMA_VERSION) {
    return undefined
  }
  const counts = sanitizeCounts(value.counts)
  const expectedCheckIdentityRefs = safeRefList(value.expectedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const observedCheckIdentityRefs = safeRefList(value.observedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const stateVersionAtEvidenceRefs = safeRefList(value.stateVersionAtEvidenceRefs, SAFE_STATE_VERSION_REF_PATTERN)
  const stateVersionAtFinalizeRefs = safeRefList(value.stateVersionAtFinalizeRefs, SAFE_STATE_VERSION_REF_PATTERN)
  const toolIdentityRefs = safeRefList(value.toolIdentityRefs, /^tool_identity:fnv1a32:[a-z0-9]+$/)
  const persistedClaimedReady = value.sourceState === 'ready'
    || counts.ready > 0
    || counts.authorityInputs > 0
    || isRecord(value.authorityInput)
  const requirements = mergeSafeRequirementLists(
    value.requirements,
    persistedClaimedReady ? ['authority_evidence_source.live_source_required'] : undefined,
  )
  const risks = mergeSafeRiskLists(value.risks)
  const sourceState = selectPersistedSourceState({
    rawState: readEnum(value.sourceState, SAFE_SOURCE_STATES),
    counts,
    requirements,
    risks,
    persistedClaimedReady,
  })
  if (
    counts.observedFacts === 0
    && counts.requiredChecks === 0
    && expectedCheckIdentityRefs.length === 0
    && observedCheckIdentityRefs.length === 0
    && stateVersionAtEvidenceRefs.length === 0
    && stateVersionAtFinalizeRefs.length === 0
    && toolIdentityRefs.length === 0
    && requirements.length === 0
    && risks.length === 0
  ) {
    return undefined
  }
  const source: RuntimeLongTaskAuthorityEvidenceSource = {
    schemaVersion: RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_SOURCE_SCHEMA_VERSION,
    sourceState,
    counts: {
      ...counts,
      ready: 0,
      authorityInputs: 0,
    },
    expectedCheckIdentityRefs,
    observedCheckIdentityRefs,
    stateVersionAtEvidenceRefs,
    stateVersionAtFinalizeRefs,
    toolIdentityRefs,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  source.safeSummaryLines = sanitizeRuntimeLongTaskAuthorityEvidenceSourceLines(
    formatPublicRuntimeLongTaskAuthorityEvidenceSourceLines(source),
  )
  return source
}

export function formatRuntimeLongTaskAuthorityEvidenceSourceLines(
  source: RuntimeLongTaskAuthorityEvidenceSource,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskAuthorityEvidenceSource(source)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskAuthorityEvidenceSourceLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafePublicSourceLine(item)))]
}

function evaluateObservedFact(
  fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact,
  context: {
    index: number
    requiredChecks: NormalizedRequiredCheck[]
    stateVersionAtFinalize?: string
  },
): EvaluatedFact {
  const sourceKind = readEnum(fact.sourceKind, SAFE_SOURCE_KINDS) ?? 'model_asserted'
  const bindingMethod = readEnum(fact.bindingMethod, SAFE_BINDING_METHODS) ?? 'none'
  const evidenceKind = readEnum(fact.evidenceKind, SAFE_EVIDENCE_KINDS) ?? 'read_only_observation'
  const provenance = readEnum(fact.provenance, SAFE_PROVENANCE) ?? provenanceFromSourceKind(sourceKind)
  const outcome = readEnum(fact.outcome, SAFE_OUTCOMES) ?? 'inconclusive'
  const status = readEnum(fact.qualityGateStatus, SAFE_QUALITY_GATE_STATUSES)
  const expectedCheck = findExpectedCheck(fact, context.requiredChecks)
  const observedCheckIdentityRef = observedIdentityRef(fact, bindingMethod)
  const expectedCheckIdentityRef = expectedCheck?.identityRef
  const stateVersionAtEvidenceRef = stateVersionRef(fact.stateVersionAtEvidence)
  const stateVersionAtFinalizeRef = stateVersionRef(fact.stateVersionAtFinalize ?? context.stateVersionAtFinalize)
  const toolIdentityRef = toolIdentityRefFromFact(fact)
  const isWorkflowRun = sourceKind === 'workflow_run' || bindingMethod === 'workflow_run'
  const isPromotedEvidence = sourceKind === 'runtime_evidence_promotion' || bindingMethod === 'evidence_promotion'
  const isStatusOnly = sourceKind === 'quality_gate_status' || bindingMethod === 'quality_gate_status'
  const isFuzzy = bindingMethod === 'kind_regex' || bindingMethod === 'command_exact'
  const checkIdentityMatches = Boolean(
    observedCheckIdentityRef
    && expectedCheckIdentityRef
    && observedCheckIdentityRef === expectedCheckIdentityRef,
  )
  const policyMismatch = Boolean(
    safeOptionalString(fact.policyId)
    && expectedCheck
    && safeOptionalString(fact.policyId) !== expectedCheck.policyId,
  )
  const checkIdentityMismatch = Boolean(
    observedCheckIdentityRef
    && expectedCheckIdentityRef
    && observedCheckIdentityRef !== expectedCheckIdentityRef,
  )
  const statusContradiction = Boolean(status && outcomeContradictsStatus(outcome, status))
  const stateMismatch = Boolean(
    stateVersionAtEvidenceRef
    && stateVersionAtFinalizeRef
    && stateVersionAtEvidenceRef !== stateVersionAtFinalizeRef,
  )
  const requirements = buildRequirements({
    sourceKind,
    bindingMethod,
    evidenceKind,
    provenance,
    outcome,
    expectedCheck,
    observedCheckIdentityRef,
    checkIdentityMatches,
    checkIdentityMismatch,
    policyMismatch,
    statusContradiction,
    stateVersionAtEvidenceRef,
    stateVersionAtFinalizeRef,
    stateMismatch,
    toolIdentityRef,
    isStatusOnly,
    isFuzzy,
    isWorkflowRun,
    isPromotedEvidence,
  })
  const risks = buildRisks({
    sourceKind,
    provenance,
    isStatusOnly,
    isFuzzy,
    isWorkflowRun,
    isPromotedEvidence,
    stateMismatch,
  })
  const state = selectFactState({
    policyMismatch,
    checkIdentityMismatch,
    statusContradiction,
    checkIdentityMatches,
    stateMismatch,
    requirements,
    ready: Boolean(
      sourceKind === 'runtime_tool_result'
      && bindingMethod === 'exact_check_identity'
      && evidenceKind === 'verification_run'
      && provenance === 'live_execution'
      && outcome !== 'inconclusive'
      && expectedCheck
      && checkIdentityMatches
      && stateVersionAtEvidenceRef
      && stateVersionAtFinalizeRef
      && stateVersionAtEvidenceRef === stateVersionAtFinalizeRef
      && toolIdentityRef
    ),
  })
  const authorityEvidence = state === 'ready' && expectedCheck && stateVersionAtEvidenceRef && toolIdentityRef
    ? {
      evidenceId: hashedRef('authority_source_event', authorityEvidenceSeed(fact, context.index)),
      toolCallRef: hashedOptionalRef('tool_call', fact.toolCallRef ?? fact.eventId),
      toolIdentity: toolIdentityRef,
      evidenceKind: 'verification_run' as const,
      provenance: 'live_execution' as const,
      freshness: 'current' as const,
      outcome,
      bindingTarget: {
        kind: 'quality_check' as const,
        id: expectedCheck.checkRef,
      },
      checkId: expectedCheck.checkRef,
      checkIdentity: observedCheckIdentityRef,
      expectedCheckIdentity: expectedCheckIdentityRef,
      stateVersion: stateVersionAtEvidenceRef,
    }
    : undefined
  return {
    state,
    ...(authorityEvidence ? { authorityEvidence } : {}),
    ...(expectedCheckIdentityRef ? { expectedCheckIdentityRef } : {}),
    ...(observedCheckIdentityRef ? { observedCheckIdentityRef } : {}),
    ...(stateVersionAtEvidenceRef ? { stateVersionAtEvidenceRef } : {}),
    ...(stateVersionAtFinalizeRef ? { stateVersionAtFinalizeRef } : {}),
    ...(toolIdentityRef ? { toolIdentityRef } : {}),
    ...(expectedCheck ? { requiredCheckKey: expectedCheck.key } : {}),
    requirements,
    risks,
    flags: {
      fuzzyMatch: isFuzzy,
      statusOnly: isStatusOnly,
      workflowRun: isWorkflowRun,
      promotedEvidence: isPromotedEvidence,
    },
  }
}

interface NormalizedRequiredCheck {
  key: string
  policyId: string
  checkId: string
  kind: string
  required: boolean
  commandRef: string
  filesRef: string
  identityRef: string
  checkRef: string
}

function normalizedRequiredChecks(policy: RuntimeLongTaskAuthorityEvidenceSourcePolicyFact | null | undefined): NormalizedRequiredCheck[] {
  if (!isRecord(policy) || !Array.isArray(policy.checks)) {
    return []
  }
  return policy.checks
    .map((check, index) => normalizeCheck(check, policy, index))
    .filter((check): check is NormalizedRequiredCheck => Boolean(check))
}

function policyHasRequiredCheckMissingIdentity(policy: RuntimeLongTaskAuthorityEvidenceSourcePolicyFact | null | undefined): boolean {
  if (!isRecord(policy) || !Array.isArray(policy.checks)) {
    return false
  }
  return policy.checks.some((check) => (
    isRecord(check)
    && check.required !== false
    && Boolean(safeOptionalString(check.checkId))
    && Boolean(safeOptionalString(check.kind))
    && (
      !safeOptionalString(check.normalizedCommandRef)
      || !safeOptionalString(check.normalizedFilesRef)
    )
  ))
}

function normalizeCheck(
  check: RuntimeLongTaskAuthorityEvidenceSourceCheckFact,
  policy: RuntimeLongTaskAuthorityEvidenceSourcePolicyFact,
  index: number,
): NormalizedRequiredCheck | undefined {
  if (!isRecord(check) || check.required === false) {
    return undefined
  }
  const policyId = safeOptionalString(check.policyId) ?? safeOptionalString(policy.policyId)
  const checkId = safeOptionalString(check.checkId)
  const kind = safeOptionalString(check.kind)
  if (!policyId || !checkId || !kind) {
    return undefined
  }
  const commandRef = safeOptionalString(check.normalizedCommandRef) ?? 'no-command'
  const filesRef = safeOptionalString(check.normalizedFilesRef) ?? 'no-files'
  if (!safeOptionalString(check.normalizedCommandRef) || !safeOptionalString(check.normalizedFilesRef)) {
    return undefined
  }
  const seed = checkIdentitySeed({
    policyId,
    checkId,
    kind,
    required: true,
    commandRef,
    filesRef,
  })
  return {
    key: `${policyId}:${checkId}:${index}`,
    policyId,
    checkId,
    kind,
    required: true,
    commandRef,
    filesRef,
    identityRef: hashedRef('quality_check_identity', seed),
    checkRef: hashedRef('quality_check', `${policyId}:${checkId}`),
  }
}

function findExpectedCheck(
  fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact,
  checks: NormalizedRequiredCheck[],
): NormalizedRequiredCheck | undefined {
  const policyId = safeOptionalString(fact.policyId)
  const checkId = safeOptionalString(fact.checkId)
  if (!policyId || !checkId) {
    return undefined
  }
  return checks.find((check) => check.policyId === policyId && check.checkId === checkId)
}

function observedIdentityRef(
  fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact,
  bindingMethod: RuntimeLongTaskAuthorityEvidenceSourceBindingMethod,
): string | undefined {
  if (bindingMethod !== 'exact_check_identity') {
    return undefined
  }
  const policyId = safeOptionalString(fact.policyId)
  const checkId = safeOptionalString(fact.checkId)
  const kind = safeOptionalString(fact.kind)
  if (!policyId || !checkId || !kind) {
    return undefined
  }
  const commandRef = safeOptionalString(fact.normalizedCommandRef) ?? 'no-command'
  const filesRef = safeOptionalString(fact.normalizedFilesRef) ?? 'no-files'
  if (!safeOptionalString(fact.normalizedCommandRef) || !safeOptionalString(fact.normalizedFilesRef)) {
    return undefined
  }
  return hashedRef('quality_check_identity', checkIdentitySeed({
    policyId,
    checkId,
    kind,
    required: fact.required !== false,
    commandRef,
    filesRef,
  }))
}

function buildRequirements(input: {
  sourceKind: RuntimeLongTaskAuthorityEvidenceSourceKind
  bindingMethod: RuntimeLongTaskAuthorityEvidenceSourceBindingMethod
  evidenceKind: RuntimeLongTaskAuthorityEvidenceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome
  expectedCheck?: NormalizedRequiredCheck
  observedCheckIdentityRef?: string
  checkIdentityMatches: boolean
  checkIdentityMismatch: boolean
  policyMismatch: boolean
  statusContradiction: boolean
  stateVersionAtEvidenceRef?: string
  stateVersionAtFinalizeRef?: string
  stateMismatch: boolean
  toolIdentityRef?: string
  isStatusOnly: boolean
  isFuzzy: boolean
  isWorkflowRun: boolean
  isPromotedEvidence: boolean
}) {
  return mergeSafeRequirementLists(
    input.sourceKind !== 'runtime_tool_result' ? ['authority_evidence_source.live_source_required'] : undefined,
    input.provenance !== 'live_execution' ? ['authority_evidence_source.live_execution_required'] : undefined,
    input.evidenceKind !== 'verification_run' ? ['authority_evidence_source.verification_run_required'] : undefined,
    input.outcome === 'inconclusive' ? ['authority_evidence_source.verification_outcome_required'] : undefined,
    !input.expectedCheck ? ['authority_evidence_source.policy_expected_check_required'] : undefined,
    input.bindingMethod !== 'exact_check_identity' || input.isFuzzy || input.isStatusOnly
      ? ['authority_evidence_source.independent_observed_identity_required']
      : undefined,
    !input.observedCheckIdentityRef ? ['authority_evidence_source.exact_check_identity_required'] : undefined,
    !input.observedCheckIdentityRef ? ['authority_evidence_source.command_files_identity_required'] : undefined,
    input.policyMismatch ? ['authority_evidence_source.policy_identity_mismatch'] : undefined,
    input.checkIdentityMismatch ? ['authority_evidence_source.check_identity_mismatch'] : undefined,
    !input.checkIdentityMatches || input.statusContradiction ? ['authority_evidence_source.exact_check_identity_required'] : undefined,
    input.statusContradiction ? ['authority_evidence_source.quality_gate_status_mismatch'] : undefined,
    !input.stateVersionAtEvidenceRef || !input.stateVersionAtFinalizeRef
      ? ['authority_evidence_source.current_state_version_required']
      : undefined,
    input.stateMismatch ? ['authority_evidence_source.state_version_mismatch'] : undefined,
    !input.toolIdentityRef ? ['authority_evidence_source.tool_identity_required'] : undefined,
    input.isStatusOnly ? ['authority_evidence_source.quality_gate_status_not_authority'] : undefined,
    input.isWorkflowRun || input.isPromotedEvidence ? ['authority_evidence_source.live_source_required'] : undefined,
  )
}

function buildRisks(input: {
  sourceKind: RuntimeLongTaskAuthorityEvidenceSourceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  isStatusOnly: boolean
  isFuzzy: boolean
  isWorkflowRun: boolean
  isPromotedEvidence: boolean
  stateMismatch: boolean
}) {
  return mergeSafeRiskLists(
    input.isFuzzy ? ['authority_evidence_source.risk_fuzzy_binding_not_authority'] : undefined,
    input.isStatusOnly ? ['authority_evidence_source.risk_status_only_not_authority'] : undefined,
    input.isWorkflowRun ? ['authority_evidence_source.risk_workflow_run_not_authority'] : undefined,
    input.isPromotedEvidence ? ['authority_evidence_source.risk_promotion_not_authority'] : undefined,
    input.sourceKind === 'hydrated' || input.provenance === 'hydrated'
      ? ['authority_evidence_source.risk_hydrated_not_authority']
      : undefined,
    input.sourceKind === 'model_asserted' || input.provenance === 'model_asserted'
      ? ['authority_evidence_source.risk_model_asserted_not_authority']
      : undefined,
    input.stateMismatch ? ['authority_evidence_source.risk_stale_after_mutation'] : undefined,
  )
}

function selectFactState(input: {
  policyMismatch: boolean
  checkIdentityMismatch: boolean
  statusContradiction: boolean
  checkIdentityMatches: boolean
  stateMismatch: boolean
  requirements: string[]
  ready: boolean
}): Exclude<RuntimeLongTaskAuthorityEvidenceSourceState, 'no_context'> {
  if (input.policyMismatch || input.checkIdentityMismatch || input.statusContradiction) {
    return 'mismatch'
  }
  if (input.stateMismatch) {
    return 'stale'
  }
  if (input.ready && input.requirements.length === 0) {
    return 'ready'
  }
  return 'supporting_only'
}

function selectSourceState(input: {
  hasPolicy: boolean
  requiredChecks: number
  observedFacts: number
  evaluations: EvaluatedFact[]
  missingRequiredCheckKeys: string[]
  workflowRunEvidenceCount: number
  promotedEvidenceCount: number
}): RuntimeLongTaskAuthorityEvidenceSourceState {
  if (
    !input.hasPolicy
    && input.requiredChecks === 0
    && input.observedFacts === 0
    && input.workflowRunEvidenceCount === 0
    && input.promotedEvidenceCount === 0
  ) {
    return 'no_context'
  }
  if (input.evaluations.some((evaluation) => evaluation.state === 'mismatch')) {
    return 'mismatch'
  }
  if (input.evaluations.some((evaluation) => evaluation.state === 'stale')) {
    return 'stale'
  }
  if (
    input.requiredChecks > 0
    && input.missingRequiredCheckKeys.length === 0
    && input.evaluations.some((evaluation) => evaluation.state === 'ready')
  ) {
    return 'ready'
  }
  return 'supporting_only'
}

function selectPersistedSourceState(input: {
  rawState?: RuntimeLongTaskAuthorityEvidenceSourceState
  counts: RuntimeLongTaskAuthorityEvidenceSourceCounts
  requirements: string[]
  risks: string[]
  persistedClaimedReady: boolean
}): RuntimeLongTaskAuthorityEvidenceSourceState {
  if (input.requirements.includes('authority_evidence_source.policy_identity_mismatch')) {
    return 'mismatch'
  }
  if (input.counts.mismatch > 0 || input.rawState === 'mismatch') {
    return 'mismatch'
  }
  if (input.counts.stale > 0 || input.rawState === 'stale') {
    return 'stale'
  }
  if (input.counts.observedFacts > 0 || input.requirements.length > 0 || input.risks.length > 0 || input.persistedClaimedReady) {
    return 'supporting_only'
  }
  return 'no_context'
}

function countSource(input: {
  requiredChecks: number
  observedFacts: number
  evaluations: EvaluatedFact[]
  workflowRunEvidenceCount: number
  promotedEvidenceCount: number
  authorityInputs: number
}): RuntimeLongTaskAuthorityEvidenceSourceCounts {
  return {
    requiredChecks: input.requiredChecks,
    observedFacts: input.observedFacts + input.workflowRunEvidenceCount + input.promotedEvidenceCount,
    ready: input.evaluations.filter((evaluation) => evaluation.state === 'ready').length,
    supporting: input.evaluations.filter((evaluation) => evaluation.state === 'supporting_only').length,
    stale: input.evaluations.filter((evaluation) => evaluation.state === 'stale').length,
    mismatch: input.evaluations.filter((evaluation) => evaluation.state === 'mismatch').length,
    fuzzyMatches: input.evaluations.filter((evaluation) => evaluation.flags.fuzzyMatch).length,
    statusOnly: input.evaluations.filter((evaluation) => evaluation.flags.statusOnly).length,
    workflowRun: input.evaluations.filter((evaluation) => evaluation.flags.workflowRun).length + input.workflowRunEvidenceCount,
    promotedEvidence: input.evaluations.filter((evaluation) => evaluation.flags.promotedEvidence).length + input.promotedEvidenceCount,
    authorityInputs: input.authorityInputs,
  }
}

function sanitizeCounts(value: unknown): RuntimeLongTaskAuthorityEvidenceSourceCounts {
  const counts = isRecord(value) ? value : {}
  return {
    requiredChecks: nonNegativeInteger(counts.requiredChecks),
    observedFacts: nonNegativeInteger(counts.observedFacts),
    ready: nonNegativeInteger(counts.ready),
    supporting: nonNegativeInteger(counts.supporting),
    stale: nonNegativeInteger(counts.stale),
    mismatch: nonNegativeInteger(counts.mismatch),
    fuzzyMatches: nonNegativeInteger(counts.fuzzyMatches),
    statusOnly: nonNegativeInteger(counts.statusOnly),
    workflowRun: nonNegativeInteger(counts.workflowRun),
    promotedEvidence: nonNegativeInteger(counts.promotedEvidence),
    authorityInputs: nonNegativeInteger(counts.authorityInputs),
  }
}

function formatTrustedRuntimeLongTaskAuthorityEvidenceSourceLines(
  source: RuntimeLongTaskAuthorityEvidenceSource,
): string[] {
  return sanitizeTrustedRuntimeLongTaskAuthorityEvidenceSourceLines(formatSourceLines(source))
}

function formatPublicRuntimeLongTaskAuthorityEvidenceSourceLines(
  source: RuntimeLongTaskAuthorityEvidenceSource,
): string[] {
  return formatSourceLines({
    ...source,
    sourceState: source.sourceState === 'ready' ? 'supporting_only' : source.sourceState,
    counts: {
      ...source.counts,
      ready: 0,
      authorityInputs: 0,
    },
    authorityInput: undefined,
    requirements: mergeSafeRequirementLists(source.requirements, source.sourceState === 'ready' ? ['authority_evidence_source.live_source_required'] : undefined),
  })
}

function formatSourceLines(source: RuntimeLongTaskAuthorityEvidenceSource): string[] {
  const lines = [
    [
      `authorityEvidenceSource state=${source.sourceState}`,
      `checks=${source.counts.requiredChecks}`,
      `facts=${source.counts.observedFacts}`,
      `ready=${source.counts.ready}`,
      `supporting=${source.counts.supporting}`,
      `stale=${source.counts.stale}`,
      `mismatch=${source.counts.mismatch}`,
      `fuzzy=${source.counts.fuzzyMatches}`,
      `statusOnly=${source.counts.statusOnly}`,
      `workflow=${source.counts.workflowRun}`,
      `promoted=${source.counts.promotedEvidence}`,
      `authorityInputs=${source.counts.authorityInputs}`,
    ].join(' '),
  ]
  if (source.expectedCheckIdentityRefs.length) {
    lines.push(`authorityEvidenceSourceExpectedRefs=${source.expectedCheckIdentityRefs.join(', ')}`)
  }
  if (source.observedCheckIdentityRefs.length) {
    lines.push(`authorityEvidenceSourceObservedRefs=${source.observedCheckIdentityRefs.join(', ')}`)
  }
  if (source.stateVersionAtEvidenceRefs.length && source.stateVersionAtFinalizeRefs.length) {
    lines.push([
      `authorityEvidenceSourceStateVersions evidence=${source.stateVersionAtEvidenceRefs.join(', ')}`,
      `finalize=${source.stateVersionAtFinalizeRefs.join(', ')}`,
    ].join(' '))
  }
  if (source.toolIdentityRefs.length) {
    lines.push(`authorityEvidenceSourceToolRefs=${source.toolIdentityRefs.join(', ')}`)
  }
  if (source.requirements.length) {
    lines.push(`authorityEvidenceSourceRequirements=${source.requirements.join(', ')}`)
  }
  if (source.risks.length) {
    lines.push(`authorityEvidenceSourceRisks=${source.risks.join(', ')}`)
  }
  return lines
}

function sanitizeTrustedRuntimeLongTaskAuthorityEvidenceSourceLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isTrustedSourceLine(item)))]
}

function isTrustedSourceLine(line: string) {
  if (TRUSTED_SOURCE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  return isSafeSourceCodeLine(line)
}

function isSafePublicSourceLine(line: string) {
  if (PUBLIC_SOURCE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  return isSafeSourceCodeLine(line)
}

function isSafeSourceCodeLine(line: string) {
  if (line.startsWith('authorityEvidenceSourceRequirements=')) {
    const codes = line.slice('authorityEvidenceSourceRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('authorityEvidenceSourceRisks=')) {
    const codes = line.slice('authorityEvidenceSourceRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
}

function checkIdentitySeed(input: {
  policyId: string
  checkId: string
  kind: string
  required: boolean
  commandRef: string
  filesRef: string
}) {
  return [
    input.policyId,
    input.checkId,
    input.kind,
    input.required ? 'required' : 'optional',
    input.commandRef,
    input.filesRef,
  ].join('|')
}

function stateVersionRef(value: unknown): string | undefined {
  const normalized = safeOptionalString(value)
  return normalized ? hashedRef('state_version', normalized) : undefined
}

function toolIdentityRefFromFact(fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact): string | undefined {
  const seed = toolIdentitySeed(fact)
  return seed ? hashedRef('tool_identity', seed) : undefined
}

function toolIdentitySeed(fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact): string | undefined {
  const explicit = fact.toolIdentity
  if (typeof explicit === 'string') {
    return safeOptionalString(explicit)
  }
  const name = safeOptionalString(explicit?.name) ?? safeOptionalString(fact.toolName)
  const version = safeOptionalString(explicit?.version) ?? safeOptionalString(fact.toolVersion)
  const executor = safeOptionalString(explicit?.executorIdentity) ?? safeOptionalString(fact.executorIdentity)
  const mcpServer = safeOptionalString(explicit?.mcpServerIdentity) ?? safeOptionalString(fact.mcpServerIdentity)
  const parts = [name, version, executor, mcpServer].filter((item): item is string => Boolean(item))
  return parts.length ? parts.join(':') : undefined
}

function authorityEvidenceSeed(
  fact: RuntimeLongTaskAuthorityEvidenceSourceObservedFact,
  index: number,
): string {
  return safeOptionalString(fact.eventId)
    ?? safeOptionalString(fact.toolCallRef)
    ?? [
      safeOptionalString(fact.policyId) ?? 'no-policy',
      safeOptionalString(fact.checkId) ?? 'no-check',
      safeOptionalString(fact.stateVersionAtEvidence) ?? 'no-state',
      index,
    ].join(':')
}

function provenanceFromSourceKind(
  sourceKind: RuntimeLongTaskAuthorityEvidenceSourceKind,
): RuntimeLongTaskAuthorityEvidenceProvenance {
  if (sourceKind === 'runtime_tool_result' || sourceKind === 'quality_gate_status' || sourceKind === 'workflow_run') {
    return 'live_execution'
  }
  if (sourceKind === 'hydrated') {
    return 'hydrated'
  }
  return 'model_asserted'
}

function outcomeContradictsStatus(
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome,
  status: RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus,
) {
  if (outcome === 'pass' && (status === 'failed' || status === 'blocked')) {
    return true
  }
  if (outcome === 'fail' && status === 'passed') {
    return true
  }
  return false
}

function hashedOptionalRef(kind: string, value: unknown): string | undefined {
  const normalized = safeOptionalString(value)
  return normalized ? hashedRef(kind, normalized) : undefined
}

function safeRefList(value: unknown, pattern: RegExp): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' && pattern.test(item) ? item : undefined)
    .filter((item): item is string => Boolean(item)))]
    .sort()
}

function uniqueSorted(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort()
}

function firstDefined(values: Array<string | undefined>): string | undefined {
  return values.find((value): value is string => Boolean(value))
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

function readEnum<T extends string>(value: unknown, values: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function safeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim()
  return normalized ? normalized : undefined
}

function nonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function hashedRef(kind: string, value: string) {
  return `${kind}:fnv1a32:${hashText(value)}`
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
