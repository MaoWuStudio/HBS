// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskCompletionClaimDetection,
  isRuntimeLongTaskCompletionClaimMismatchDetection,
  type RuntimeLongTaskCompletionClaimDetection,
} from './runtimeLongTaskCompletionClaimDetector'
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRun,
} from './runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_CONTRACT_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-hard-gate-contract.v1' as const

export type RuntimeLongTaskFinalAnswerHardGateBoundary =
  | 'observe_only'
  | 'metadata_only'
  | 'correction_turn'
  | 'hard_block'

export type RuntimeLongTaskFinalAnswerHardGateContractState =
  | 'no_context'
  | 'pass'
  | 'mismatch'
  | 'unverified'
  | 'blocked'

export interface RuntimeLongTaskFinalAnswerHardGateContractInput {
  requestedBoundary?: RuntimeLongTaskFinalAnswerHardGateBoundary | null
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
  completionClaimDetection?: RuntimeLongTaskCompletionClaimDetection | null
  enableAnswerRewrite?: boolean
  enableCorrectionTurn?: boolean
  enableBlockFinalization?: boolean
}

export interface RuntimeLongTaskFinalAnswerHardGateContract {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_CONTRACT_SCHEMA_VERSION
  state: RuntimeLongTaskFinalAnswerHardGateContractState
  requestedBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  effectiveBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  canRecordMetadata: boolean
  canDowngradeMetadata: boolean
  canAppendCorrectionTurn: boolean
  canBlockFinalization: boolean
  canMutateExistingAnswer: false
  canExecuteTools: false
  allowedActions: string[]
  forbiddenActions: string[]
  requiredEnablements: string[]
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

const SAFE_BOUNDARIES = new Set<RuntimeLongTaskFinalAnswerHardGateBoundary>([
  'observe_only',
  'metadata_only',
  'correction_turn',
  'hard_block',
])
const SAFE_STATES = new Set<RuntimeLongTaskFinalAnswerHardGateContractState>([
  'no_context',
  'pass',
  'mismatch',
  'unverified',
  'blocked',
])
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_CONTRACT_LINE_PATTERNS = [
  /^hardGateContract state=(?:no_context|pass|mismatch|unverified|blocked) requested=(?:observe_only|metadata_only|correction_turn|hard_block) effective=(?:observe_only|metadata_only|correction_turn|hard_block)$/,
  /^hardGateContractCapabilities recordMetadata=(?:true|false) downgradeMetadata=(?:true|false) appendCorrectionTurn=(?:true|false) blockFinalization=(?:true|false) mutateExistingAnswer=false executeTools=false$/,
  /^hardGateContractForbidden=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^hardGateContractEnablements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^hardGateContractRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^hardGateContractRisks=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]
const SAFE_ALLOWED_ACTIONS = new Set([
  'hard_gate.record_contract_metadata',
  'hard_gate.downgrade_final_answer_metadata_only',
  'hard_gate.append_correction_turn',
  'hard_gate.block_completed_finalization',
])
const UNSAFE_ALLOWED_ACTIONS = new Set([
  'hard_gate.auto_retry_tool_calls',
  'hard_gate.change_permission_boundary',
  'hard_gate.change_plan_document_semantics',
  'hard_gate.execute_tools',
  'hard_gate.mutate_existing_answer',
  'hard_gate.request_permissions',
])

export function buildRuntimeLongTaskFinalAnswerHardGateContract(
  input: RuntimeLongTaskFinalAnswerHardGateContractInput,
): RuntimeLongTaskFinalAnswerHardGateContract {
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard,
  })
  const completionClaimDetection = sanitizeRuntimeLongTaskCompletionClaimDetection(input.completionClaimDetection, {
    softGuard,
    hardGateDryRun,
  })
  const mismatchDetection = isRuntimeLongTaskCompletionClaimMismatchDetection(completionClaimDetection)
    ? completionClaimDetection
    : undefined
  const requestedBoundary = readEnum(input.requestedBoundary, SAFE_BOUNDARIES) ?? 'observe_only'
  const state = selectContractState(hardGateDryRun, mismatchDetection)
  const requiredEnablements = selectRequiredEnablements({
    requestedBoundary,
    state,
    enableAnswerRewrite: input.enableAnswerRewrite === true,
    enableCorrectionTurn: input.enableCorrectionTurn === true,
    enableBlockFinalization: input.enableBlockFinalization === true,
  })
  const effectiveBoundary = selectEffectiveBoundary({
    requestedBoundary,
    state,
    enableAnswerRewrite: input.enableAnswerRewrite === true,
    enableCorrectionTurn: input.enableCorrectionTurn === true,
    enableBlockFinalization: input.enableBlockFinalization === true,
  })
  const canRecordMetadata = state !== 'no_context'
  const canDowngradeMetadata = effectiveBoundary === 'metadata_only'
    || effectiveBoundary === 'correction_turn'
    || effectiveBoundary === 'hard_block'
  const canAppendCorrectionTurn = effectiveBoundary === 'correction_turn'
  const canBlockFinalization = effectiveBoundary === 'hard_block'
  const contract: RuntimeLongTaskFinalAnswerHardGateContract = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_CONTRACT_SCHEMA_VERSION,
    state,
    requestedBoundary,
    effectiveBoundary,
    canRecordMetadata,
    canDowngradeMetadata,
    canAppendCorrectionTurn,
    canBlockFinalization,
    canMutateExistingAnswer: false,
    canExecuteTools: false,
    allowedActions: buildAllowedActions({
      canRecordMetadata,
      canDowngradeMetadata,
      canAppendCorrectionTurn,
      canBlockFinalization,
    }),
    forbiddenActions: buildForbiddenActions({
      canAppendCorrectionTurn,
      canBlockFinalization,
    }),
    requiredEnablements,
    requirements: buildRequirements({
      state,
      requiredEnablements,
      mismatchDetection,
    }),
    risks: buildRisks({
      state,
      requestedBoundary,
      effectiveBoundary,
      mismatchDetection,
    }),
    safeSummaryLines: [],
  }
  contract.safeSummaryLines = formatRuntimeLongTaskFinalAnswerHardGateContractLines(contract, {
    trustedBoundary: true,
  })
  return contract
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateContract(
  value: unknown,
  options: RuntimeLongTaskFinalAnswerHardGateContractInput = {},
): RuntimeLongTaskFinalAnswerHardGateContract | undefined {
  if (
    options.softGuard !== undefined
    || options.hardGateDryRun !== undefined
    || options.completionClaimDetection !== undefined
  ) {
    return buildRuntimeLongTaskFinalAnswerHardGateContract(options)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_CONTRACT_SCHEMA_VERSION) {
    return undefined
  }
  const state = readEnum(value.state, SAFE_STATES)
  const requestedBoundary = readEnum(value.requestedBoundary, SAFE_BOUNDARIES)
  const effectiveBoundary = readEnum(value.effectiveBoundary, SAFE_BOUNDARIES)
  const canRecordMetadata = readBoolean(value.canRecordMetadata)
  const canDowngradeMetadata = readBoolean(value.canDowngradeMetadata)
  const canAppendCorrectionTurn = readBoolean(value.canAppendCorrectionTurn)
  const canBlockFinalization = readBoolean(value.canBlockFinalization)
  if (
    !state
    || !requestedBoundary
    || !effectiveBoundary
    || canRecordMetadata === undefined
    || canDowngradeMetadata === undefined
    || canAppendCorrectionTurn === undefined
    || canBlockFinalization === undefined
  ) {
    return undefined
  }
  const expected = buildRuntimeLongTaskFinalAnswerHardGateContract({
    requestedBoundary,
    enableAnswerRewrite: false,
    enableCorrectionTurn: false,
    enableBlockFinalization: false,
  })
  const safeEffectiveBoundary = downgradeUnsafeBoundary(effectiveBoundary)
  const safeCanRecordMetadata = state !== 'no_context' && canRecordMetadata === true
  const safeCanDowngradeMetadata = safeEffectiveBoundary !== 'observe_only' && canDowngradeMetadata === true
  const contract: RuntimeLongTaskFinalAnswerHardGateContract = {
    ...expected,
    state,
    requestedBoundary,
    effectiveBoundary: safeEffectiveBoundary,
    canRecordMetadata: safeCanRecordMetadata,
    canDowngradeMetadata: safeCanDowngradeMetadata,
    canAppendCorrectionTurn: false,
    canBlockFinalization: false,
    canMutateExistingAnswer: false,
    canExecuteTools: false,
    allowedActions: buildAllowedActions({
      canRecordMetadata: safeCanRecordMetadata,
      canDowngradeMetadata: safeCanDowngradeMetadata,
      canAppendCorrectionTurn: false,
      canBlockFinalization: false,
    }),
    forbiddenActions: buildForbiddenActions({
      canAppendCorrectionTurn: false,
      canBlockFinalization: false,
    }),
    requiredEnablements: mergeSafeCodeLists(value.requiredEnablements),
    requirements: mergeSafeCodeLists(value.requirements),
    risks: mergeSafeCodeLists(value.risks),
    safeSummaryLines: [],
  }
  contract.safeSummaryLines = formatRuntimeLongTaskFinalAnswerHardGateContractLines(contract)
  return contract
}

export function formatRuntimeLongTaskFinalAnswerHardGateContractLines(
  contract: RuntimeLongTaskFinalAnswerHardGateContract,
  options: {
    trustedBoundary?: boolean
  } = {},
): string[] {
  const state = readEnum(contract.state, SAFE_STATES) ?? 'no_context'
  const requestedBoundary = readEnum(contract.requestedBoundary, SAFE_BOUNDARIES) ?? 'observe_only'
  const requestedEffectiveBoundary = readEnum(contract.effectiveBoundary, SAFE_BOUNDARIES) ?? 'observe_only'
  const effectiveBoundary = options.trustedBoundary === true
    ? requestedEffectiveBoundary
    : downgradeUnsafeBoundary(requestedEffectiveBoundary)
  const canRecordMetadata = state !== 'no_context' && contract.canRecordMetadata === true
  const canDowngradeMetadata = effectiveBoundary !== 'observe_only' && contract.canDowngradeMetadata === true
  const canAppendCorrectionTurn = options.trustedBoundary === true
    && effectiveBoundary === 'correction_turn'
    && contract.canAppendCorrectionTurn === true
  const canBlockFinalization = options.trustedBoundary === true
    && effectiveBoundary === 'hard_block'
    && contract.canBlockFinalization === true
  const lines = [
    `hardGateContract state=${state} requested=${requestedBoundary} effective=${effectiveBoundary}`,
    [
      `hardGateContractCapabilities recordMetadata=${canRecordMetadata ? 'true' : 'false'}`,
      `downgradeMetadata=${canDowngradeMetadata ? 'true' : 'false'}`,
      `appendCorrectionTurn=${canAppendCorrectionTurn ? 'true' : 'false'}`,
      `blockFinalization=${canBlockFinalization ? 'true' : 'false'}`,
      'mutateExistingAnswer=false',
      'executeTools=false',
    ].join(' '),
  ]
  const allowedActions = buildAllowedActions({
    canRecordMetadata,
    canDowngradeMetadata,
    canAppendCorrectionTurn,
    canBlockFinalization,
  })
  if (allowedActions.length) {
    lines.push(`hardGateContractAllowed=${allowedActions.join(', ')}`)
  }
  const forbiddenActions = buildForbiddenActions({
    canAppendCorrectionTurn,
    canBlockFinalization,
  })
  if (forbiddenActions.length) {
    lines.push(`hardGateContractForbidden=${forbiddenActions.join(', ')}`)
  }
  const requiredEnablements = mergeSafeCodeLists(contract.requiredEnablements)
  if (requiredEnablements.length) {
    lines.push(`hardGateContractEnablements=${requiredEnablements.join(', ')}`)
  }
  const requirements = mergeSafeCodeLists(contract.requirements)
  if (requirements.length) {
    lines.push(`hardGateContractRequirements=${requirements.join(', ')}`)
  }
  const risks = mergeSafeCodeLists(contract.risks)
  if (risks.length) {
    lines.push(`hardGateContractRisks=${risks.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskFinalAnswerHardGateContractLines(lines)
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateContractLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && isSafeHardGateContractLine(item)))]
}

function isSafeHardGateContractLine(line: string) {
  if (SAFE_CONTRACT_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
    return true
  }
  if (!line.startsWith('hardGateContractAllowed=')) {
    return false
  }
  const actions = line.slice('hardGateContractAllowed='.length).split(', ')
  return actions.length > 0
    && actions.every((action) => SAFE_ALLOWED_ACTIONS.has(action))
    && actions.every((action) => !UNSAFE_ALLOWED_ACTIONS.has(action))
}

function selectContractState(
  hardGateDryRun: RuntimeLongTaskFinalAnswerHardGateDryRun | undefined,
  mismatchDetection: RuntimeLongTaskCompletionClaimDetection | undefined,
): RuntimeLongTaskFinalAnswerHardGateContractState {
  if (mismatchDetection) {
    return 'mismatch'
  }
  if (!hardGateDryRun) {
    return 'no_context'
  }
  if (hardGateDryRun.decision === 'pass') {
    return 'pass'
  }
  if (hardGateDryRun.decision === 'block') {
    return 'blocked'
  }
  return 'unverified'
}

function selectEffectiveBoundary(input: {
  requestedBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  state: RuntimeLongTaskFinalAnswerHardGateContractState
  enableAnswerRewrite: boolean
  enableCorrectionTurn: boolean
  enableBlockFinalization: boolean
}): RuntimeLongTaskFinalAnswerHardGateBoundary {
  if (input.state === 'no_context' || input.state === 'pass' || input.requestedBoundary === 'observe_only') {
    return 'observe_only'
  }
  if (input.requestedBoundary === 'hard_block') {
    return input.enableBlockFinalization ? 'hard_block' : 'metadata_only'
  }
  if (input.requestedBoundary === 'correction_turn') {
    return input.enableCorrectionTurn && input.enableAnswerRewrite ? 'correction_turn' : 'metadata_only'
  }
  return 'metadata_only'
}

function selectRequiredEnablements(input: {
  requestedBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  state: RuntimeLongTaskFinalAnswerHardGateContractState
  enableAnswerRewrite: boolean
  enableCorrectionTurn: boolean
  enableBlockFinalization: boolean
}) {
  if (input.state === 'no_context' || input.state === 'pass') {
    return []
  }
  return mergeSafeCodeLists(
    input.requestedBoundary === 'hard_block' && !input.enableBlockFinalization
      ? ['hard_gate.enable_block_finalization_required']
      : undefined,
    input.requestedBoundary === 'correction_turn' && !input.enableCorrectionTurn
      ? ['hard_gate.enable_correction_turn_required']
      : undefined,
    input.requestedBoundary === 'correction_turn' && !input.enableAnswerRewrite
      ? ['hard_gate.enable_answer_rewrite_required']
      : undefined,
  )
}

const FORBIDDEN_BASE_ACTIONS = [
  'hard_gate.auto_retry_tool_calls',
  'hard_gate.change_permission_boundary',
  'hard_gate.change_plan_document_semantics',
  'hard_gate.execute_tools',
  'hard_gate.mutate_existing_answer',
  'hard_gate.request_permissions',
]

function buildAllowedActions(input: {
  canRecordMetadata: boolean
  canDowngradeMetadata: boolean
  canAppendCorrectionTurn: boolean
  canBlockFinalization: boolean
}) {
  return mergeSafeCodeLists(
    input.canRecordMetadata ? ['hard_gate.record_contract_metadata'] : undefined,
    input.canDowngradeMetadata ? ['hard_gate.downgrade_final_answer_metadata_only'] : undefined,
    input.canAppendCorrectionTurn ? ['hard_gate.append_correction_turn'] : undefined,
    input.canBlockFinalization ? ['hard_gate.block_completed_finalization'] : undefined,
  )
}

function buildForbiddenActions(input: {
  canAppendCorrectionTurn: boolean
  canBlockFinalization: boolean
}) {
  return mergeSafeCodeLists(
    FORBIDDEN_BASE_ACTIONS,
    input.canAppendCorrectionTurn ? undefined : ['hard_gate.append_correction_turn'],
    input.canBlockFinalization ? undefined : ['hard_gate.block_completed_finalization'],
  )
}

function buildRequirements(input: {
  state: RuntimeLongTaskFinalAnswerHardGateContractState
  requiredEnablements: string[]
  mismatchDetection: RuntimeLongTaskCompletionClaimDetection | undefined
}) {
  return mergeSafeCodeLists(
    input.state === 'no_context' ? ['hard_gate.context_required'] : undefined,
    input.state === 'pass' ? ['hard_gate.allow_completed_final_answer'] : undefined,
    input.state === 'mismatch' ? ['hard_gate.resolve_completion_claim_mismatch'] : undefined,
    input.state === 'unverified' ? ['hard_gate.require_unverified_final_answer'] : undefined,
    input.state === 'blocked' ? ['hard_gate.require_blocked_final_answer'] : undefined,
    input.mismatchDetection?.requirements,
    input.requiredEnablements,
  )
}

function buildRisks(input: {
  state: RuntimeLongTaskFinalAnswerHardGateContractState
  requestedBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  effectiveBoundary: RuntimeLongTaskFinalAnswerHardGateBoundary
  mismatchDetection: RuntimeLongTaskCompletionClaimDetection | undefined
}) {
  return mergeSafeCodeLists(
    input.state === 'mismatch' ? ['hard_gate.completion_claim_mismatch'] : undefined,
    input.state !== 'no_context' && input.state !== 'pass' && input.requestedBoundary !== input.effectiveBoundary
      ? ['hard_gate.enforcement_downgraded_to_safe_boundary']
      : undefined,
    input.mismatchDetection?.risks,
  )
}

function downgradeUnsafeBoundary(boundary: RuntimeLongTaskFinalAnswerHardGateBoundary) {
  return boundary === 'hard_block' || boundary === 'correction_turn'
    ? 'metadata_only'
    : boundary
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

function readEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined
}
