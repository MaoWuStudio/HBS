// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLongTaskAuthorityBindingToolIdentityInput,
  RuntimeLongTaskAuthorityEvidenceOutcome,
} from '@shared/runtime/runtimeLongTaskAuthorityBinding'
import type {
  RuntimeLongTaskAuthorityEvidenceSourceInput,
  RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus,
} from '@shared/runtime/runtimeLongTaskAuthorityEvidenceSource'

export const RUNTIME_LONG_TASK_VERIFICATION_EVENT_IDENTITY_SCHEMA_VERSION = '2026-06-12.long-task-verification-event-identity.v1' as const

export type RuntimeLongTaskVerificationEventIdentityState =
  | 'no_context'
  | 'ready'
  | 'supporting_only'
  | 'ambiguous'
  | 'mismatch'

export type RuntimeLongTaskVerificationEventIdentitySourceKind =
  | 'runtime_tool_result'
  | 'quality_gate_status'
  | 'workflow_run'
  | 'runtime_evidence_promotion'
  | 'hydrated'
  | 'model_asserted'

export type RuntimeLongTaskVerificationEventToolSurface =
  | 'native_tool'
  // Legacy persisted-event compatibility only.
  | 'hbs_text_tool'
  | 'runtime_capability'
  | 'mcp_tool'
  | 'unknown'

export interface RuntimeLongTaskVerificationEventPolicyCheckInput {
  policyId?: string
  checkId?: string
  kind?: string
  required?: boolean
  command?: string
  normalizedCommand?: string
  normalizedCommandRef?: string
  files?: string[]
  normalizedFiles?: string[]
  normalizedFilesRef?: string
}

export interface RuntimeLongTaskVerificationEventPolicyInput {
  policyId?: string
  checks?: RuntimeLongTaskVerificationEventPolicyCheckInput[]
}

export interface RuntimeLongTaskVerificationEventToolIdentityInput {
  surfaceKind?: RuntimeLongTaskVerificationEventToolSurface
  toolRef?: string
  executorFamily?: string
  version?: string
  mcpServerIdentity?: string
}

export interface RuntimeLongTaskVerificationExecutionInput {
  eventId?: string
  toolCallRef?: string
  sourceKind?: RuntimeLongTaskVerificationEventIdentitySourceKind
  executed?: boolean
  exactVerification?: boolean
  outcome?: RuntimeLongTaskAuthorityEvidenceOutcome
  qualityGateStatus?: RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus
  command?: string
  normalizedCommand?: string
  normalizedCommandRef?: string
  files?: string[]
  normalizedFiles?: string[]
  normalizedFilesRef?: string
  stateVersionAtEvidence?: string
  toolIdentity?: RuntimeLongTaskVerificationEventToolIdentityInput
  idempotencyKey?: string
  payloadRef?: string
}

export interface RuntimeLongTaskVerificationEventIdentityInput {
  policy?: RuntimeLongTaskVerificationEventPolicyInput | null
  execution?: RuntimeLongTaskVerificationExecutionInput | null
}

export interface RuntimeLongTaskVerificationEventIdentityCounts {
  requiredChecks: number
  validRequiredChecks: number
  observedExecutions: number
  exactMatches: number
  duplicateMatches: number
  readyEvents: number
  supportingEvents: number
}

export interface RuntimeLongTaskVerificationEventIdentity {
  schemaVersion: typeof RUNTIME_LONG_TASK_VERIFICATION_EVENT_IDENTITY_SCHEMA_VERSION
  identityState: RuntimeLongTaskVerificationEventIdentityState
  counts: RuntimeLongTaskVerificationEventIdentityCounts
  authoritySourceInput?: RuntimeLongTaskAuthorityEvidenceSourceInput
  expectedCheckIdentityRefs: string[]
  observedCheckIdentityRefs: string[]
  matchedCheckRefs: string[]
  eventRefs: string[]
  toolIdentityRefs: string[]
  stateVersionRefs: string[]
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface NormalizedCheck {
  policyId: string
  checkId: string
  kind: string
  commandRef: string
  filesRef: string
  checkRef: string
  identityRef: string
  sourceCheck: RuntimeLongTaskVerificationEventPolicyCheckInput
}

interface NormalizedExecution {
  eventRef: string
  sourceKind: RuntimeLongTaskVerificationEventIdentitySourceKind
  executed: boolean
  exactVerification: boolean
  outcome: RuntimeLongTaskAuthorityEvidenceOutcome
  qualityGateStatus?: RuntimeLongTaskAuthorityEvidenceSourceQualityGateStatus
  commandRef?: string
  filesRef?: string
  stateVersionRef?: string
  toolCallRef?: string
  toolIdentityRef?: string
  toolIdentity?: RuntimeLongTaskAuthorityBindingToolIdentityInput
}

const SAFE_STATES = new Set<RuntimeLongTaskVerificationEventIdentityState>([
  'no_context',
  'ready',
  'supporting_only',
  'ambiguous',
  'mismatch',
])

const SAFE_PUBLIC_STATES = new Set<RuntimeLongTaskVerificationEventIdentityState>([
  'no_context',
  'supporting_only',
  'ambiguous',
  'mismatch',
])

const SAFE_SOURCE_KINDS = new Set<RuntimeLongTaskVerificationEventIdentitySourceKind>([
  'runtime_tool_result',
  'quality_gate_status',
  'workflow_run',
  'runtime_evidence_promotion',
  'hydrated',
  'model_asserted',
])

const SAFE_TOOL_SURFACES = new Set<RuntimeLongTaskVerificationEventToolSurface>([
  'native_tool',
  // Legacy persisted-event compatibility only.
  'hbs_text_tool',
  'runtime_capability',
  'mcp_tool',
  'unknown',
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
  'verification_event_identity.command_files_identity_required',
  'verification_event_identity.exact_verification_required',
  'verification_event_identity.live_execution_required',
  'verification_event_identity.live_policy_required',
  'verification_event_identity.live_source_required',
  'verification_event_identity.required_check_required',
  'verification_event_identity.state_version_required',
  'verification_event_identity.tool_identity_required',
  'verification_event_identity.unique_exact_check_required',
  'verification_event_identity.verification_outcome_required',
])

const SAFE_RISK_CODES = new Set([
  'verification_event_identity.risk_duplicate_exact_command',
  'verification_event_identity.risk_fuzzy_or_status_not_authority',
  'verification_event_identity.risk_inconclusive_event_not_authority',
  'verification_event_identity.risk_persisted_not_authority',
])

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_CHECK_IDENTITY_REF_PATTERN = /^quality_check_identity:fnv1a32:[a-z0-9]+$/
const SAFE_CHECK_REF_PATTERN = /^quality_check:fnv1a32:[a-z0-9]+$/
const SAFE_EVENT_REF_PATTERN = /^verification_event:fnv1a32:[a-z0-9]+$/
const SAFE_TOOL_IDENTITY_REF_PATTERN = /^tool_identity:fnv1a32:[a-z0-9]+$/
const SAFE_STATE_VERSION_REF_PATTERN = /^state_version:fnv1a32:[a-z0-9]+$/

const TRUSTED_LINE_PATTERNS = [
  /^verificationEventIdentity state=(?:no_context|ready|supporting_only|ambiguous|mismatch) requiredChecks=\d+ validChecks=\d+ observed=\d+ exactMatches=\d+ duplicates=\d+ readyEvents=\d+ supportingEvents=\d+$/,
  /^verificationEventIdentityExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityMatchedChecks=quality_check:fnv1a32:[a-z0-9]+(?:, quality_check:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityEventRefs=verification_event:fnv1a32:[a-z0-9]+(?:, verification_event:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityStateVersions=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
]

const PUBLIC_LINE_PATTERNS = [
  /^verificationEventIdentity state=(?:no_context|supporting_only|ambiguous|mismatch) requiredChecks=\d+ validChecks=\d+ observed=\d+ exactMatches=\d+ duplicates=\d+ readyEvents=0 supportingEvents=\d+$/,
  /^verificationEventIdentityExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityMatchedChecks=quality_check:fnv1a32:[a-z0-9]+(?:, quality_check:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityEventRefs=verification_event:fnv1a32:[a-z0-9]+(?:, verification_event:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
  /^verificationEventIdentityStateVersions=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
]

export function buildRuntimeLongTaskVerificationEventIdentity(
  input: RuntimeLongTaskVerificationEventIdentityInput,
): RuntimeLongTaskVerificationEventIdentity {
  const requiredCheckCount = countRequiredChecks(input.policy)
  const requiredChecks = normalizeRequiredChecks(input.policy)
  const execution = normalizeExecution(input.execution)
  const matches = execution?.commandRef && execution.filesRef
    ? requiredChecks.filter((check) => check.commandRef === execution.commandRef && check.filesRef === execution.filesRef)
    : []
  const usableMatch = matches.length === 1 ? matches[0] : undefined
  const observedCheckIdentityRef = execution && usableMatch
    ? checkIdentityRef({
      policyId: usableMatch.policyId,
      checkId: usableMatch.checkId,
      kind: usableMatch.kind,
      commandRef: execution.commandRef,
      filesRef: execution.filesRef,
    })
    : undefined
  const eventCanBeRetained = Boolean(
    execution
    && usableMatch
    && observedCheckIdentityRef
    && execution.sourceKind === 'runtime_tool_result'
    && execution.executed
    && execution.exactVerification
    && execution.stateVersionRef
    && execution.toolIdentityRef,
  )
  const eventIsReady = Boolean(eventCanBeRetained && execution?.outcome !== 'inconclusive')
  const authoritySourceInput = eventCanBeRetained && execution && usableMatch && observedCheckIdentityRef
    ? buildAuthoritySourceInput({ check: usableMatch, execution, observedCheckIdentityRef })
    : undefined
  const counts: RuntimeLongTaskVerificationEventIdentityCounts = {
    requiredChecks: requiredCheckCount,
    validRequiredChecks: requiredChecks.length,
    observedExecutions: execution ? 1 : 0,
    exactMatches: matches.length,
    duplicateMatches: matches.length > 1 ? matches.length : 0,
    readyEvents: eventIsReady ? 1 : 0,
    supportingEvents: eventCanBeRetained && !eventIsReady ? 1 : 0,
  }
  const requirements = buildRequirements({
    hasPolicy: isRecord(input.policy),
    requiredCheckCount,
    requiredChecks,
    execution,
    matches,
    eventCanBeRetained,
  })
  const risks = buildRisks({ execution, matches, eventCanBeRetained, eventIsReady })
  const identity: RuntimeLongTaskVerificationEventIdentity = {
    schemaVersion: RUNTIME_LONG_TASK_VERIFICATION_EVENT_IDENTITY_SCHEMA_VERSION,
    identityState: selectIdentityState({ execution, matches, eventCanBeRetained, eventIsReady, requirements }),
    counts,
    ...(authoritySourceInput ? { authoritySourceInput } : {}),
    expectedCheckIdentityRefs: uniqueSorted(requiredChecks.map((check) => check.identityRef)),
    observedCheckIdentityRefs: uniqueSorted([observedCheckIdentityRef]),
    matchedCheckRefs: uniqueSorted(matches.map((check) => check.checkRef)),
    eventRefs: uniqueSorted([execution?.eventRef]),
    toolIdentityRefs: uniqueSorted([execution?.toolIdentityRef]),
    stateVersionRefs: uniqueSorted([execution?.stateVersionRef]),
    requirements,
    risks,
    safeSummaryLines: [],
  }
  identity.safeSummaryLines = formatTrustedRuntimeLongTaskVerificationEventIdentityLines(identity)
  return identity
}

export function sanitizeRuntimeLongTaskVerificationEventIdentity(
  value: unknown,
  sourceInput?: RuntimeLongTaskVerificationEventIdentityInput,
): RuntimeLongTaskVerificationEventIdentity | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskVerificationEventIdentity(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_VERIFICATION_EVENT_IDENTITY_SCHEMA_VERSION) {
    return undefined
  }
  const counts = sanitizeCounts(value.counts)
  const expectedCheckIdentityRefs = safeRefList(value.expectedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const observedCheckIdentityRefs = safeRefList(value.observedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const matchedCheckRefs = safeRefList(value.matchedCheckRefs, SAFE_CHECK_REF_PATTERN)
  const eventRefs = safeRefList(value.eventRefs, SAFE_EVENT_REF_PATTERN)
  const toolIdentityRefs = safeRefList(value.toolIdentityRefs, SAFE_TOOL_IDENTITY_REF_PATTERN)
  const stateVersionRefs = safeRefList(value.stateVersionRefs, SAFE_STATE_VERSION_REF_PATTERN)
  const persistedClaimedReady = value.identityState === 'ready'
    || counts.readyEvents > 0
    || isRecord(value.authoritySourceInput)
  const requirements = mergeSafeRequirementLists(
    value.requirements,
    persistedClaimedReady ? ['verification_event_identity.live_source_required'] : undefined,
  )
  const risks = mergeSafeRiskLists(
    value.risks,
    persistedClaimedReady ? ['verification_event_identity.risk_persisted_not_authority'] : undefined,
  )
  const identityState = selectPersistedIdentityState({
    rawState: readEnum(value.identityState, SAFE_STATES),
    counts,
    requirements,
    persistedClaimedReady,
  })
  if (
    counts.requiredChecks === 0
    && counts.observedExecutions === 0
    && expectedCheckIdentityRefs.length === 0
    && observedCheckIdentityRefs.length === 0
    && matchedCheckRefs.length === 0
    && eventRefs.length === 0
    && toolIdentityRefs.length === 0
    && stateVersionRefs.length === 0
    && requirements.length === 0
    && risks.length === 0
  ) {
    return undefined
  }
  const identity: RuntimeLongTaskVerificationEventIdentity = {
    schemaVersion: RUNTIME_LONG_TASK_VERIFICATION_EVENT_IDENTITY_SCHEMA_VERSION,
    identityState,
    counts: {
      ...counts,
      readyEvents: 0,
    },
    expectedCheckIdentityRefs,
    observedCheckIdentityRefs,
    matchedCheckRefs,
    eventRefs,
    toolIdentityRefs,
    stateVersionRefs,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  identity.safeSummaryLines = formatPublicRuntimeLongTaskVerificationEventIdentityLines(identity)
  return identity
}

export function formatRuntimeLongTaskVerificationEventIdentityLines(
  identity: RuntimeLongTaskVerificationEventIdentity,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskVerificationEventIdentity(identity)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskVerificationEventIdentityLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isPublicLine(item)))]
}

function normalizeRequiredChecks(policy: RuntimeLongTaskVerificationEventPolicyInput | null | undefined): NormalizedCheck[] {
  if (!isRecord(policy) || !Array.isArray(policy.checks)) {
    return []
  }
  return policy.checks
    .map((check, index) => normalizeCheck(check, policy, index))
    .filter((check): check is NormalizedCheck => Boolean(check))
}

function normalizeCheck(
  check: RuntimeLongTaskVerificationEventPolicyCheckInput,
  policy: RuntimeLongTaskVerificationEventPolicyInput,
  index: number,
): NormalizedCheck | undefined {
  if (!isRecord(check) || check.required === false) {
    return undefined
  }
  const policyId = hashIdentityPart('policy', safeOptionalString(check.policyId) ?? safeOptionalString(policy.policyId))
  const checkId = hashIdentityPart('quality_check', safeOptionalString(check.checkId))
  const kind = hashIdentityPart('check_kind', safeOptionalString(check.kind))
  const commandRef = commandRefFromInput(check)
  const filesRef = filesRefFromInput(check)
  if (!policyId || !checkId || !kind || !commandRef || !filesRef) {
    return undefined
  }
  const identityRef = checkIdentityRef({ policyId, checkId, kind, commandRef, filesRef })
  if (!identityRef) {
    return undefined
  }
  return {
    policyId,
    checkId,
    kind,
    commandRef,
    filesRef,
    checkRef: hashedRef('quality_check', `${policyId}|${checkId}`),
    identityRef,
    sourceCheck: check,
  }
}

function normalizeExecution(execution: RuntimeLongTaskVerificationExecutionInput | null | undefined): NormalizedExecution | undefined {
  if (!isRecord(execution)) {
    return undefined
  }
  const sourceKind = readEnum(execution.sourceKind, SAFE_SOURCE_KINDS) ?? 'model_asserted'
  const outcome = readEnum(execution.outcome, SAFE_OUTCOMES) ?? 'inconclusive'
  const qualityGateStatus = readEnum(execution.qualityGateStatus, SAFE_QUALITY_GATE_STATUSES)
  const stateVersionRef = safeOptionalRef(execution.stateVersionAtEvidence, SAFE_STATE_VERSION_REF_PATTERN)
  const toolIdentity = normalizeToolIdentity(isRecord(execution.toolIdentity) ? execution.toolIdentity : undefined)
  const toolIdentityRef = toolIdentity ? hashedRef('tool_identity', [
    toolIdentity.name,
    toolIdentity.version,
    toolIdentity.executorIdentity,
    toolIdentity.mcpServerIdentity,
  ].filter(Boolean).join('|')) : undefined
  return {
    eventRef: hashedRef('verification_event', [
      safeOptionalString(execution.eventId),
      safeOptionalString(execution.toolCallRef),
      safeOptionalString(execution.idempotencyKey),
      safeOptionalString(execution.payloadRef),
      commandRefFromInput(execution),
      filesRefFromInput(execution),
      stateVersionRef,
      toolIdentityRef,
    ].filter(Boolean).join('|')),
    sourceKind,
    executed: execution.executed === true,
    exactVerification: execution.exactVerification === true,
    outcome,
    ...(qualityGateStatus ? { qualityGateStatus } : {}),
    ...(commandRefFromInput(execution) ? { commandRef: commandRefFromInput(execution)! } : {}),
    ...(filesRefFromInput(execution) ? { filesRef: filesRefFromInput(execution)! } : {}),
    ...(stateVersionRef ? { stateVersionRef } : {}),
    ...(safeOptionalString(execution.toolCallRef) ? { toolCallRef: hashedRef('tool_call', safeOptionalString(execution.toolCallRef)!) } : {}),
    ...(toolIdentityRef ? { toolIdentityRef } : {}),
    ...(toolIdentity ? { toolIdentity } : {}),
  }
}

function normalizeToolIdentity(
  input: RuntimeLongTaskVerificationEventToolIdentityInput | undefined,
): RuntimeLongTaskAuthorityBindingToolIdentityInput | undefined {
  if (!isRecord(input)) {
    return undefined
  }
  const surfaceKind = readEnum(input.surfaceKind, SAFE_TOOL_SURFACES)
  const toolRef = safeOptionalString(input.toolRef)
  const executorFamily = safeOptionalString(input.executorFamily)
  const version = safeOptionalString(input.version)
  const mcpServerIdentity = safeOptionalString(input.mcpServerIdentity)
  if (!surfaceKind || surfaceKind === 'unknown' || !toolRef || !executorFamily) {
    return undefined
  }
  if (surfaceKind === 'mcp_tool' && !mcpServerIdentity) {
    return undefined
  }
  return {
    name: hashedRef('tool_surface', `${surfaceKind}|${toolRef}`),
    executorIdentity: hashedRef('executor_family', executorFamily),
    ...(version ? { version: hashedRef('tool_version', version) } : {}),
    ...(mcpServerIdentity ? { mcpServerIdentity: hashedRef('mcp_server', mcpServerIdentity) } : {}),
  }
}

function buildAuthoritySourceInput(input: {
  check: NormalizedCheck
  execution: NormalizedExecution
  observedCheckIdentityRef: string
}): RuntimeLongTaskAuthorityEvidenceSourceInput {
  return {
    policy: {
      policyId: input.check.policyId,
      checks: [
        {
          policyId: input.check.policyId,
          checkId: input.check.checkId,
          kind: input.check.kind,
          required: true,
          normalizedCommandRef: input.check.commandRef,
          normalizedFilesRef: input.check.filesRef,
        },
      ],
    },
    observedFacts: [
      {
        eventId: input.execution.eventRef,
        sourceKind: 'runtime_tool_result',
        bindingMethod: 'exact_check_identity',
        evidenceKind: 'verification_run',
        provenance: 'live_execution',
        outcome: input.execution.outcome,
        ...(input.execution.qualityGateStatus ? { qualityGateStatus: input.execution.qualityGateStatus } : {}),
        policyId: input.check.policyId,
        checkId: input.check.checkId,
        kind: input.check.kind,
        required: true,
        normalizedCommandRef: input.execution.commandRef,
        normalizedFilesRef: input.execution.filesRef,
        stateVersionAtEvidence: input.execution.stateVersionRef,
        ...(input.execution.toolCallRef ? { toolCallRef: input.execution.toolCallRef } : {}),
        ...(input.execution.toolIdentity ? { toolIdentity: input.execution.toolIdentity } : {}),
      },
    ],
  }
}

function buildRequirements(input: {
  hasPolicy: boolean
  requiredCheckCount: number
  requiredChecks: NormalizedCheck[]
  execution?: NormalizedExecution
  matches: NormalizedCheck[]
  eventCanBeRetained: boolean
}) {
  const execution = input.execution
  return mergeSafeRequirementLists(
    !input.hasPolicy ? ['verification_event_identity.live_policy_required'] : undefined,
    input.requiredChecks.length === 0 ? ['verification_event_identity.required_check_required'] : undefined,
    input.requiredCheckCount > 0 && input.requiredChecks.length === 0
      ? ['verification_event_identity.command_files_identity_required']
      : undefined,
    execution && (!execution.commandRef || !execution.filesRef) ? ['verification_event_identity.command_files_identity_required'] : undefined,
    execution && execution.sourceKind !== 'runtime_tool_result' ? ['verification_event_identity.live_source_required'] : undefined,
    execution && !execution.executed ? ['verification_event_identity.live_execution_required'] : undefined,
    execution && !execution.exactVerification ? ['verification_event_identity.exact_verification_required'] : undefined,
    execution && execution.commandRef && execution.filesRef && input.matches.length !== 1
      ? ['verification_event_identity.unique_exact_check_required']
      : undefined,
    execution && !execution.stateVersionRef ? ['verification_event_identity.state_version_required'] : undefined,
    execution && !execution.toolIdentityRef ? ['verification_event_identity.tool_identity_required'] : undefined,
    execution && execution.outcome === 'inconclusive' ? ['verification_event_identity.verification_outcome_required'] : undefined,
  )
}

function buildRisks(input: {
  execution?: NormalizedExecution
  matches: NormalizedCheck[]
  eventCanBeRetained: boolean
  eventIsReady: boolean
}) {
  return mergeSafeRiskLists(
    input.matches.length > 1 ? ['verification_event_identity.risk_duplicate_exact_command'] : undefined,
    input.execution && input.execution.sourceKind !== 'runtime_tool_result'
      ? ['verification_event_identity.risk_fuzzy_or_status_not_authority']
      : undefined,
    input.eventCanBeRetained && !input.eventIsReady
      ? ['verification_event_identity.risk_inconclusive_event_not_authority']
      : undefined,
  )
}

function selectIdentityState(input: {
  execution?: NormalizedExecution
  matches: NormalizedCheck[]
  eventCanBeRetained: boolean
  eventIsReady: boolean
  requirements: string[]
}): RuntimeLongTaskVerificationEventIdentityState {
  if (!input.execution && input.requirements.includes('verification_event_identity.live_policy_required')) {
    return 'no_context'
  }
  if (input.matches.length > 1) {
    return 'ambiguous'
  }
  if (input.execution && input.requirements.includes('verification_event_identity.required_check_required')) {
    return 'supporting_only'
  }
  if (
    input.execution?.commandRef
    && input.execution.filesRef
    && input.matches.length === 0
  ) {
    return 'mismatch'
  }
  if (input.eventIsReady) {
    return 'ready'
  }
  if (input.execution || input.requirements.length > 0) {
    return 'supporting_only'
  }
  return 'no_context'
}

function selectPersistedIdentityState(input: {
  rawState?: RuntimeLongTaskVerificationEventIdentityState
  counts: RuntimeLongTaskVerificationEventIdentityCounts
  requirements: string[]
  persistedClaimedReady: boolean
}): RuntimeLongTaskVerificationEventIdentityState {
  if (input.persistedClaimedReady) {
    return 'supporting_only'
  }
  if (input.rawState && SAFE_PUBLIC_STATES.has(input.rawState)) {
    return input.rawState
  }
  if (input.counts.duplicateMatches > 0) {
    return 'ambiguous'
  }
  if (input.requirements.length > 0 || input.counts.observedExecutions > 0) {
    return 'supporting_only'
  }
  return 'no_context'
}

function formatTrustedRuntimeLongTaskVerificationEventIdentityLines(
  identity: RuntimeLongTaskVerificationEventIdentity,
): string[] {
  return sanitizeTrustedRuntimeLongTaskVerificationEventIdentityLines(formatLines(identity))
}

function formatPublicRuntimeLongTaskVerificationEventIdentityLines(
  identity: RuntimeLongTaskVerificationEventIdentity,
): string[] {
  return sanitizeRuntimeLongTaskVerificationEventIdentityLines(formatLines(identity))
}

function formatLines(identity: RuntimeLongTaskVerificationEventIdentity): string[] {
  const lines = [
    [
      `verificationEventIdentity state=${identity.identityState}`,
      `requiredChecks=${identity.counts.requiredChecks}`,
      `validChecks=${identity.counts.validRequiredChecks}`,
      `observed=${identity.counts.observedExecutions}`,
      `exactMatches=${identity.counts.exactMatches}`,
      `duplicates=${identity.counts.duplicateMatches}`,
      `readyEvents=${identity.counts.readyEvents}`,
      `supportingEvents=${identity.counts.supportingEvents}`,
    ].join(' '),
  ]
  if (identity.expectedCheckIdentityRefs.length) {
    lines.push(`verificationEventIdentityExpectedRefs=${identity.expectedCheckIdentityRefs.join(', ')}`)
  }
  if (identity.observedCheckIdentityRefs.length) {
    lines.push(`verificationEventIdentityObservedRefs=${identity.observedCheckIdentityRefs.join(', ')}`)
  }
  if (identity.matchedCheckRefs.length) {
    lines.push(`verificationEventIdentityMatchedChecks=${identity.matchedCheckRefs.join(', ')}`)
  }
  if (identity.eventRefs.length) {
    lines.push(`verificationEventIdentityEventRefs=${identity.eventRefs.join(', ')}`)
  }
  if (identity.toolIdentityRefs.length) {
    lines.push(`verificationEventIdentityToolRefs=${identity.toolIdentityRefs.join(', ')}`)
  }
  if (identity.stateVersionRefs.length) {
    lines.push(`verificationEventIdentityStateVersions=${identity.stateVersionRefs.join(', ')}`)
  }
  if (identity.requirements.length) {
    lines.push(`verificationEventIdentityRequirements=${identity.requirements.join(', ')}`)
  }
  if (identity.risks.length) {
    lines.push(`verificationEventIdentityRisks=${identity.risks.join(', ')}`)
  }
  return lines
}

function isPublicLine(line: string) {
  if (PUBLIC_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('verificationEventIdentityRequirements=')) {
    return line.slice('verificationEventIdentityRequirements='.length)
      .split(',')
      .map((item) => item.trim())
      .every((item) => SAFE_REQUIREMENT_CODES.has(item))
  }
  if (line.startsWith('verificationEventIdentityRisks=')) {
    return line.slice('verificationEventIdentityRisks='.length)
      .split(',')
      .map((item) => item.trim())
      .every((item) => SAFE_RISK_CODES.has(item))
  }
  return false
}

function sanitizeTrustedRuntimeLongTaskVerificationEventIdentityLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isTrustedLine(item)))]
}

function isTrustedLine(line: string) {
  if (TRUSTED_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  return isPublicLine(line)
}

function commandRefFromInput(input: {
  command?: string
  normalizedCommand?: string
  normalizedCommandRef?: string
}) {
  const explicitRef = safeOptionalRef(input.normalizedCommandRef, /^command:fnv1a32:[a-z0-9]+$/)
  if (explicitRef) {
    return explicitRef
  }
  const command = canonicalCommand(input.normalizedCommand ?? input.command)
  return command ? hashedRef('command', command) : undefined
}

function filesRefFromInput(input: {
  files?: string[]
  normalizedFiles?: string[]
  normalizedFilesRef?: string
}) {
  const explicitRef = safeOptionalRef(input.normalizedFilesRef, /^files:fnv1a32:[a-z0-9]+$/)
  if (explicitRef) {
    return explicitRef
  }
  const files = safeStringList(input.normalizedFiles ?? input.files)
    .map(canonicalFile)
    .filter(Boolean)
  return files.length ? hashedRef('files', uniqueSorted(files).join('|')) : undefined
}

function checkIdentityRef(input: {
  policyId: string
  checkId: string
  kind: string
  commandRef?: string
  filesRef?: string
}) {
  if (!input.commandRef || !input.filesRef) {
    return undefined
  }
  return hashedRef('quality_check_identity', [
    input.policyId,
    input.checkId,
    input.kind,
    'required:true',
    input.commandRef,
    input.filesRef,
  ].join('|'))
}

function countRequiredChecks(policy: RuntimeLongTaskVerificationEventPolicyInput | null | undefined) {
  if (!isRecord(policy) || !Array.isArray(policy.checks)) {
    return 0
  }
  return policy.checks.filter((check) => isRecord(check) && check.required !== false).length
}

function sanitizeCounts(value: unknown): RuntimeLongTaskVerificationEventIdentityCounts {
  const input = isRecord(value) ? value : {}
  return {
    requiredChecks: nonNegativeInteger(input.requiredChecks),
    validRequiredChecks: nonNegativeInteger(input.validRequiredChecks),
    observedExecutions: nonNegativeInteger(input.observedExecutions),
    exactMatches: nonNegativeInteger(input.exactMatches),
    duplicateMatches: nonNegativeInteger(input.duplicateMatches),
    readyEvents: nonNegativeInteger(input.readyEvents),
    supportingEvents: nonNegativeInteger(input.supportingEvents),
  }
}

function mergeSafeRequirementLists(...values: Array<unknown>) {
  return uniqueSorted(values.flatMap((value) => safeCodeList(value, SAFE_REQUIREMENT_CODES)))
}

function mergeSafeRiskLists(...values: Array<unknown>) {
  return uniqueSorted(values.flatMap((value) => safeCodeList(value, SAFE_RISK_CODES)))
}

function safeCodeList(value: unknown, allowedCodes: Set<string>) {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => allowedCodes.has(item))
}

function safeRefList(value: unknown, pattern: RegExp) {
  if (!Array.isArray(value)) {
    return []
  }
  return uniqueSorted(value
    .map((item) => safeOptionalRef(item, pattern))
    .filter((item): item is string => Boolean(item)))
}

function safeOptionalRef(value: unknown, pattern: RegExp): string | undefined {
  const text = safeOptionalString(value)
  return text && SAFE_REF_PATTERN.test(text) && pattern.test(text) ? text : undefined
}

function hashIdentityPart(prefix: string, value: string | undefined) {
  return value ? hashedRef(prefix, value) : undefined
}

function canonicalCommand(value: unknown) {
  return typeof value === 'string' && value.trim()
    ? value.replace(/\s+/g, ' ').trim()
    : undefined
}

function canonicalFile(value: string) {
  return value.replace(/\\/g, '/').replace(/\s+/g, ' ').trim()
}

function safeStringList(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter(Boolean)
}

function safeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readEnum<T extends string>(value: unknown, safeValues: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && safeValues.has(value as T) ? value as T : undefined
}

function nonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0
}

function uniqueSorted<T extends string>(value: Array<T | undefined>) {
  return [...new Set(value.filter((item): item is T => Boolean(item)))].sort()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hashedRef(prefix: string, value: string) {
  return `${prefix}:fnv1a32:${hashText(value)}`
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
