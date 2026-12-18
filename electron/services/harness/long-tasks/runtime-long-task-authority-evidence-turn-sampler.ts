// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeLongTaskAuthorityEvidenceSource,
  sanitizeRuntimeLongTaskAuthorityEvidenceSource,
  type RuntimeLongTaskAuthorityEvidenceSource,
  type RuntimeLongTaskAuthorityEvidenceSourceInput,
  type RuntimeLongTaskAuthorityEvidenceSourcePolicyFact,
} from '@shared/runtime/runtimeLongTaskAuthorityEvidenceSource'
import {
  buildRuntimeLongTaskStateVersion,
  sanitizeRuntimeLongTaskStateVersion,
  type RuntimeLongTaskStateVersion,
  type RuntimeLongTaskStateVersionEventInput,
  type RuntimeLongTaskStateVersionEventSource,
} from './runtime-long-task-state-version'
import {
  buildRuntimeLongTaskVerificationEventIdentity,
  type RuntimeLongTaskVerificationEventIdentity,
  type RuntimeLongTaskVerificationEventPolicyInput,
  type RuntimeLongTaskVerificationExecutionInput,
} from './runtime-long-task-verification-event-identity'

export const RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_TURN_SAMPLER_SCHEMA_VERSION = '2026-06-12.long-task-authority-evidence-turn-sampler.v1' as const

export type RuntimeLongTaskAuthorityEvidenceTurnSamplerState =
  | 'no_context'
  | 'ready'
  | 'supporting_only'
  | 'stale'
  | 'mismatch'
  | 'ambiguous'

export interface RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput {
  stateVersionEvent?: RuntimeLongTaskStateVersionEventInput | null
  verificationExecution?: RuntimeLongTaskVerificationExecutionInput | null
}

export interface RuntimeLongTaskAuthorityEvidenceTurnSamplerInput {
  turnCheckpointId?: string
  policy?: RuntimeLongTaskVerificationEventPolicyInput | null
  events?: RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput[]
}

export interface RuntimeLongTaskAuthorityEvidenceTurnSamplerCounts {
  events: number
  stateVersionEvents: number
  mutations: number
  requiredChecks: number
  observedFacts: number
  retainedVerificationEvents: number
  readyVerificationEvents: number
  supportingVerificationEvents: number
  ambiguousVerificationEvents: number
  authorityInputs: number
}

export interface RuntimeLongTaskAuthorityEvidenceTurnSamplerSample {
  schemaVersion: typeof RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_TURN_SAMPLER_SCHEMA_VERSION
  sampleState: RuntimeLongTaskAuthorityEvidenceTurnSamplerState
  counts: RuntimeLongTaskAuthorityEvidenceTurnSamplerCounts
  stateVersionAtFinalize?: RuntimeLongTaskStateVersion
  authorityEvidenceSource?: RuntimeLongTaskAuthorityEvidenceSource
  authorityEvidenceSourceInput?: RuntimeLongTaskAuthorityEvidenceSourceInput
  stateVersionAtEvidenceRefs: string[]
  stateVersionAtFinalizeRefs: string[]
  verificationEventRefs: string[]
  expectedCheckIdentityRefs: string[]
  observedCheckIdentityRefs: string[]
  toolIdentityRefs: string[]
  mutationRefs: string[]
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface RecordedVerificationEvent {
  identity: RuntimeLongTaskVerificationEventIdentity
  stateVersionAtEvidence?: RuntimeLongTaskStateVersion
  retainedObservedFacts: NonNullable<RuntimeLongTaskAuthorityEvidenceSourceInput['observedFacts']>
}

const SAFE_SAMPLE_STATES = new Set<RuntimeLongTaskAuthorityEvidenceTurnSamplerState>([
  'no_context',
  'ready',
  'supporting_only',
  'stale',
  'mismatch',
  'ambiguous',
])

const SAFE_REQUIREMENT_CODES = new Set([
  'authority_evidence_turn_sampler.full_policy_required',
  'authority_evidence_turn_sampler.live_sampler_required',
  'authority_evidence_turn_sampler.required_check_authority_required',
  'authority_evidence_turn_sampler.turn_checkpoint_required',
])

const SAFE_RISK_CODES = new Set([
  'authority_evidence_turn_sampler.risk_partial_policy_coverage',
  'authority_evidence_turn_sampler.risk_persisted_not_authority',
])

const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_STATE_VERSION_REF_PATTERN = /^state_version:fnv1a32:[a-z0-9]+$/
const SAFE_VERIFICATION_EVENT_REF_PATTERN = /^verification_event:fnv1a32:[a-z0-9]+$/
const SAFE_CHECK_IDENTITY_REF_PATTERN = /^quality_check_identity:fnv1a32:[a-z0-9]+$/
const SAFE_TOOL_IDENTITY_REF_PATTERN = /^tool_identity:fnv1a32:[a-z0-9]+$/
const SAFE_MUTATION_REF_PATTERN = /^mutation_event:fnv1a32:[a-z0-9]+$/

const TRUSTED_LINE_PATTERNS = [
  /^authorityEvidenceTurnSampler state=(?:no_context|ready|supporting_only|stale|mismatch|ambiguous) events=\d+ stateEvents=\d+ mutations=\d+ checks=\d+ facts=\d+ retained=\d+ ready=\d+ supporting=\d+ ambiguous=\d+ authorityInputs=\d+$/,
  /^authorityEvidenceTurnSamplerEvidenceRefs=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerFinalizeRefs=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerVerificationRefs=verification_event:fnv1a32:[a-z0-9]+(?:, verification_event:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerMutationRefs=mutation_event:fnv1a32:[a-z0-9]+(?:, mutation_event:fnv1a32:[a-z0-9]+)*$/,
]

const PUBLIC_LINE_PATTERNS = [
  /^authorityEvidenceTurnSampler state=(?:no_context|supporting_only|stale|mismatch|ambiguous) events=\d+ stateEvents=\d+ mutations=\d+ checks=\d+ facts=\d+ retained=\d+ ready=0 supporting=\d+ ambiguous=\d+ authorityInputs=0$/,
  /^authorityEvidenceTurnSamplerEvidenceRefs=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerFinalizeRefs=state_version:fnv1a32:[a-z0-9]+(?:, state_version:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerVerificationRefs=verification_event:fnv1a32:[a-z0-9]+(?:, verification_event:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerExpectedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerObservedRefs=quality_check_identity:fnv1a32:[a-z0-9]+(?:, quality_check_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerToolRefs=tool_identity:fnv1a32:[a-z0-9]+(?:, tool_identity:fnv1a32:[a-z0-9]+)*$/,
  /^authorityEvidenceTurnSamplerMutationRefs=mutation_event:fnv1a32:[a-z0-9]+(?:, mutation_event:fnv1a32:[a-z0-9]+)*$/,
]

export function buildRuntimeLongTaskAuthorityEvidenceTurnSample(
  input: RuntimeLongTaskAuthorityEvidenceTurnSamplerInput,
): RuntimeLongTaskAuthorityEvidenceTurnSamplerSample {
  const turnCheckpointId = safeOptionalString(input.turnCheckpointId)
  const events = Array.isArray(input.events) ? input.events : []
  const recordedStateEvents: RuntimeLongTaskStateVersionEventInput[] = []
  const verificationEvents: RecordedVerificationEvent[] = []

  for (const event of events) {
    const stateVersionAtEvidence = buildRuntimeLongTaskStateVersion({
      turnCheckpointId,
      events: recordedStateEvents,
    })
    const verificationEvent = buildVerificationEvent({
      policy: input.policy,
      execution: event.verificationExecution,
      stateVersionAtEvidence,
    })
    if (verificationEvent) {
      verificationEvents.push(verificationEvent)
    }
    const retainedExactVerification = Boolean(verificationEvent?.retainedObservedFacts.length)
    recordedStateEvents.push(buildStateVersionEvent(event, retainedExactVerification))
  }

  const stateVersionAtFinalize = buildRuntimeLongTaskStateVersion({
    turnCheckpointId,
    events: recordedStateEvents,
  })
  const authorityEvidenceSourceInput = buildAuthorityEvidenceSourceInput({
    policy: input.policy,
    observedFacts: verificationEvents.flatMap((event) => event.retainedObservedFacts),
    stateVersionAtFinalizeRef: stateVersionAtFinalize.stateVersionRef,
  })
  const authorityEvidenceSource = buildRuntimeLongTaskAuthorityEvidenceSource(authorityEvidenceSourceInput)
  const counts = countTurnSample({
    events: events.length,
    stateVersionAtFinalize,
    authorityEvidenceSource,
    verificationEvents,
  })
  const requirements = mergeSafeRequirementLists(
    !turnCheckpointId ? ['authority_evidence_turn_sampler.turn_checkpoint_required'] : undefined,
    !isRecord(input.policy) ? ['authority_evidence_turn_sampler.full_policy_required'] : undefined,
    authorityEvidenceSource.requirements.includes('authority_evidence_source.required_check_authority_required')
      ? ['authority_evidence_turn_sampler.required_check_authority_required']
      : undefined,
  )
  const risks = mergeSafeRiskLists(
    authorityEvidenceSource.requirements.includes('authority_evidence_source.required_check_authority_required')
      ? ['authority_evidence_turn_sampler.risk_partial_policy_coverage']
      : undefined,
  )
  const sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample = {
    schemaVersion: RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_TURN_SAMPLER_SCHEMA_VERSION,
    sampleState: selectSampleState({ authorityEvidenceSource, verificationEvents, inputHasContext: Boolean(events.length || isRecord(input.policy)) }),
    counts,
    stateVersionAtFinalize,
    authorityEvidenceSource,
    authorityEvidenceSourceInput,
    stateVersionAtEvidenceRefs: uniqueSorted(verificationEvents.map((event) => event.stateVersionAtEvidence?.stateVersionRef)),
    stateVersionAtFinalizeRefs: uniqueSorted([stateVersionAtFinalize.stateVersionRef]),
    verificationEventRefs: uniqueSorted(verificationEvents.flatMap((event) => event.identity.eventRefs)),
    expectedCheckIdentityRefs: uniqueSorted([
      ...authorityEvidenceSource.expectedCheckIdentityRefs,
      ...verificationEvents.flatMap((event) => event.identity.expectedCheckIdentityRefs),
    ]),
    observedCheckIdentityRefs: uniqueSorted([
      ...authorityEvidenceSource.observedCheckIdentityRefs,
      ...verificationEvents.flatMap((event) => event.identity.observedCheckIdentityRefs),
    ]),
    toolIdentityRefs: uniqueSorted([
      ...authorityEvidenceSource.toolIdentityRefs,
      ...verificationEvents.flatMap((event) => event.identity.toolIdentityRefs),
    ]),
    mutationRefs: stateVersionAtFinalize.mutationRefs,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  sample.safeSummaryLines = formatTrustedRuntimeLongTaskAuthorityEvidenceTurnSampleLines(sample)
  return sample
}

export function sanitizeRuntimeLongTaskAuthorityEvidenceTurnSample(
  value: unknown,
  sourceInput?: RuntimeLongTaskAuthorityEvidenceTurnSamplerInput,
): RuntimeLongTaskAuthorityEvidenceTurnSamplerSample | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskAuthorityEvidenceTurnSample(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_TURN_SAMPLER_SCHEMA_VERSION) {
    return undefined
  }
  const stateVersionAtFinalize = sanitizeRuntimeLongTaskStateVersion(value.stateVersionAtFinalize)
  const authorityEvidenceSource = sanitizeRuntimeLongTaskAuthorityEvidenceSource(value.authorityEvidenceSource)
  const stateVersionAtEvidenceRefs = safeRefList(value.stateVersionAtEvidenceRefs, SAFE_STATE_VERSION_REF_PATTERN)
  const stateVersionAtFinalizeRefs = safeRefList(
    value.stateVersionAtFinalizeRefs,
    SAFE_STATE_VERSION_REF_PATTERN,
  )
  const verificationEventRefs = safeRefList(value.verificationEventRefs, SAFE_VERIFICATION_EVENT_REF_PATTERN)
  const expectedCheckIdentityRefs = safeRefList(value.expectedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const observedCheckIdentityRefs = safeRefList(value.observedCheckIdentityRefs, SAFE_CHECK_IDENTITY_REF_PATTERN)
  const toolIdentityRefs = safeRefList(value.toolIdentityRefs, SAFE_TOOL_IDENTITY_REF_PATTERN)
  const mutationRefs = safeRefList(value.mutationRefs, SAFE_MUTATION_REF_PATTERN)
  const persistedClaimedReady = value.sampleState === 'ready'
    || isRecord(value.authorityEvidenceSourceInput)
    || (isRecord(value.authorityEvidenceSource) && isRecord(value.authorityEvidenceSource.authorityInput))
  const requirements = mergeSafeRequirementLists(
    value.requirements,
    persistedClaimedReady ? ['authority_evidence_turn_sampler.live_sampler_required'] : undefined,
  )
  const risks = mergeSafeRiskLists(
    value.risks,
    persistedClaimedReady ? ['authority_evidence_turn_sampler.risk_persisted_not_authority'] : undefined,
  )
  const counts = sanitizeCounts(value.counts, {
    stateVersionEvents: stateVersionAtFinalize?.counts.events ?? 0,
    mutations: mutationRefs.length,
    observedFacts: authorityEvidenceSource?.counts.observedFacts ?? 0,
    authorityInputs: 0,
  })
  if (
    !stateVersionAtFinalize
    && !authorityEvidenceSource
    && stateVersionAtEvidenceRefs.length === 0
    && stateVersionAtFinalizeRefs.length === 0
    && verificationEventRefs.length === 0
    && expectedCheckIdentityRefs.length === 0
    && observedCheckIdentityRefs.length === 0
    && toolIdentityRefs.length === 0
    && mutationRefs.length === 0
    && requirements.length === 0
    && risks.length === 0
  ) {
    return undefined
  }
  const sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample = {
    schemaVersion: RUNTIME_LONG_TASK_AUTHORITY_EVIDENCE_TURN_SAMPLER_SCHEMA_VERSION,
    sampleState: selectPersistedSampleState({
      rawState: readEnum(value.sampleState, SAFE_SAMPLE_STATES),
      authorityEvidenceSource,
      persistedClaimedReady,
      requirements,
    }),
    counts: {
      ...counts,
      readyVerificationEvents: 0,
      authorityInputs: 0,
    },
    ...(stateVersionAtFinalize ? { stateVersionAtFinalize } : {}),
    ...(authorityEvidenceSource ? { authorityEvidenceSource } : {}),
    stateVersionAtEvidenceRefs,
    stateVersionAtFinalizeRefs,
    verificationEventRefs,
    expectedCheckIdentityRefs,
    observedCheckIdentityRefs,
    toolIdentityRefs,
    mutationRefs,
    requirements,
    risks,
    safeSummaryLines: [],
  }
  sample.safeSummaryLines = sanitizeRuntimeLongTaskAuthorityEvidenceTurnSampleLines(formatPublicLines(sample))
  return sample
}

export function formatRuntimeLongTaskAuthorityEvidenceTurnSampleLines(
  sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskAuthorityEvidenceTurnSample(sample)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskAuthorityEvidenceTurnSampleLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isPublicLine(item)))]
}

function buildVerificationEvent(input: {
  policy?: RuntimeLongTaskVerificationEventPolicyInput | null
  execution?: RuntimeLongTaskVerificationExecutionInput | null
  stateVersionAtEvidence: RuntimeLongTaskStateVersion
}): RecordedVerificationEvent | undefined {
  if (!isRecord(input.execution)) {
    return undefined
  }
  const identity = buildRuntimeLongTaskVerificationEventIdentity({
    policy: input.policy,
    execution: {
      ...input.execution,
      stateVersionAtEvidence: input.stateVersionAtEvidence.stateVersionRef,
    },
  })
  const retainedObservedFacts = identity.authoritySourceInput?.observedFacts ?? []
  return {
    identity,
    stateVersionAtEvidence: input.stateVersionAtEvidence.stateVersionRef ? input.stateVersionAtEvidence : undefined,
    retainedObservedFacts,
  }
}

function buildStateVersionEvent(
  event: RuntimeLongTaskAuthorityEvidenceTurnSamplerEventInput,
  exactVerification: boolean,
): RuntimeLongTaskStateVersionEventInput {
  const stateEvent: RuntimeLongTaskStateVersionEventInput = isRecord(event.stateVersionEvent)
    ? event.stateVersionEvent as RuntimeLongTaskStateVersionEventInput
    : {}
  const execution: RuntimeLongTaskVerificationExecutionInput | undefined = isRecord(event.verificationExecution)
    ? event.verificationExecution as RuntimeLongTaskVerificationExecutionInput
    : undefined
  return {
    ...stateEvent,
    ...(safeOptionalString(stateEvent.eventId) || !safeOptionalString(execution?.eventId)
      ? {}
      : { eventId: execution?.eventId }),
    ...(safeOptionalString(stateEvent.toolCallRef) || !safeOptionalString(execution?.toolCallRef)
      ? {}
      : { toolCallRef: execution?.toolCallRef }),
    ...(stateEvent.source ? {} : { source: stateVersionSourceFromExecution(execution) }),
    executed: stateEvent.executed ?? execution?.executed ?? false,
    eventKind: exactVerification ? 'verification_run' : stateEvent.eventKind,
    exactVerification,
  }
}

function buildAuthorityEvidenceSourceInput(input: {
  policy?: RuntimeLongTaskVerificationEventPolicyInput | null
  observedFacts: NonNullable<RuntimeLongTaskAuthorityEvidenceSourceInput['observedFacts']>
  stateVersionAtFinalizeRef?: string
}): RuntimeLongTaskAuthorityEvidenceSourceInput {
  return {
    policy: fullAuthorityPolicyFact(input.policy),
    observedFacts: input.observedFacts,
    ...(input.stateVersionAtFinalizeRef ? { stateVersionAtFinalize: input.stateVersionAtFinalizeRef } : {}),
  }
}

function fullAuthorityPolicyFact(
  policy: RuntimeLongTaskVerificationEventPolicyInput | null | undefined,
): RuntimeLongTaskAuthorityEvidenceSourcePolicyFact | null {
  if (!isRecord(policy)) {
    return null
  }
  return {
    ...(safeOptionalString(policy.policyId) ? { policyId: hashIdentityPart('policy', safeOptionalString(policy.policyId)!) } : {}),
    checks: Array.isArray(policy.checks)
      ? policy.checks
        .filter(isRecord)
        .filter((check) => check.required !== false)
        .map((check) => ({
          ...(safeOptionalString(check.policyId) || safeOptionalString(policy.policyId)
            ? { policyId: hashIdentityPart('policy', safeOptionalString(check.policyId) ?? safeOptionalString(policy.policyId)!) }
            : {}),
          ...(safeOptionalString(check.checkId) ? { checkId: hashIdentityPart('quality_check', safeOptionalString(check.checkId)!) } : {}),
          ...(safeOptionalString(check.kind) ? { kind: hashIdentityPart('check_kind', safeOptionalString(check.kind)!) } : {}),
          required: true,
          ...(commandRefFromInput(check) ? { normalizedCommandRef: commandRefFromInput(check)! } : {}),
          ...(filesRefFromInput(check) ? { normalizedFilesRef: filesRefFromInput(check)! } : {}),
        }))
      : [],
  }
}

function countTurnSample(input: {
  events: number
  stateVersionAtFinalize: RuntimeLongTaskStateVersion
  authorityEvidenceSource: RuntimeLongTaskAuthorityEvidenceSource
  verificationEvents: RecordedVerificationEvent[]
}): RuntimeLongTaskAuthorityEvidenceTurnSamplerCounts {
  return {
    events: input.events,
    stateVersionEvents: input.stateVersionAtFinalize.counts.events,
    mutations: input.stateVersionAtFinalize.counts.mutations,
    requiredChecks: input.authorityEvidenceSource.counts.requiredChecks,
    observedFacts: input.authorityEvidenceSource.counts.observedFacts,
    retainedVerificationEvents: input.verificationEvents.filter((event) => event.retainedObservedFacts.length > 0).length,
    readyVerificationEvents: input.verificationEvents.filter((event) => event.identity.identityState === 'ready').length,
    supportingVerificationEvents: input.verificationEvents.filter((event) => event.identity.identityState === 'supporting_only').length,
    ambiguousVerificationEvents: input.verificationEvents.filter((event) => event.identity.identityState === 'ambiguous').length,
    authorityInputs: input.authorityEvidenceSource.counts.authorityInputs,
  }
}

function selectSampleState(input: {
  authorityEvidenceSource: RuntimeLongTaskAuthorityEvidenceSource
  verificationEvents: RecordedVerificationEvent[]
  inputHasContext: boolean
}): RuntimeLongTaskAuthorityEvidenceTurnSamplerState {
  if (!input.inputHasContext && input.authorityEvidenceSource.sourceState === 'no_context') {
    return 'no_context'
  }
  if (input.authorityEvidenceSource.sourceState === 'mismatch') {
    return 'mismatch'
  }
  if (input.authorityEvidenceSource.sourceState === 'stale') {
    return 'stale'
  }
  if (input.verificationEvents.some((event) => event.identity.identityState === 'ambiguous')) {
    return 'ambiguous'
  }
  if (input.authorityEvidenceSource.sourceState === 'ready') {
    return 'ready'
  }
  return 'supporting_only'
}

function selectPersistedSampleState(input: {
  rawState?: RuntimeLongTaskAuthorityEvidenceTurnSamplerState
  authorityEvidenceSource?: RuntimeLongTaskAuthorityEvidenceSource
  persistedClaimedReady: boolean
  requirements: string[]
}): RuntimeLongTaskAuthorityEvidenceTurnSamplerState {
  if (input.authorityEvidenceSource?.sourceState === 'mismatch' || input.rawState === 'mismatch') {
    return 'mismatch'
  }
  if (input.authorityEvidenceSource?.sourceState === 'stale' || input.rawState === 'stale') {
    return 'stale'
  }
  if (input.rawState === 'ambiguous') {
    return 'ambiguous'
  }
  if (input.persistedClaimedReady || input.requirements.length > 0 || input.authorityEvidenceSource) {
    return 'supporting_only'
  }
  return 'no_context'
}

function formatTrustedRuntimeLongTaskAuthorityEvidenceTurnSampleLines(
  sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample,
): string[] {
  return sanitizeTrustedRuntimeLongTaskAuthorityEvidenceTurnSampleLines(formatLines(sample))
}

function formatPublicLines(
  sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample,
): string[] {
  return formatLines({
    ...sample,
    sampleState: sample.sampleState === 'ready' ? 'supporting_only' : sample.sampleState,
    counts: {
      ...sample.counts,
      readyVerificationEvents: 0,
      authorityInputs: 0,
    },
    authorityEvidenceSourceInput: undefined,
    requirements: mergeSafeRequirementLists(
      sample.requirements,
      sample.sampleState === 'ready' ? ['authority_evidence_turn_sampler.live_sampler_required'] : undefined,
    ),
  })
}

function formatLines(sample: RuntimeLongTaskAuthorityEvidenceTurnSamplerSample): string[] {
  const lines = [
    [
      `authorityEvidenceTurnSampler state=${sample.sampleState}`,
      `events=${sample.counts.events}`,
      `stateEvents=${sample.counts.stateVersionEvents}`,
      `mutations=${sample.counts.mutations}`,
      `checks=${sample.counts.requiredChecks}`,
      `facts=${sample.counts.observedFacts}`,
      `retained=${sample.counts.retainedVerificationEvents}`,
      `ready=${sample.counts.readyVerificationEvents}`,
      `supporting=${sample.counts.supportingVerificationEvents}`,
      `ambiguous=${sample.counts.ambiguousVerificationEvents}`,
      `authorityInputs=${sample.counts.authorityInputs}`,
    ].join(' '),
  ]
  if (sample.stateVersionAtEvidenceRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerEvidenceRefs=${sample.stateVersionAtEvidenceRefs.join(', ')}`)
  }
  if (sample.stateVersionAtFinalizeRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerFinalizeRefs=${sample.stateVersionAtFinalizeRefs.join(', ')}`)
  }
  if (sample.verificationEventRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerVerificationRefs=${sample.verificationEventRefs.join(', ')}`)
  }
  if (sample.expectedCheckIdentityRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerExpectedRefs=${sample.expectedCheckIdentityRefs.join(', ')}`)
  }
  if (sample.observedCheckIdentityRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerObservedRefs=${sample.observedCheckIdentityRefs.join(', ')}`)
  }
  if (sample.toolIdentityRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerToolRefs=${sample.toolIdentityRefs.join(', ')}`)
  }
  if (sample.mutationRefs.length) {
    lines.push(`authorityEvidenceTurnSamplerMutationRefs=${sample.mutationRefs.join(', ')}`)
  }
  if (sample.requirements.length) {
    lines.push(`authorityEvidenceTurnSamplerRequirements=${sample.requirements.join(', ')}`)
  }
  if (sample.risks.length) {
    lines.push(`authorityEvidenceTurnSamplerRisks=${sample.risks.join(', ')}`)
  }
  return lines
}

function sanitizeTrustedRuntimeLongTaskAuthorityEvidenceTurnSampleLines(value: unknown): string[] {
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
  return isSafeCodeLine(line)
}

function isPublicLine(line: string) {
  if (PUBLIC_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  return isSafeCodeLine(line)
}

function isSafeCodeLine(line: string) {
  if (line.startsWith('authorityEvidenceTurnSamplerRequirements=')) {
    const codes = line.slice('authorityEvidenceTurnSamplerRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('authorityEvidenceTurnSamplerRisks=')) {
    const codes = line.slice('authorityEvidenceTurnSamplerRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
}

function sanitizeCounts(
  value: unknown,
  fallback: Pick<RuntimeLongTaskAuthorityEvidenceTurnSamplerCounts, 'stateVersionEvents' | 'mutations' | 'observedFacts' | 'authorityInputs'>,
): RuntimeLongTaskAuthorityEvidenceTurnSamplerCounts {
  const counts = isRecord(value) ? value : {}
  return {
    events: nonNegativeInteger(counts.events),
    stateVersionEvents: Math.max(nonNegativeInteger(counts.stateVersionEvents), fallback.stateVersionEvents),
    mutations: Math.max(nonNegativeInteger(counts.mutations), fallback.mutations),
    requiredChecks: nonNegativeInteger(counts.requiredChecks),
    observedFacts: Math.max(nonNegativeInteger(counts.observedFacts), fallback.observedFacts),
    retainedVerificationEvents: nonNegativeInteger(counts.retainedVerificationEvents),
    readyVerificationEvents: nonNegativeInteger(counts.readyVerificationEvents),
    supportingVerificationEvents: nonNegativeInteger(counts.supportingVerificationEvents),
    ambiguousVerificationEvents: nonNegativeInteger(counts.ambiguousVerificationEvents),
    authorityInputs: Math.max(nonNegativeInteger(counts.authorityInputs), fallback.authorityInputs),
  }
}

function stateVersionSourceFromExecution(
  execution: RuntimeLongTaskVerificationExecutionInput | undefined,
): RuntimeLongTaskStateVersionEventSource {
  const surfaceKind = isRecord(execution?.toolIdentity) ? execution.toolIdentity.surfaceKind : undefined
  // hbs_text_tool is accepted only for legacy hydrated evidence, not active text-tool execution.
  if (surfaceKind === 'native_tool' || surfaceKind === 'hbs_text_tool' || surfaceKind === 'runtime_capability' || surfaceKind === 'mcp_tool') {
    return surfaceKind
  }
  return 'unknown'
}

function commandRefFromInput(input: {
  command?: unknown
  normalizedCommand?: unknown
  normalizedCommandRef?: unknown
}) {
  const explicitRef = safeOptionalRef(input.normalizedCommandRef, /^command:fnv1a32:[a-z0-9]+$/)
  if (explicitRef) {
    return explicitRef
  }
  const command = canonicalCommand(input.normalizedCommand ?? input.command)
  return command ? hashedRef('command', command) : undefined
}

function filesRefFromInput(input: {
  files?: unknown
  normalizedFiles?: unknown
  normalizedFilesRef?: unknown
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

function canonicalCommand(value: unknown) {
  return typeof value === 'string' && value.trim()
    ? value.replace(/\s+/g, ' ').trim()
    : undefined
}

function canonicalFile(value: string) {
  return value.replace(/\\/g, '/').replace(/\s+/g, ' ').trim()
}

function hashIdentityPart(prefix: string, value: string) {
  return hashedRef(prefix, value)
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

function safeStringList(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter(Boolean)
}

function safeRefList(value: unknown, pattern: RegExp): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return uniqueSorted(value
    .map((item) => safeOptionalRef(item, pattern))
    .filter((item): item is string => Boolean(item)))
}

function safeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function safeOptionalRef(value: unknown, pattern: RegExp): string | undefined {
  const text = safeOptionalString(value)
  return text && SAFE_REF_PATTERN.test(text) && pattern.test(text) ? text : undefined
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
