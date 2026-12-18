// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_LONG_TASK_AUTHORITY_BINDING_SCHEMA_VERSION = '2026-06-11.long-task-authority-binding.v1' as const

export type RuntimeLongTaskAuthorityEvidenceKind =
  | 'mutation'
  | 'read_only_observation'
  | 'verification_run'

export type RuntimeLongTaskAuthorityEvidenceProvenance =
  | 'live_execution'
  | 'hydrated'
  | 'model_asserted'

export type RuntimeLongTaskAuthorityEvidenceFreshness =
  | 'current'
  | 'stale'

export type RuntimeLongTaskAuthorityEvidenceOutcome =
  | 'pass'
  | 'fail'
  | 'inconclusive'

export type RuntimeLongTaskAuthorityLevel =
  | 'authoritative'
  | 'supporting'
  | 'non_authoritative'

export type RuntimeLongTaskAuthorityBindingState =
  | 'no_context'
  | 'authoritative'
  | 'supporting'
  | 'non_authoritative'
  | 'stale'
  | 'mismatch'

export type RuntimeLongTaskAuthorityBindingTargetKind =
  | 'todo'
  | 'quality_check'
  | 'unknown'

export interface RuntimeLongTaskAuthorityBindingTargetInput {
  kind?: RuntimeLongTaskAuthorityBindingTargetKind
  id?: string
}

export interface RuntimeLongTaskAuthorityBindingToolIdentityInput {
  name?: string
  version?: string
  executorIdentity?: string
  mcpServerIdentity?: string
}

export interface RuntimeLongTaskAuthorityEvidenceInput {
  evidenceId?: string
  toolCallRef?: string
  toolIdentity?: RuntimeLongTaskAuthorityBindingToolIdentityInput | string
  toolName?: string
  toolVersion?: string
  executorIdentity?: string
  mcpServerIdentity?: string
  bindingTarget?: RuntimeLongTaskAuthorityBindingTargetInput
  todoId?: string
  checkId?: string
  evidenceKind?: RuntimeLongTaskAuthorityEvidenceKind
  checkIdentity?: string
  expectedCheckIdentity?: string
  stateVersion?: string
  freshness?: RuntimeLongTaskAuthorityEvidenceFreshness
  provenance?: RuntimeLongTaskAuthorityEvidenceProvenance
  outcome?: RuntimeLongTaskAuthorityEvidenceOutcome
}

export interface RuntimeLongTaskAuthorityBindingInput {
  evidence?: RuntimeLongTaskAuthorityEvidenceInput[]
  currentStateVersion?: string
}

export interface RuntimeLongTaskAuthorityEvidenceProjection {
  evidenceRef: string
  authorityLevel: RuntimeLongTaskAuthorityLevel
  evidenceKind: RuntimeLongTaskAuthorityEvidenceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  freshness: RuntimeLongTaskAuthorityEvidenceFreshness
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome
  targetKind: RuntimeLongTaskAuthorityBindingTargetKind
  hasBindingTarget: boolean
  hasCheckIdentity: boolean
  checkIdentityMatches: boolean
  hasStateVersion: boolean
  hasToolIdentity: boolean
  toolCallRef?: string
  targetRef?: string
  checkIdentityRef?: string
  stateVersionRef?: string
  toolIdentityRef?: string
  requirements: string[]
  risks: string[]
}

export interface RuntimeLongTaskAuthorityBindingCounts {
  total: number
  authoritative: number
  supporting: number
  nonAuthoritative: number
  live: number
  hydrated: number
  modelAsserted: number
  current: number
  stale: number
  mutation: number
  readOnlyObservation: number
  verificationRun: number
  boundTodo: number
  boundQualityCheck: number
  unbound: number
  pass: number
  fail: number
  inconclusive: number
}

export interface RuntimeLongTaskAuthorityBinding {
  schemaVersion: typeof RUNTIME_LONG_TASK_AUTHORITY_BINDING_SCHEMA_VERSION
  authorityState: RuntimeLongTaskAuthorityBindingState
  counts: RuntimeLongTaskAuthorityBindingCounts
  authoritativeEvidenceRefs: string[]
  supportingEvidenceRefs: string[]
  nonAuthoritativeEvidenceRefs: string[]
  staleEvidenceRefs: string[]
  requirements: string[]
  risks: string[]
  evidence: RuntimeLongTaskAuthorityEvidenceProjection[]
  safeSummaryLines: string[]
}

const SAFE_STATES = new Set<RuntimeLongTaskAuthorityBindingState>([
  'no_context',
  'authoritative',
  'supporting',
  'non_authoritative',
  'stale',
  'mismatch',
])

const SAFE_LEVELS = new Set<RuntimeLongTaskAuthorityLevel>([
  'authoritative',
  'supporting',
  'non_authoritative',
])

const SAFE_KINDS = new Set<RuntimeLongTaskAuthorityEvidenceKind>([
  'mutation',
  'read_only_observation',
  'verification_run',
])

const SAFE_PROVENANCE = new Set<RuntimeLongTaskAuthorityEvidenceProvenance>([
  'live_execution',
  'hydrated',
  'model_asserted',
])

const SAFE_FRESHNESS = new Set<RuntimeLongTaskAuthorityEvidenceFreshness>([
  'current',
  'stale',
])

const SAFE_OUTCOMES = new Set<RuntimeLongTaskAuthorityEvidenceOutcome>([
  'pass',
  'fail',
  'inconclusive',
])

const SAFE_TARGET_KINDS = new Set<RuntimeLongTaskAuthorityBindingTargetKind>([
  'todo',
  'quality_check',
  'unknown',
])

const SAFE_REQUIREMENT_CODES = new Set([
  'authority_binding.authoritative_source_required',
  'authority_binding.check_binding_required',
  'authority_binding.check_identity_mismatch',
  'authority_binding.check_identity_required',
  'authority_binding.current_freshness_required',
  'authority_binding.exact_check_identity_required',
  'authority_binding.live_execution_required',
  'authority_binding.mutation_cannot_verify',
  'authority_binding.rerun_after_hydration_required',
  'authority_binding.state_version_required',
  'authority_binding.tool_identity_required',
  'authority_binding.verification_outcome_required',
  'authority_binding.verification_run_required',
])

const SAFE_RISK_CODES = new Set([
  'authority_binding.risk_hydrated_evidence_not_authority',
  'authority_binding.risk_model_asserted_evidence_not_authority',
  'authority_binding.risk_mutation_not_verification',
  'authority_binding.risk_stale_evidence_not_authority',
  'authority_binding.risk_unbound_evidence_not_authority',
])

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_AUTHORITY_LINE_PATTERNS = [
  /^authorityBinding state=(?:no_context|supporting|non_authoritative|stale|mismatch) evidence=\d+ authoritative=0 supporting=\d+ nonAuthoritative=\d+ live=\d+ hydrated=\d+ modelAsserted=\d+ current=\d+ stale=\d+$/,
  /^authorityBindingKinds mutation=\d+ readOnly=\d+ verification=\d+ boundTodo=\d+ boundCheck=\d+ unbound=\d+ pass=\d+ fail=\d+ inconclusive=\d+$/,
  /^authorityBindingSupportingRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
  /^authorityBindingStaleRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]

const TRUSTED_AUTHORITY_LINE_PATTERNS = [
  /^authorityBinding state=(?:no_context|authoritative|supporting|non_authoritative|stale|mismatch) evidence=\d+ authoritative=\d+ supporting=\d+ nonAuthoritative=\d+ live=\d+ hydrated=\d+ modelAsserted=\d+ current=\d+ stale=\d+$/,
  /^authorityBindingKinds mutation=\d+ readOnly=\d+ verification=\d+ boundTodo=\d+ boundCheck=\d+ unbound=\d+ pass=\d+ fail=\d+ inconclusive=\d+$/,
  /^authorityBindingAuthoritativeRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
  /^authorityBindingSupportingRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
  /^authorityBindingStaleRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]

export function buildRuntimeLongTaskAuthorityBinding(
  input: RuntimeLongTaskAuthorityBindingInput,
): RuntimeLongTaskAuthorityBinding | undefined {
  const evidence = Array.isArray(input.evidence)
    ? input.evidence
      .map((item, index) => projectEvidence(item, {
        index,
        currentStateVersion: input.currentStateVersion,
        trustedSourceFacts: true,
      }))
      .filter((item): item is RuntimeLongTaskAuthorityEvidenceProjection => Boolean(item))
    : []
  if (!evidence.length) {
    return undefined
  }
  return createAuthorityBinding(evidence, { trustedSourceFacts: true })
}

export function sanitizeRuntimeLongTaskAuthorityBinding(
  value: unknown,
  sourceInput?: RuntimeLongTaskAuthorityBindingInput,
): RuntimeLongTaskAuthorityBinding | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskAuthorityBinding(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_AUTHORITY_BINDING_SCHEMA_VERSION) {
    return undefined
  }
  const evidence = Array.isArray(value.evidence)
    ? value.evidence
      .map((item, index) => sanitizeEvidenceProjection(item, index))
      .filter((item): item is RuntimeLongTaskAuthorityEvidenceProjection => Boolean(item))
    : []
  const persistedRequirements = mergeSafeRequirementLists(
    value.requirements,
    persistedObjectClaimsAuthority(value) ? ['authority_binding.authoritative_source_required'] : undefined,
  )
  const persistedRisks = mergeSafeRiskLists(value.risks)
  if (!evidence.length && !persistedRequirements.length && !persistedRisks.length) {
    return undefined
  }
  return createAuthorityBinding(evidence, {
    trustedSourceFacts: false,
    persistedRequirements,
    persistedRisks,
  })
}

export function formatRuntimeLongTaskAuthorityBindingLines(
  binding: RuntimeLongTaskAuthorityBinding,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskAuthorityBinding(binding)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskAuthorityBindingLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafeAuthorityLine(item)))]
}

function projectEvidence(
  input: RuntimeLongTaskAuthorityEvidenceInput,
  options: {
    index: number
    currentStateVersion?: string
    trustedSourceFacts: boolean
  },
): RuntimeLongTaskAuthorityEvidenceProjection | undefined {
  if (!isRecord(input)) {
    return undefined
  }
  const evidenceKind = readEnum(input.evidenceKind, SAFE_KINDS) ?? 'read_only_observation'
  const provenance = readEnum(input.provenance, SAFE_PROVENANCE) ?? 'model_asserted'
  const outcome = readEnum(input.outcome, SAFE_OUTCOMES) ?? 'inconclusive'
  const rawFreshness = readEnum(input.freshness, SAFE_FRESHNESS) ?? 'stale'
  const stateVersion = safeOptionalString(input.stateVersion)
  const currentStateVersion = safeOptionalString(options.currentStateVersion)
  const freshness = deriveFreshness({
    rawFreshness,
    provenance,
    stateVersion,
    currentStateVersion,
  })
  const target = resolveTarget(input)
  const checkIdentity = safeOptionalString(input.checkIdentity)
  const expectedCheckIdentity = safeOptionalString(input.expectedCheckIdentity)
  const checkIdentityMatches = Boolean(
    checkIdentity
    && expectedCheckIdentity
    && checkIdentity === expectedCheckIdentity,
  )
  const hasToolIdentity = Boolean(toolIdentitySeed(input))
  const seed = safeOptionalString(input.evidenceId)
    ?? safeOptionalString(input.toolCallRef)
    ?? [
      evidenceKind,
      provenance,
      target.id ?? 'unbound',
      checkIdentity ?? 'no-check',
      stateVersion ?? 'no-state',
      options.index,
    ].join(':')
  const requirements = buildEvidenceRequirements({
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind: target.kind,
    hasBindingTarget: Boolean(target.id),
    hasCheckIdentity: Boolean(checkIdentity),
    checkIdentityMatches,
    hasStateVersion: Boolean(stateVersion),
    hasToolIdentity,
  })
  const risks = buildEvidenceRisks({
    evidenceKind,
    provenance,
    freshness,
    hasBindingTarget: Boolean(target.id),
  })
  const authorityLevel = deriveAuthorityLevel({
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind: target.kind,
    hasBindingTarget: Boolean(target.id),
    hasCheckIdentity: Boolean(checkIdentity),
    checkIdentityMatches,
    hasStateVersion: Boolean(stateVersion),
    hasToolIdentity,
    trustedSourceFacts: options.trustedSourceFacts,
  })
  return {
    evidenceRef: hashedRef('authority_evidence', seed),
    authorityLevel,
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind: target.kind,
    hasBindingTarget: Boolean(target.id),
    hasCheckIdentity: Boolean(checkIdentity),
    checkIdentityMatches,
    hasStateVersion: Boolean(stateVersion),
    hasToolIdentity,
    ...(safeOptionalString(input.toolCallRef) ? { toolCallRef: hashedRef('tool_call', safeOptionalString(input.toolCallRef)!) } : {}),
    ...(target.id ? { targetRef: hashedRef(target.kind === 'todo' ? 'todo' : target.kind === 'quality_check' ? 'check' : 'target', target.id) } : {}),
    ...(checkIdentity ? { checkIdentityRef: hashedRef('check_identity', checkIdentity) } : {}),
    ...(stateVersion ? { stateVersionRef: hashedRef('state_version', stateVersion) } : {}),
    ...(toolIdentitySeed(input) ? { toolIdentityRef: hashedRef('tool_identity', toolIdentitySeed(input)!) } : {}),
    requirements,
    risks,
  }
}

function sanitizeEvidenceProjection(
  value: unknown,
  index: number,
): RuntimeLongTaskAuthorityEvidenceProjection | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const evidenceKind = readEnum(value.evidenceKind, SAFE_KINDS)
  const provenance = readEnum(value.provenance, SAFE_PROVENANCE)
  const freshness = readEnum(value.freshness, SAFE_FRESHNESS)
  const outcome = readEnum(value.outcome, SAFE_OUTCOMES)
  const targetKind = readEnum(value.targetKind, SAFE_TARGET_KINDS) ?? 'unknown'
  const evidenceRef = readSafeRef(value.evidenceRef) ?? hashedRef('authority_evidence', `persisted:${index}`)
  if (!evidenceKind || !provenance || !freshness || !outcome) {
    return undefined
  }
  const hasBindingTarget = readBoolean(value.hasBindingTarget) === true
  const hasCheckIdentity = readBoolean(value.hasCheckIdentity) === true
  const checkIdentityMatches = readBoolean(value.checkIdentityMatches) === true
  const hasStateVersion = readBoolean(value.hasStateVersion) === true
  const hasToolIdentity = readBoolean(value.hasToolIdentity) === true
  const requirements = buildEvidenceRequirements({
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind,
    hasBindingTarget,
    hasCheckIdentity,
    checkIdentityMatches,
    hasStateVersion,
    hasToolIdentity,
  })
  const risks = buildEvidenceRisks({
    evidenceKind,
    provenance,
    freshness,
    hasBindingTarget,
  })
  const authorityLevel = deriveAuthorityLevel({
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind,
    hasBindingTarget,
    hasCheckIdentity,
    checkIdentityMatches,
    hasStateVersion,
    hasToolIdentity,
    trustedSourceFacts: false,
  })
  return {
    evidenceRef,
    authorityLevel,
    evidenceKind,
    provenance,
    freshness,
    outcome,
    targetKind,
    hasBindingTarget,
    hasCheckIdentity,
    checkIdentityMatches,
    hasStateVersion,
    hasToolIdentity,
    ...(readSafeRef(value.toolCallRef) ? { toolCallRef: readSafeRef(value.toolCallRef)! } : {}),
    ...(readSafeRef(value.targetRef) ? { targetRef: readSafeRef(value.targetRef)! } : {}),
    ...(readSafeRef(value.checkIdentityRef) ? { checkIdentityRef: readSafeRef(value.checkIdentityRef)! } : {}),
    ...(readSafeRef(value.stateVersionRef) ? { stateVersionRef: readSafeRef(value.stateVersionRef)! } : {}),
    ...(readSafeRef(value.toolIdentityRef) ? { toolIdentityRef: readSafeRef(value.toolIdentityRef)! } : {}),
    requirements,
    risks,
  }
}

function createAuthorityBinding(
  evidence: RuntimeLongTaskAuthorityEvidenceProjection[],
  options: {
    trustedSourceFacts: boolean
    persistedRequirements?: string[]
    persistedRisks?: string[]
  },
): RuntimeLongTaskAuthorityBinding {
  const normalizedEvidence = options.trustedSourceFacts
    ? evidence
    : evidence.map((item) => ({
      ...item,
      authorityLevel: item.authorityLevel === 'authoritative' ? 'supporting' as const : item.authorityLevel,
      requirements: mergeSafeRequirementLists(
        item.requirements,
        item.authorityLevel === 'authoritative' ? ['authority_binding.authoritative_source_required'] : undefined,
      ),
    }))
  const counts = countEvidence(normalizedEvidence)
  const requirements = mergeSafeRequirementLists(
    normalizedEvidence.flatMap((item) => item.requirements),
    options.persistedRequirements,
  )
  const risks = mergeSafeRiskLists(
    normalizedEvidence.flatMap((item) => item.risks),
    options.persistedRisks,
  )
  const authorityState = selectAuthorityState({ counts, requirements })
  const binding: RuntimeLongTaskAuthorityBinding = {
    schemaVersion: RUNTIME_LONG_TASK_AUTHORITY_BINDING_SCHEMA_VERSION,
    authorityState,
    counts,
    authoritativeEvidenceRefs: normalizedEvidence
      .filter((item) => item.authorityLevel === 'authoritative')
      .map((item) => item.evidenceRef)
      .sort(),
    supportingEvidenceRefs: normalizedEvidence
      .filter((item) => item.authorityLevel === 'supporting')
      .map((item) => item.evidenceRef)
      .sort(),
    nonAuthoritativeEvidenceRefs: normalizedEvidence
      .filter((item) => item.authorityLevel === 'non_authoritative')
      .map((item) => item.evidenceRef)
      .sort(),
    staleEvidenceRefs: normalizedEvidence
      .filter((item) => item.freshness === 'stale')
      .map((item) => item.evidenceRef)
      .sort(),
    requirements,
    risks,
    evidence: normalizedEvidence,
    safeSummaryLines: [],
  }
  binding.safeSummaryLines = formatTrustedRuntimeLongTaskAuthorityBindingLines(binding)
  return binding
}

function deriveAuthorityLevel(input: {
  evidenceKind: RuntimeLongTaskAuthorityEvidenceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  freshness: RuntimeLongTaskAuthorityEvidenceFreshness
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome
  targetKind: RuntimeLongTaskAuthorityBindingTargetKind
  hasBindingTarget: boolean
  hasCheckIdentity: boolean
  checkIdentityMatches: boolean
  hasStateVersion: boolean
  hasToolIdentity: boolean
  trustedSourceFacts: boolean
}): RuntimeLongTaskAuthorityLevel {
  if (
    input.trustedSourceFacts
    && input.evidenceKind === 'verification_run'
    && input.provenance === 'live_execution'
    && input.freshness === 'current'
    && input.outcome !== 'inconclusive'
    && input.targetKind === 'quality_check'
    && input.hasBindingTarget
    && input.hasCheckIdentity
    && input.checkIdentityMatches
    && input.hasStateVersion
    && input.hasToolIdentity
  ) {
    return 'authoritative'
  }
  if (
    input.trustedSourceFacts
    && input.provenance === 'live_execution'
    && input.freshness === 'current'
    && input.hasToolIdentity
    && input.outcome !== 'inconclusive'
    && (
      input.evidenceKind === 'mutation'
      || input.evidenceKind === 'read_only_observation'
      || (input.evidenceKind === 'verification_run' && input.hasBindingTarget)
    )
  ) {
    return 'supporting'
  }
  return 'non_authoritative'
}

function buildEvidenceRequirements(input: {
  evidenceKind: RuntimeLongTaskAuthorityEvidenceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  freshness: RuntimeLongTaskAuthorityEvidenceFreshness
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome
  targetKind: RuntimeLongTaskAuthorityBindingTargetKind
  hasBindingTarget: boolean
  hasCheckIdentity: boolean
  checkIdentityMatches: boolean
  hasStateVersion: boolean
  hasToolIdentity: boolean
}) {
  return mergeSafeRequirementLists(
    input.evidenceKind !== 'verification_run' && input.targetKind === 'quality_check'
      ? ['authority_binding.mutation_cannot_verify']
      : undefined,
    input.evidenceKind !== 'verification_run' ? ['authority_binding.verification_run_required'] : undefined,
    input.provenance !== 'live_execution' ? ['authority_binding.live_execution_required'] : undefined,
    input.provenance === 'hydrated' ? ['authority_binding.rerun_after_hydration_required'] : undefined,
    input.freshness !== 'current' ? ['authority_binding.current_freshness_required'] : undefined,
    input.targetKind !== 'quality_check' || !input.hasBindingTarget
      ? ['authority_binding.check_binding_required']
      : undefined,
    !input.hasCheckIdentity ? ['authority_binding.check_identity_required'] : undefined,
    input.hasCheckIdentity && !input.checkIdentityMatches ? ['authority_binding.check_identity_mismatch'] : undefined,
    !input.checkIdentityMatches ? ['authority_binding.exact_check_identity_required'] : undefined,
    !input.hasStateVersion ? ['authority_binding.state_version_required'] : undefined,
    !input.hasToolIdentity ? ['authority_binding.tool_identity_required'] : undefined,
    input.outcome === 'inconclusive' ? ['authority_binding.verification_outcome_required'] : undefined,
  )
}

function buildEvidenceRisks(input: {
  evidenceKind: RuntimeLongTaskAuthorityEvidenceKind
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  freshness: RuntimeLongTaskAuthorityEvidenceFreshness
  hasBindingTarget: boolean
}) {
  return mergeSafeRiskLists(
    input.provenance === 'hydrated' ? ['authority_binding.risk_hydrated_evidence_not_authority'] : undefined,
    input.provenance === 'model_asserted' ? ['authority_binding.risk_model_asserted_evidence_not_authority'] : undefined,
    input.evidenceKind === 'mutation' ? ['authority_binding.risk_mutation_not_verification'] : undefined,
    input.freshness === 'stale' ? ['authority_binding.risk_stale_evidence_not_authority'] : undefined,
    !input.hasBindingTarget ? ['authority_binding.risk_unbound_evidence_not_authority'] : undefined,
  )
}

function countEvidence(evidence: RuntimeLongTaskAuthorityEvidenceProjection[]): RuntimeLongTaskAuthorityBindingCounts {
  return {
    total: evidence.length,
    authoritative: evidence.filter((item) => item.authorityLevel === 'authoritative').length,
    supporting: evidence.filter((item) => item.authorityLevel === 'supporting').length,
    nonAuthoritative: evidence.filter((item) => item.authorityLevel === 'non_authoritative').length,
    live: evidence.filter((item) => item.provenance === 'live_execution').length,
    hydrated: evidence.filter((item) => item.provenance === 'hydrated').length,
    modelAsserted: evidence.filter((item) => item.provenance === 'model_asserted').length,
    current: evidence.filter((item) => item.freshness === 'current').length,
    stale: evidence.filter((item) => item.freshness === 'stale').length,
    mutation: evidence.filter((item) => item.evidenceKind === 'mutation').length,
    readOnlyObservation: evidence.filter((item) => item.evidenceKind === 'read_only_observation').length,
    verificationRun: evidence.filter((item) => item.evidenceKind === 'verification_run').length,
    boundTodo: evidence.filter((item) => item.targetKind === 'todo' && item.hasBindingTarget).length,
    boundQualityCheck: evidence.filter((item) => item.targetKind === 'quality_check' && item.hasBindingTarget).length,
    unbound: evidence.filter((item) => !item.hasBindingTarget).length,
    pass: evidence.filter((item) => item.outcome === 'pass').length,
    fail: evidence.filter((item) => item.outcome === 'fail').length,
    inconclusive: evidence.filter((item) => item.outcome === 'inconclusive').length,
  }
}

function selectAuthorityState(input: {
  counts: RuntimeLongTaskAuthorityBindingCounts
  requirements: string[]
}): RuntimeLongTaskAuthorityBindingState {
  if (input.counts.total === 0) {
    return 'no_context'
  }
  if (input.requirements.includes('authority_binding.check_identity_mismatch')) {
    return 'mismatch'
  }
  if (input.counts.authoritative > 0) {
    return 'authoritative'
  }
  if (input.counts.stale > 0) {
    return 'stale'
  }
  if (input.counts.supporting > 0) {
    return 'supporting'
  }
  return 'non_authoritative'
}

function persistedObjectClaimsAuthority(value: Record<string, unknown>) {
  const counts = isRecord(value.counts) ? value.counts : {}
  return value.authorityState === 'authoritative'
    || nonNegativeInteger(counts.authoritative) > 0
    || (Array.isArray(value.authoritativeEvidenceRefs) && value.authoritativeEvidenceRefs.length > 0)
    || (
      Array.isArray(value.evidence)
      && value.evidence.some((item) => isRecord(item) && item.authorityLevel === 'authoritative')
    )
}

function deriveFreshness(input: {
  rawFreshness: RuntimeLongTaskAuthorityEvidenceFreshness
  provenance: RuntimeLongTaskAuthorityEvidenceProvenance
  stateVersion?: string
  currentStateVersion?: string
}): RuntimeLongTaskAuthorityEvidenceFreshness {
  if (input.provenance !== 'live_execution') {
    return 'stale'
  }
  if (input.currentStateVersion && input.stateVersion && input.currentStateVersion !== input.stateVersion) {
    return 'stale'
  }
  return input.rawFreshness
}

function resolveTarget(input: RuntimeLongTaskAuthorityEvidenceInput): {
  kind: RuntimeLongTaskAuthorityBindingTargetKind
  id?: string
} {
  const explicitKind = readEnum(input.bindingTarget?.kind, SAFE_TARGET_KINDS)
  const explicitId = safeOptionalString(input.bindingTarget?.id)
  const checkId = safeOptionalString(input.checkId)
  const todoId = safeOptionalString(input.todoId)
  if (explicitKind && explicitKind !== 'unknown') {
    const id = explicitId ?? (explicitKind === 'quality_check' ? checkId : todoId)
    return {
      kind: explicitKind,
      ...(id ? { id } : {}),
    }
  }
  if (checkId) {
    return { kind: 'quality_check', id: checkId }
  }
  if (todoId) {
    return { kind: 'todo', id: todoId }
  }
  return { kind: 'unknown' }
}

function toolIdentitySeed(input: RuntimeLongTaskAuthorityEvidenceInput): string | undefined {
  const explicit = input.toolIdentity
  if (typeof explicit === 'string') {
    return safeOptionalString(explicit)
  }
  const name = safeOptionalString(explicit?.name) ?? safeOptionalString(input.toolName)
  const version = safeOptionalString(explicit?.version) ?? safeOptionalString(input.toolVersion)
  const executor = safeOptionalString(explicit?.executorIdentity) ?? safeOptionalString(input.executorIdentity)
  const mcpServer = safeOptionalString(explicit?.mcpServerIdentity) ?? safeOptionalString(input.mcpServerIdentity)
  const parts = [name, version, executor, mcpServer].filter((item): item is string => Boolean(item))
  return parts.length ? parts.join(':') : undefined
}

function formatTrustedRuntimeLongTaskAuthorityBindingLines(
  binding: RuntimeLongTaskAuthorityBinding,
): string[] {
  const lines = [
    [
      `authorityBinding state=${binding.authorityState}`,
      `evidence=${binding.counts.total}`,
      `authoritative=${binding.counts.authoritative}`,
      `supporting=${binding.counts.supporting}`,
      `nonAuthoritative=${binding.counts.nonAuthoritative}`,
      `live=${binding.counts.live}`,
      `hydrated=${binding.counts.hydrated}`,
      `modelAsserted=${binding.counts.modelAsserted}`,
      `current=${binding.counts.current}`,
      `stale=${binding.counts.stale}`,
    ].join(' '),
    [
      `authorityBindingKinds mutation=${binding.counts.mutation}`,
      `readOnly=${binding.counts.readOnlyObservation}`,
      `verification=${binding.counts.verificationRun}`,
      `boundTodo=${binding.counts.boundTodo}`,
      `boundCheck=${binding.counts.boundQualityCheck}`,
      `unbound=${binding.counts.unbound}`,
      `pass=${binding.counts.pass}`,
      `fail=${binding.counts.fail}`,
      `inconclusive=${binding.counts.inconclusive}`,
    ].join(' '),
  ]
  if (binding.authoritativeEvidenceRefs.length) {
    lines.push(`authorityBindingAuthoritativeRefs=${binding.authoritativeEvidenceRefs.join(', ')}`)
  }
  if (binding.supportingEvidenceRefs.length) {
    lines.push(`authorityBindingSupportingRefs=${binding.supportingEvidenceRefs.join(', ')}`)
  }
  if (binding.staleEvidenceRefs.length) {
    lines.push(`authorityBindingStaleRefs=${binding.staleEvidenceRefs.join(', ')}`)
  }
  if (binding.requirements.length) {
    lines.push(`authorityBindingRequirements=${binding.requirements.join(', ')}`)
  }
  if (binding.risks.length) {
    lines.push(`authorityBindingRisks=${binding.risks.join(', ')}`)
  }
  return sanitizeTrustedRuntimeLongTaskAuthorityBindingLines(lines)
}

function isSafeAuthorityLine(line: string) {
  if (SAFE_AUTHORITY_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('authorityBindingRequirements=')) {
    const codes = line.slice('authorityBindingRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('authorityBindingRisks=')) {
    const codes = line.slice('authorityBindingRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
}

function sanitizeTrustedRuntimeLongTaskAuthorityBindingLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isTrustedAuthorityLine(item)))]
}

function isTrustedAuthorityLine(line: string) {
  if (TRUSTED_AUTHORITY_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('authorityBindingRequirements=')) {
    const codes = line.slice('authorityBindingRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('authorityBindingRisks=')) {
    const codes = line.slice('authorityBindingRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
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

function readSafeRef(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_REF_PATTERN.test(value) ? value : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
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
