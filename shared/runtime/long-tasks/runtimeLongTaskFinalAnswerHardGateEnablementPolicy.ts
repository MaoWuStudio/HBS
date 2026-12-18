// SPDX-License-Identifier: MPL-2.0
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
  sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness,
  type RuntimeLongTaskFinalAnswerHardGateReadiness,
  type RuntimeLongTaskFinalAnswerHardGateReadinessInput,
  type RuntimeLongTaskFinalAnswerHardGateReadinessState,
} from './runtimeLongTaskFinalAnswerHardGateReadiness'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_ENABLEMENT_POLICY_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-hard-gate-enablement-policy.v1' as const

export type RuntimeLongTaskFinalAnswerHardGateEnablementFlag =
  | 'off'
  | 'observe_only'
  | 'require_declaration'
  | 'hard_block'

export type RuntimeLongTaskFinalAnswerHardGateEnablementMode =
  | 'off'
  | 'observe_only'
  | 'require_declaration'
  | 'hard_block_candidate'

export interface RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput {
  featureFlag?: RuntimeLongTaskFinalAnswerHardGateEnablementFlag | null
  readiness?: RuntimeLongTaskFinalAnswerHardGateReadiness | null
  readinessSource?: RuntimeLongTaskFinalAnswerHardGateReadinessInput | null
  hardGateContract?: RuntimeLongTaskFinalAnswerHardGateContract | null
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
}

export interface RuntimeLongTaskFinalAnswerHardGateEnablementPolicy {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_ENABLEMENT_POLICY_SCHEMA_VERSION
  mode: RuntimeLongTaskFinalAnswerHardGateEnablementMode
  requestedFlag: RuntimeLongTaskFinalAnswerHardGateEnablementFlag
  canInterceptNow: boolean
  canHardBlockNow: false
  canExecuteTools: false
  canRequestPermissions: false
  canRetry: false
  canMutateExistingAnswer: false
  mustFailOpen: true
  mustNotExecuteTools: true
  mustNotMutateAnswerSilently: true
  hasTrustedReadinessSource: boolean
  readinessState?: RuntimeLongTaskFinalAnswerHardGateReadinessState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  guardCanClaimCompleted: boolean
  eligibleForHardGate: boolean
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  allowedInterventions: string[]
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

interface EnablementFacts {
  hasContext: boolean
  requestedFlag: RuntimeLongTaskFinalAnswerHardGateEnablementFlag
  hasTrustedReadinessSource: boolean
  readinessState?: RuntimeLongTaskFinalAnswerHardGateReadinessState
  hardGateContractState?: RuntimeLongTaskFinalAnswerHardGateContractState
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  guardCanClaimCompleted: boolean
  eligibleForHardGate: boolean
  hasAuthoritativeVerification: boolean
  hasAuthoritativePass: boolean
  hasAuthoritativeFail: boolean
  persistedEnablementClaimed: boolean
  persistedRequirements: string[]
  persistedRisks: string[]
}

const SAFE_FLAGS = new Set<RuntimeLongTaskFinalAnswerHardGateEnablementFlag>([
  'off',
  'observe_only',
  'require_declaration',
  'hard_block',
])
const SAFE_MODES = new Set<RuntimeLongTaskFinalAnswerHardGateEnablementMode>([
  'off',
  'observe_only',
  'require_declaration',
  'hard_block_candidate',
])
const SAFE_READINESS_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateReadinessState>([
  'no_context',
  'not_applicable',
  'insufficient_context',
  'eligible',
])
const SAFE_HARD_GATE_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateContractState>([
  'no_context',
  'pass',
  'mismatch',
  'unverified',
  'blocked',
])
const SAFE_DRY_RUN_DECISIONS = new Set<RuntimeLongTaskFinalAnswerHardGateDryRunDecision>([
  'pass',
  'block',
  'unverified',
])
const SAFE_INTERVENTION_CODES = new Set([
  'hard_gate_policy.record_observation',
  'hard_gate_policy.require_final_answer_declaration',
  'hard_gate_policy.record_hard_block_candidate',
])
const SAFE_PUBLIC_INTERVENTION_CODES = new Set([
  'hard_gate_policy.record_observation',
])
const SAFE_REQUIREMENT_CODES = new Set([
  'hard_gate_policy.authoritative_verification_required',
  'hard_gate_policy.declaration_mode_only',
  'hard_gate_policy.eligible_readiness_required',
  'hard_gate_policy.fail_open_required',
  'hard_gate_policy.feature_flag_required',
  'hard_gate_policy.hard_block_not_enabled',
  'hard_gate_policy.no_current_runtime_effect',
  'hard_gate_policy.readiness_source_required',
  'hard_gate_policy.source_recompute_required',
])
const SAFE_RISK_CODES = new Set([
  'hard_gate_policy.risk_authoritative_failure_detected',
  'hard_gate_policy.risk_completed_claim_without_guard_pass',
  'hard_gate_policy.risk_hard_block_candidate_not_enforced',
  'hard_gate_policy.risk_metadata_only_observation',
  'hard_gate_policy.risk_persisted_metadata_not_enablement',
])
const SAFE_POLICY_SIMPLE_LINE_PATTERNS = [
  /^finalAnswerHardGateEnablementPolicy mode=(?:off|observe_only) requested=(?:off|observe_only|require_declaration|hard_block) canInterceptNow=false mustFailOpen=true$/,
  /^finalAnswerHardGateEnablementPolicyBounds hardBlock=false executeTools=false requestPermissions=false retry=false mutateExistingAnswer=false$/,
  /^finalAnswerHardGateEnablementPolicySources trustedReadiness=false readiness=(?:no_context|not_applicable|insufficient_context|eligible|missing) contract=(?:no_context|pass|mismatch|unverified|blocked|missing) dryRun=(?:pass|block|unverified|missing)$/,
  /^finalAnswerHardGateEnablementPolicyAuthority authoritativeVerification=false authoritativePass=false authoritativeFail=false$/,
]
const TRUSTED_POLICY_SIMPLE_LINE_PATTERNS = [
  /^finalAnswerHardGateEnablementPolicy mode=(?:off|observe_only|require_declaration|hard_block_candidate) requested=(?:off|observe_only|require_declaration|hard_block) canInterceptNow=(?:true|false) mustFailOpen=true$/,
  /^finalAnswerHardGateEnablementPolicyBounds hardBlock=false executeTools=false requestPermissions=false retry=false mutateExistingAnswer=false$/,
  /^finalAnswerHardGateEnablementPolicySources trustedReadiness=(?:true|false) readiness=(?:no_context|not_applicable|insufficient_context|eligible|missing) contract=(?:no_context|pass|mismatch|unverified|blocked|missing) dryRun=(?:pass|block|unverified|missing)$/,
  /^finalAnswerHardGateEnablementPolicyAuthority authoritativeVerification=(?:true|false) authoritativePass=(?:true|false) authoritativeFail=(?:true|false)$/,
]

export function buildRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(
  input: RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput,
): RuntimeLongTaskFinalAnswerHardGateEnablementPolicy | undefined {
  const facts = factsFromSources(input)
  if (!facts.hasContext) {
    return undefined
  }
  return createPolicyFromFacts(facts, { trustedSourceFacts: true })
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(
  value: unknown,
  sourceInput?: RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput,
): RuntimeLongTaskFinalAnswerHardGateEnablementPolicy | undefined {
  if (sourceInput) {
    return buildRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(sourceInput)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_ENABLEMENT_POLICY_SCHEMA_VERSION) {
    return undefined
  }
  const facts = factsFromPersistedObject(value)
  if (!facts.hasContext) {
    return undefined
  }
  return createPolicyFromFacts(facts, { trustedSourceFacts: false })
}

export function formatRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(
  policy: RuntimeLongTaskFinalAnswerHardGateEnablementPolicy,
): string[] {
  const sanitized = sanitizeRuntimeLongTaskFinalAnswerHardGateEnablementPolicy(policy)
  return sanitized?.safeSummaryLines ?? []
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafePolicyLine(item)))]
}

function factsFromSources(input: RuntimeLongTaskFinalAnswerHardGateEnablementPolicyInput): EnablementFacts {
  const requestedFlag = readEnum(input.featureFlag, SAFE_FLAGS) ?? 'off'
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard,
  })
  const hardGateContract = sanitizeRuntimeLongTaskFinalAnswerHardGateContract(input.hardGateContract, {
    ...(softGuard ? { softGuard } : {}),
    ...(hardGateDryRun ? { hardGateDryRun } : {}),
  })
  const readiness = sanitizeRuntimeLongTaskFinalAnswerHardGateReadiness(
    input.readiness,
    input.readinessSource ?? undefined,
  )
  const hasTrustedReadinessSource = Boolean(input.readinessSource && readiness)
  const hasContext = Boolean(
    requestedFlag !== 'off'
    || softGuard
    || hardGateDryRun
    || hardGateContract
    || readiness
  )
  return {
    hasContext,
    requestedFlag,
    hasTrustedReadinessSource,
    ...(readiness?.readinessState ? { readinessState: readiness.readinessState } : {}),
    ...(readiness?.hardGateContractState || hardGateContract?.state
      ? { hardGateContractState: readiness?.hardGateContractState ?? hardGateContract?.state }
      : {}),
    ...(hardGateDryRun?.decision || readiness?.dryRunDecision
      ? { dryRunDecision: hardGateDryRun?.decision ?? readiness?.dryRunDecision }
      : {}),
    guardCanClaimCompleted: softGuard?.canClaimCompleted ?? readiness?.guardCanClaimCompleted ?? false,
    eligibleForHardGate: readiness?.eligibleForHardGate === true,
    hasAuthoritativeVerification: readiness?.hasAuthoritativeVerification === true,
    hasAuthoritativePass: readiness?.hasAuthoritativePass === true,
    hasAuthoritativeFail: readiness?.hasAuthoritativeFail === true,
    persistedEnablementClaimed: false,
    persistedRequirements: [],
    persistedRisks: [],
  }
}

function factsFromPersistedObject(value: Record<string, unknown>): EnablementFacts {
  const requestedFlag = readEnum(value.requestedFlag, SAFE_FLAGS) ?? 'off'
  const rawMode = readEnum(value.mode, SAFE_MODES)
  const readinessState = readEnum(value.readinessState, SAFE_READINESS_STATES)
  const hardGateContractState = readEnum(value.hardGateContractState, SAFE_HARD_GATE_STATES)
  const dryRunDecision = readEnum(value.dryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const guardCanClaimCompleted = readBoolean(value.guardCanClaimCompleted) === true
  const eligibleForHardGate = readBoolean(value.eligibleForHardGate) === true
  const persistedEnablementClaimed = rawMode === 'require_declaration'
    || rawMode === 'hard_block_candidate'
    || readBoolean(value.canInterceptNow) === true
    || readBoolean(value.hasTrustedReadinessSource) === true
    || readBoolean(value.hasAuthoritativeVerification) === true
    || readBoolean(value.hasAuthoritativePass) === true
    || readBoolean(value.hasAuthoritativeFail) === true
  const persistedRequirements = mergeSafeRequirementLists(value.requirements)
  const persistedRisks = mergeSafeRiskLists(value.risks)
  const hasContext = Boolean(
    rawMode
    || requestedFlag !== 'off'
    || readinessState
    || hardGateContractState
    || dryRunDecision
    || guardCanClaimCompleted
    || eligibleForHardGate
    || persistedEnablementClaimed
    || persistedRequirements.length
    || persistedRisks.length
  )
  return {
    hasContext,
    requestedFlag,
    hasTrustedReadinessSource: false,
    ...(readinessState ? { readinessState } : {}),
    ...(hardGateContractState ? { hardGateContractState } : {}),
    ...(dryRunDecision ? { dryRunDecision } : {}),
    guardCanClaimCompleted,
    eligibleForHardGate: false,
    hasAuthoritativeVerification: false,
    hasAuthoritativePass: false,
    hasAuthoritativeFail: false,
    persistedEnablementClaimed,
    persistedRequirements,
    persistedRisks,
  }
}

function createPolicyFromFacts(
  facts: EnablementFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerHardGateEnablementPolicy {
  const mode = selectMode(facts, options)
  const allowedInterventions = buildAllowedInterventions(mode)
  const policy: RuntimeLongTaskFinalAnswerHardGateEnablementPolicy = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_ENABLEMENT_POLICY_SCHEMA_VERSION,
    mode,
    requestedFlag: facts.requestedFlag,
    canInterceptNow: mode === 'require_declaration',
    canHardBlockNow: false,
    canExecuteTools: false,
    canRequestPermissions: false,
    canRetry: false,
    canMutateExistingAnswer: false,
    mustFailOpen: true,
    mustNotExecuteTools: true,
    mustNotMutateAnswerSilently: true,
    hasTrustedReadinessSource: options.trustedSourceFacts && facts.hasTrustedReadinessSource,
    ...(facts.readinessState ? { readinessState: facts.readinessState } : {}),
    ...(facts.hardGateContractState ? { hardGateContractState: facts.hardGateContractState } : {}),
    ...(facts.dryRunDecision ? { dryRunDecision: facts.dryRunDecision } : {}),
    guardCanClaimCompleted: facts.guardCanClaimCompleted === true,
    eligibleForHardGate: options.trustedSourceFacts && facts.eligibleForHardGate === true,
    hasAuthoritativeVerification: options.trustedSourceFacts && facts.hasAuthoritativeVerification === true,
    hasAuthoritativePass: options.trustedSourceFacts && facts.hasAuthoritativePass === true,
    hasAuthoritativeFail: options.trustedSourceFacts && facts.hasAuthoritativeFail === true,
    allowedInterventions,
    requirements: buildRequirements(facts, mode, options),
    risks: buildRisks(facts, mode, options),
    safeSummaryLines: [],
  }
  policy.safeSummaryLines = formatTrustedRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(policy)
  return policy
}

function selectMode(
  facts: EnablementFacts,
  options: { trustedSourceFacts: boolean },
): RuntimeLongTaskFinalAnswerHardGateEnablementMode {
  if (facts.requestedFlag === 'off') {
    return 'off'
  }
  if (facts.requestedFlag === 'observe_only') {
    return 'observe_only'
  }
  if (!options.trustedSourceFacts || !facts.hasTrustedReadinessSource || !isRequireDeclarationEligible(facts)) {
    return 'observe_only'
  }
  if (facts.requestedFlag === 'hard_block' && facts.hasAuthoritativeFail) {
    return 'hard_block_candidate'
  }
  return 'require_declaration'
}

function isRequireDeclarationEligible(facts: EnablementFacts) {
  return facts.eligibleForHardGate
    && facts.readinessState === 'eligible'
    && facts.hasAuthoritativeVerification
    && facts.guardCanClaimCompleted !== true
    && facts.dryRunDecision !== 'pass'
    && (facts.hardGateContractState === 'mismatch' || facts.hardGateContractState === 'blocked')
}

function buildAllowedInterventions(mode: RuntimeLongTaskFinalAnswerHardGateEnablementMode) {
  if (mode === 'off') {
    return []
  }
  if (mode === 'observe_only') {
    return ['hard_gate_policy.record_observation']
  }
  if (mode === 'hard_block_candidate') {
    return [
      'hard_gate_policy.record_hard_block_candidate',
      'hard_gate_policy.record_observation',
      'hard_gate_policy.require_final_answer_declaration',
    ]
  }
  return [
    'hard_gate_policy.record_observation',
    'hard_gate_policy.require_final_answer_declaration',
  ]
}

function buildRequirements(
  facts: EnablementFacts,
  mode: RuntimeLongTaskFinalAnswerHardGateEnablementMode,
  options: { trustedSourceFacts: boolean },
) {
  return mergeSafeRequirementLists(
    facts.persistedRequirements,
    ['hard_gate_policy.fail_open_required', 'hard_gate_policy.no_current_runtime_effect'],
    facts.requestedFlag === 'off' ? ['hard_gate_policy.feature_flag_required'] : undefined,
    facts.requestedFlag !== 'off' && (!options.trustedSourceFacts || !facts.hasTrustedReadinessSource)
      ? ['hard_gate_policy.readiness_source_required', 'hard_gate_policy.source_recompute_required']
      : undefined,
    facts.requestedFlag !== 'off' && facts.hasTrustedReadinessSource && !facts.eligibleForHardGate
      ? ['hard_gate_policy.eligible_readiness_required']
      : undefined,
    facts.requestedFlag !== 'off' && facts.hasTrustedReadinessSource && !facts.hasAuthoritativeVerification
      ? ['hard_gate_policy.authoritative_verification_required']
      : undefined,
    facts.persistedEnablementClaimed
      ? ['hard_gate_policy.readiness_source_required', 'hard_gate_policy.source_recompute_required']
      : undefined,
    mode === 'require_declaration' ? ['hard_gate_policy.declaration_mode_only'] : undefined,
    facts.requestedFlag === 'hard_block' ? ['hard_gate_policy.hard_block_not_enabled'] : undefined,
  )
}

function buildRisks(
  facts: EnablementFacts,
  mode: RuntimeLongTaskFinalAnswerHardGateEnablementMode,
  options: { trustedSourceFacts: boolean },
) {
  return mergeSafeRiskLists(
    facts.persistedRisks,
    mode !== 'off' ? ['hard_gate_policy.risk_metadata_only_observation'] : undefined,
    mode === 'hard_block_candidate' ? [
      'hard_gate_policy.risk_authoritative_failure_detected',
      'hard_gate_policy.risk_hard_block_candidate_not_enforced',
    ] : undefined,
    mode === 'require_declaration' && facts.guardCanClaimCompleted !== true
      ? ['hard_gate_policy.risk_completed_claim_without_guard_pass']
      : undefined,
    facts.persistedEnablementClaimed || (!options.trustedSourceFacts && facts.requestedFlag !== 'off')
      ? ['hard_gate_policy.risk_persisted_metadata_not_enablement']
      : undefined,
  )
}

function formatTrustedRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(
  policy: RuntimeLongTaskFinalAnswerHardGateEnablementPolicy,
): string[] {
  const lines = [
    [
      `finalAnswerHardGateEnablementPolicy mode=${policy.mode}`,
      `requested=${policy.requestedFlag}`,
      `canInterceptNow=${policy.canInterceptNow ? 'true' : 'false'}`,
      'mustFailOpen=true',
    ].join(' '),
    'finalAnswerHardGateEnablementPolicyBounds hardBlock=false executeTools=false requestPermissions=false retry=false mutateExistingAnswer=false',
    [
      `finalAnswerHardGateEnablementPolicySources trustedReadiness=${policy.hasTrustedReadinessSource ? 'true' : 'false'}`,
      `readiness=${policy.readinessState ?? 'missing'}`,
      `contract=${policy.hardGateContractState ?? 'missing'}`,
      `dryRun=${policy.dryRunDecision ?? 'missing'}`,
    ].join(' '),
    [
      `finalAnswerHardGateEnablementPolicyAuthority authoritativeVerification=${policy.hasAuthoritativeVerification ? 'true' : 'false'}`,
      `authoritativePass=${policy.hasAuthoritativePass ? 'true' : 'false'}`,
      `authoritativeFail=${policy.hasAuthoritativeFail ? 'true' : 'false'}`,
    ].join(' '),
  ]
  const interventions = mergeSafeInterventionLists(policy.allowedInterventions)
  if (interventions.length) {
    lines.push(`finalAnswerHardGateEnablementPolicyInterventions=${interventions.join(', ')}`)
  }
  const requirements = mergeSafeRequirementLists(policy.requirements)
  if (requirements.length) {
    lines.push(`finalAnswerHardGateEnablementPolicyRequirements=${requirements.join(', ')}`)
  }
  const risks = mergeSafeRiskLists(policy.risks)
  if (risks.length) {
    lines.push(`finalAnswerHardGateEnablementPolicyRisks=${risks.join(', ')}`)
  }
  return sanitizeTrustedRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(lines)
}

function isSafePolicyLine(line: string) {
  if (SAFE_POLICY_SIMPLE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyInterventions=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyInterventions='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_PUBLIC_INTERVENTION_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyRequirements=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyRisks=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
}

function sanitizeTrustedRuntimeLongTaskFinalAnswerHardGateEnablementPolicyLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isTrustedPolicyLine(item)))]
}

function isTrustedPolicyLine(line: string) {
  if (TRUSTED_POLICY_SIMPLE_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyInterventions=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyInterventions='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_INTERVENTION_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyRequirements=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyRequirements='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_REQUIREMENT_CODES.has(code))
  }
  if (line.startsWith('finalAnswerHardGateEnablementPolicyRisks=')) {
    const codes = line.slice('finalAnswerHardGateEnablementPolicyRisks='.length).split(', ')
    return codes.length > 0 && codes.every((code) => SAFE_RISK_CODES.has(code))
  }
  return false
}

function mergeSafeInterventionLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value, SAFE_INTERVENTION_CODES)))].sort()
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}
