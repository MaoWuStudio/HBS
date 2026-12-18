// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLongTaskQualityGateSummary,
  RuntimeLongTaskTodoItemSnapshot,
  RuntimeLongTaskToolResultStatus,
} from './runtimeLongTaskHarnessContract'
import { summarizeRuntimeVerificationPolicy, type RuntimeVerificationPolicy } from '../governance/runtimeQualityGate'
import type { RuntimeHarnessToolResult } from '../runtimeHarnessToolResult'
import type { RuntimeTodoList } from '../runtimeTodos'

export const RUNTIME_LONG_TASK_TOOL_RECONCILIATION_SCHEMA_VERSION = '2026-06-11.long-task-tool-reconciliation.v1' as const

export type RuntimeLongTaskToolReconciliationState =
  | 'no_context'
  | 'aligned'
  | 'needs_todo_update'
  | 'needs_quality_gate_update'
  | 'blocked'
  | 'unverified'

export type RuntimeLongTaskToolReconciliationToolKind =
  | 'read_only'
  | 'mutation'
  | 'verification'
  | 'unknown'

export type RuntimeLongTaskToolReconciliationVerificationOutcome =
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'unknown'

export interface RuntimeLongTaskToolReconciliationToolResult {
  status: RuntimeLongTaskToolResultStatus
  ok?: boolean
  executed?: boolean
  toolName?: string
  capabilityName?: string
  operationKind?: string
  kind?: RuntimeLongTaskToolReconciliationToolKind
  isReadOnly?: boolean
  isMutation?: boolean
  isVerification?: boolean
  verificationOutcome?: RuntimeLongTaskToolReconciliationVerificationOutcome
  idempotencyKey?: string
  sideEffectRef?: string
}

export interface RuntimeLongTaskToolReconciliationTodoItemSnapshot extends RuntimeLongTaskTodoItemSnapshot {
  evidenceCount?: number
  hasEvidence?: boolean
}

export interface RuntimeLongTaskToolReconciliationTodoSnapshot {
  hasLedger?: boolean
  total?: number
  completed?: number
  pending?: number
  running?: number
  failed?: number
  blocked?: number
  skipped?: number
  evidenceCount?: number
  items?: RuntimeLongTaskToolReconciliationTodoItemSnapshot[]
}

export interface RuntimeLongTaskToolReconciliationInput {
  isMultiStepTask?: boolean
  todo?: RuntimeLongTaskToolReconciliationTodoSnapshot | null
  toolResults?: RuntimeLongTaskToolReconciliationToolResult[]
  qualityGate?: RuntimeLongTaskQualityGateSummary | null
}

export interface RuntimeLongTaskToolReconciliationRuntimeInput {
  isMultiStepTask?: boolean
  todoList?: RuntimeTodoList | null
  toolResults?: RuntimeHarnessToolResult[]
  qualityGate?: RuntimeVerificationPolicy | null
}

export interface RuntimeLongTaskToolReconciliationToolCounts {
  total: number
  completed: number
  mutationSuccesses: number
  readOnlySuccesses: number
  verificationPassed: number
  verificationFailed: number
  unresolved: number
  blocking: number
}

export interface RuntimeLongTaskToolReconciliationTodoCounts {
  hasLedger: boolean
  total: number
  completed: number
  pending: number
  running: number
  failed: number
  blocked: number
  skipped: number
  evidenceItems: number
}

export interface RuntimeLongTaskToolReconciliationQualityCounts {
  status: RuntimeLongTaskToolReconciliationQualityStatus
  required: number
  passed: number
  failed: number
  blocked: number
  pending: number
  running: number
}

export type RuntimeLongTaskToolReconciliationQualityStatus =
  | 'none'
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'planned'
  | 'skipped'

export interface RuntimeLongTaskToolReconciliation {
  schemaVersion: typeof RUNTIME_LONG_TASK_TOOL_RECONCILIATION_SCHEMA_VERSION
  reconciliationState: RuntimeLongTaskToolReconciliationState
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts
  todoCounts: RuntimeLongTaskToolReconciliationTodoCounts
  qualityGateCounts: RuntimeLongTaskToolReconciliationQualityCounts
  requirements: string[]
  risks: string[]
  sideEffectRefs: string[]
  safeSummaryLines: string[]
}

const SAFE_STATES = new Set<RuntimeLongTaskToolReconciliationState>([
  'no_context',
  'aligned',
  'needs_todo_update',
  'needs_quality_gate_update',
  'blocked',
  'unverified',
])

const SAFE_TOOL_KINDS = new Set<RuntimeLongTaskToolReconciliationToolKind>([
  'read_only',
  'mutation',
  'verification',
  'unknown',
])

const SAFE_VERIFICATION_OUTCOMES = new Set<RuntimeLongTaskToolReconciliationVerificationOutcome>([
  'passed',
  'failed',
  'blocked',
  'unknown',
])

const SAFE_QUALITY_STATUSES = new Set<RuntimeLongTaskToolReconciliationQualityStatus>([
  'none',
  'pending',
  'running',
  'passed',
  'failed',
  'blocked',
  'planned',
  'skipped',
])

const BLOCKING_TOOL_STATUSES = new Set<RuntimeLongTaskToolResultStatus>([
  'blocked',
  'denied',
  'failed',
  'failed_terminal',
  'needs_observation',
  'needs_user',
  'requires_candidate',
  'requires_observation',
  'requires_target',
  'unavailable',
])

const UNVERIFIED_TOOL_STATUSES = new Set<RuntimeLongTaskToolResultStatus>([
  'failed_retryable',
  'interrupted',
  'partial',
  'stale',
])

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_RECONCILIATION_LINE_PATTERNS = [
  /^toolReconciliation state=(?:no_context|aligned|needs_todo_update|needs_quality_gate_update|blocked|unverified) tools=\d+ completed=\d+ mutationSuccess=\d+ readOnlySuccess=\d+ verificationPass=\d+ verificationFail=\d+ unresolved=\d+ blocking=\d+$/,
  /^toolReconciliationTodos ledger=(?:true|false) total=\d+ completed=\d+ pending=\d+ running=\d+ failed=\d+ blocked=\d+ skipped=\d+ evidence=\d+$/,
  /^toolReconciliationQuality status=(?:none|pending|running|passed|failed|blocked|planned|skipped) required=\d+ passed=\d+ failed=\d+ blocked=\d+ pending=\d+ running=\d+$/,
  /^toolReconciliationRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^toolReconciliationRisks=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^toolReconciliationRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]

const READ_ONLY_TOOL_PATTERN = /(read|list|search|inspect|observe|preview|get|find|view|snapshot)/i
const MUTATION_TOOL_PATTERN = /(edit|write|update|modify|delete|create|move|patch|apply|run|execute|delegate|report|commit|push)/i
const VERIFICATION_TOOL_PATTERN = /(test|typecheck|lint|verify|verification|check|quality)/i

export function buildRuntimeLongTaskToolReconciliation(
  input: RuntimeLongTaskToolReconciliationInput,
): RuntimeLongTaskToolReconciliation | undefined {
  const toolResults = Array.isArray(input.toolResults) ? input.toolResults : []
  const todoCounts = summarizeTodoSnapshot(input.todo)
  const qualityGateCounts = summarizeQualityGate(input.qualityGate)
  const toolCounts = summarizeToolResults(toolResults)
  const requirements = buildRequirements({
    isMultiStepTask: input.isMultiStepTask === true,
    toolCounts,
    todoCounts,
    qualityGateCounts,
  })
  const risks = buildRisks({
    toolCounts,
    todoCounts,
    qualityGateCounts,
  })
  const reconciliationState = selectReconciliationState({
    hasContext: input.isMultiStepTask === true
      || todoCounts.hasLedger
      || qualityGateCounts.status !== 'none'
      || toolCounts.total > 0,
    toolCounts,
    todoCounts,
    qualityGateCounts,
    requirements,
    risks,
  })
  const reconciliation: RuntimeLongTaskToolReconciliation = {
    schemaVersion: RUNTIME_LONG_TASK_TOOL_RECONCILIATION_SCHEMA_VERSION,
    reconciliationState,
    toolCounts,
    todoCounts,
    qualityGateCounts,
    requirements: mergeSafeCodeLists(requirements),
    risks: mergeSafeCodeLists(risks),
    sideEffectRefs: collectSafeSideEffectRefs(toolResults),
    safeSummaryLines: [],
  }
  reconciliation.safeSummaryLines = formatRuntimeLongTaskToolReconciliationLines(reconciliation)
  return reconciliationState === 'no_context' ? undefined : reconciliation
}

export function buildRuntimeLongTaskToolReconciliationFromRuntime(
  input: RuntimeLongTaskToolReconciliationRuntimeInput,
): RuntimeLongTaskToolReconciliation | undefined {
  return buildRuntimeLongTaskToolReconciliation({
    isMultiStepTask: input.isMultiStepTask,
    todo: adaptRuntimeTodoList(input.todoList),
    toolResults: input.toolResults?.map(adaptRuntimeHarnessToolResult),
    qualityGate: adaptRuntimeVerificationPolicy(input.qualityGate),
  })
}

export function sanitizeRuntimeLongTaskToolReconciliation(
  value: unknown,
): RuntimeLongTaskToolReconciliation | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_TOOL_RECONCILIATION_SCHEMA_VERSION) {
    return undefined
  }
  const requestedState = readEnum(value.reconciliationState, SAFE_STATES)
  if (!requestedState) {
    return undefined
  }
  const toolCounts = sanitizeToolCounts(value.toolCounts)
  const todoCounts = sanitizeTodoCounts(value.todoCounts)
  const qualityGateCounts = sanitizeQualityGateCounts(value.qualityGateCounts)
  const requirements = mergeSafeCodeLists(
    value.requirements,
    buildRequirements({
      isMultiStepTask: false,
      toolCounts,
      todoCounts,
      qualityGateCounts,
    }),
  )
  const risks = mergeSafeCodeLists(
    value.risks,
    buildRisks({
      toolCounts,
      todoCounts,
      qualityGateCounts,
    }),
  )
  const reconciliationState = selectReconciliationState({
    hasContext: requestedState !== 'no_context'
      || toolCounts.total > 0
      || todoCounts.hasLedger
      || qualityGateCounts.status !== 'none'
      || requirements.length > 0
      || risks.length > 0,
    toolCounts,
    todoCounts,
    qualityGateCounts,
    requirements,
    risks,
  })
  const reconciliation: RuntimeLongTaskToolReconciliation = {
    schemaVersion: RUNTIME_LONG_TASK_TOOL_RECONCILIATION_SCHEMA_VERSION,
    reconciliationState,
    toolCounts,
    todoCounts,
    qualityGateCounts,
    requirements,
    risks,
    sideEffectRefs: mergeSafeRefLists(value.sideEffectRefs),
    safeSummaryLines: [],
  }
  reconciliation.safeSummaryLines = formatRuntimeLongTaskToolReconciliationLines(reconciliation)
  return reconciliation
}

export function formatRuntimeLongTaskToolReconciliationLines(
  reconciliation: RuntimeLongTaskToolReconciliation,
): string[] {
  const toolCounts = sanitizeToolCounts(reconciliation.toolCounts)
  const todoCounts = sanitizeTodoCounts(reconciliation.todoCounts)
  const qualityGateCounts = sanitizeQualityGateCounts(reconciliation.qualityGateCounts)
  const requirements = mergeSafeCodeLists(
    reconciliation.requirements,
    buildRequirements({
      isMultiStepTask: false,
      toolCounts,
      todoCounts,
      qualityGateCounts,
    }),
  )
  const risks = mergeSafeCodeLists(
    reconciliation.risks,
    buildRisks({
      toolCounts,
      todoCounts,
      qualityGateCounts,
    }),
  )
  const requestedState = readEnum(reconciliation.reconciliationState, SAFE_STATES)
  const state = selectReconciliationState({
    hasContext: requestedState !== 'no_context'
      || toolCounts.total > 0
      || todoCounts.hasLedger
      || qualityGateCounts.status !== 'none'
      || requirements.length > 0
      || risks.length > 0,
    toolCounts,
    todoCounts,
    qualityGateCounts,
    requirements,
    risks,
  })
  const lines = [
    `toolReconciliation state=${state} tools=${toolCounts.total} completed=${toolCounts.completed} mutationSuccess=${toolCounts.mutationSuccesses} readOnlySuccess=${toolCounts.readOnlySuccesses} verificationPass=${toolCounts.verificationPassed} verificationFail=${toolCounts.verificationFailed} unresolved=${toolCounts.unresolved} blocking=${toolCounts.blocking}`,
    `toolReconciliationTodos ledger=${todoCounts.hasLedger ? 'true' : 'false'} total=${todoCounts.total} completed=${todoCounts.completed} pending=${todoCounts.pending} running=${todoCounts.running} failed=${todoCounts.failed} blocked=${todoCounts.blocked} skipped=${todoCounts.skipped} evidence=${todoCounts.evidenceItems}`,
    `toolReconciliationQuality status=${qualityGateCounts.status} required=${qualityGateCounts.required} passed=${qualityGateCounts.passed} failed=${qualityGateCounts.failed} blocked=${qualityGateCounts.blocked} pending=${qualityGateCounts.pending} running=${qualityGateCounts.running}`,
  ]
  if (requirements.length) {
    lines.push(`toolReconciliationRequirements=${requirements.join(', ')}`)
  }
  if (risks.length) {
    lines.push(`toolReconciliationRisks=${risks.join(', ')}`)
  }
  const refs = mergeSafeRefLists(reconciliation.sideEffectRefs)
  if (refs.length) {
    lines.push(`toolReconciliationRefs=${refs.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskToolReconciliationLines(lines)
}

export function sanitizeRuntimeLongTaskToolReconciliationLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_RECONCILIATION_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

function summarizeToolResults(
  toolResults: RuntimeLongTaskToolReconciliationToolResult[],
): RuntimeLongTaskToolReconciliationToolCounts {
  const counts: RuntimeLongTaskToolReconciliationToolCounts = {
    total: 0,
    completed: 0,
    mutationSuccesses: 0,
    readOnlySuccesses: 0,
    verificationPassed: 0,
    verificationFailed: 0,
    unresolved: 0,
    blocking: 0,
  }
  for (const result of toolResults) {
    counts.total += 1
    const status = result.status
    const completed = status === 'completed' || status === 'success' || result.ok === true
    const blocking = BLOCKING_TOOL_STATUSES.has(status) || (result.ok === false && !UNVERIFIED_TOOL_STATUSES.has(status))
    const unverified = UNVERIFIED_TOOL_STATUSES.has(status)
    const kind = classifyToolKind(result)
    const verificationOutcome = classifyVerificationOutcome(result, blocking)

    if (completed) {
      counts.completed += 1
      if (kind === 'mutation') {
        counts.mutationSuccesses += 1
      }
      if (kind === 'read_only') {
        counts.readOnlySuccesses += 1
      }
    }
    if (kind === 'verification') {
      if (verificationOutcome === 'passed') {
        counts.verificationPassed += 1
      }
      if (verificationOutcome === 'failed' || verificationOutcome === 'blocked') {
        counts.verificationFailed += 1
      }
    }
    if (blocking) {
      counts.blocking += 1
      counts.unresolved += 1
    } else if (unverified) {
      counts.unresolved += 1
    }
  }
  return counts
}

function adaptRuntimeHarnessToolResult(
  result: RuntimeHarnessToolResult,
): RuntimeLongTaskToolReconciliationToolResult {
  const safeAliases = safeIntentAliases(result.hostToolIntentAliases)
  const toolName = safeToolNameFromIdempotencyKey(result.idempotencyKey)
    ?? firstClassifyingIntentAlias(safeAliases)
    ?? safeToolNameFromIntentRef(result.hostToolIntentRef)
  return {
    status: result.status,
    ok: result.status === 'success' ? true : result.status === 'failed' || result.status === 'denied' ? false : undefined,
    executed: result.executed,
    ...(toolName ? { toolName } : {}),
    ...(safeAliases.length ? { capabilityName: safeAliases.join(' ') } : result.source ? { capabilityName: result.source } : {}),
    ...(result.sourceStatus ? { operationKind: result.sourceStatus } : {}),
    ...(result.idempotencyKey ? { idempotencyKey: result.idempotencyKey } : {}),
    ...(result.executed ? { sideEffectRef: result.idempotencyKey ?? result.hostToolIntentRef } : {}),
  }
}

function adaptRuntimeTodoList(
  list: RuntimeTodoList | null | undefined,
): RuntimeLongTaskToolReconciliationTodoSnapshot | null {
  if (!list) {
    return null
  }
  return {
    hasLedger: true,
    items: list.items.map((item) => ({
      id: item.id,
      status: item.status,
      evidenceCount: item.evidenceRefs?.length ?? 0,
      hasEvidence: Boolean(item.evidenceRefs?.length),
    })),
  }
}

function adaptRuntimeVerificationPolicy(
  policy: RuntimeVerificationPolicy | null | undefined,
): RuntimeLongTaskQualityGateSummary | null {
  if (!policy) {
    return null
  }
  return summarizeRuntimeVerificationPolicy(policy) ?? {
    status: policy.status,
    required: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    pending: 0,
    running: 0,
  }
}

function safeIntentAliases(aliases: string[] | undefined) {
  return aliases
    ?.map(safeToolNameFromIntentRef)
    .filter((alias): alias is string => Boolean(alias))
    .slice(0, 8) ?? []
}

function firstClassifyingIntentAlias(aliases: string[]) {
  return aliases.find((alias) => (
    READ_ONLY_TOOL_PATTERN.test(alias)
    || MUTATION_TOOL_PATTERN.test(alias)
    || VERIFICATION_TOOL_PATTERN.test(alias)
  )) ?? aliases[0]
}

function safeToolNameFromIdempotencyKey(value: string | undefined) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    return undefined
  }
  return safeToolNameFromIntentRef(normalized.split(':')[0])
}

function safeToolNameFromIntentRef(value: string | undefined) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    return undefined
  }
  const parts = normalized.split(':').filter(Boolean)
  const tail = parts.length ? parts[parts.length - 1] : normalized
  const safe = tail.replace(/[^a-z0-9_.-]+/giu, '_').slice(0, 80)
  return safe || undefined
}

function classifyToolKind(result: RuntimeLongTaskToolReconciliationToolResult): RuntimeLongTaskToolReconciliationToolKind {
  const explicitKind = readEnum(result.kind, SAFE_TOOL_KINDS)
  if (explicitKind) {
    return explicitKind
  }
  if (result.isVerification) {
    return 'verification'
  }
  if (result.isMutation) {
    return 'mutation'
  }
  if (result.isReadOnly) {
    return 'read_only'
  }
  const hint = `${result.operationKind ?? ''} ${result.toolName ?? ''} ${result.capabilityName ?? ''}`
  if (VERIFICATION_TOOL_PATTERN.test(hint)) {
    return 'verification'
  }
  if (READ_ONLY_TOOL_PATTERN.test(hint)) {
    return 'read_only'
  }
  if (MUTATION_TOOL_PATTERN.test(hint)) {
    return 'mutation'
  }
  return 'unknown'
}

function classifyVerificationOutcome(
  result: RuntimeLongTaskToolReconciliationToolResult,
  blocking: boolean,
): RuntimeLongTaskToolReconciliationVerificationOutcome {
  const explicitOutcome = readEnum(result.verificationOutcome, SAFE_VERIFICATION_OUTCOMES)
  if (explicitOutcome) {
    return explicitOutcome
  }
  if (result.ok === true || result.status === 'completed' || result.status === 'success') {
    return 'passed'
  }
  if (blocking) {
    return 'failed'
  }
  return 'unknown'
}

function buildRequirements(input: {
  isMultiStepTask: boolean
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts
  todoCounts: RuntimeLongTaskToolReconciliationTodoCounts
  qualityGateCounts: RuntimeLongTaskToolReconciliationQualityCounts
}) {
  const requirements: string[] = []
  if (input.isMultiStepTask && !input.todoCounts.hasLedger) {
    requirements.push('tool_reconciliation.todo_ledger_required')
  }
  if (input.toolCounts.mutationSuccesses > 0) {
    if (!input.todoCounts.hasLedger || input.todoCounts.completed === 0 || input.todoCounts.evidenceItems === 0) {
      requirements.push('tool_reconciliation.mutating_success_requires_todo_evidence')
    }
    if (
      input.todoCounts.hasLedger
      && (input.todoCounts.completed < input.toolCounts.mutationSuccesses
        || input.todoCounts.evidenceItems < input.toolCounts.mutationSuccesses)
    ) {
      requirements.push('tool_reconciliation.todo_evidence_count_mismatch')
    }
  }
  if (input.toolCounts.blocking > 0 && input.todoCounts.failed + input.todoCounts.blocked === 0) {
    requirements.push('tool_reconciliation.failed_tool_requires_todo_update')
  }
  if (input.toolCounts.unresolved > 0 && input.toolCounts.blocking === 0 && input.todoCounts.running + input.todoCounts.failed + input.todoCounts.blocked === 0) {
    requirements.push('tool_reconciliation.unresolved_tool_requires_reconciliation')
  }
  if (input.toolCounts.verificationPassed > 0 && !qualityGateShowsPassed(input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.verification_pass_requires_quality_gate_alignment')
  }
  if (qualityGateVerificationPassCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.quality_gate_verification_pass_count_mismatch')
  }
  if (input.toolCounts.verificationFailed > 0 && !qualityGateShowsFailedOrBlocked(input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.verification_fail_requires_quality_gate_alignment')
  }
  if (qualityGateVerificationFailCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.quality_gate_verification_fail_count_mismatch')
  }
  if (qualityGateShowsPassed(input.qualityGateCounts) && input.toolCounts.verificationPassed === 0) {
    requirements.push('tool_reconciliation.quality_gate_pass_requires_verification_evidence')
  }
  if (qualityGateVerificationPassCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.quality_gate_pass_requires_verification_evidence')
  }
  if (qualityGateShowsFailedOrBlocked(input.qualityGateCounts) && input.toolCounts.verificationFailed === 0) {
    requirements.push('tool_reconciliation.quality_gate_failure_requires_tool_evidence')
  }
  if (qualityGateVerificationFailCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    requirements.push('tool_reconciliation.quality_gate_failure_requires_tool_evidence')
  }
  return requirements
}

function buildRisks(input: {
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts
  todoCounts: RuntimeLongTaskToolReconciliationTodoCounts
  qualityGateCounts: RuntimeLongTaskToolReconciliationQualityCounts
}) {
  const risks: string[] = []
  if (
    input.todoCounts.hasLedger
    && input.todoCounts.total > 0
    && input.todoCounts.completed + input.todoCounts.skipped >= input.todoCounts.total
    && input.toolCounts.mutationSuccesses === 0
    && input.toolCounts.readOnlySuccesses > 0
  ) {
    risks.push('tool_reconciliation.completed_todo_from_readonly_tool')
  }
  if (input.toolCounts.blocking > 0 && input.todoCounts.failed + input.todoCounts.blocked === 0) {
    risks.push('tool_reconciliation.blocking_tool_not_reflected_in_todo')
  }
  if (
    input.toolCounts.mutationSuccesses > 0
    && input.todoCounts.hasLedger
    && (input.todoCounts.completed < input.toolCounts.mutationSuccesses
      || input.todoCounts.evidenceItems < input.toolCounts.mutationSuccesses)
  ) {
    risks.push('tool_reconciliation.todo_evidence_count_shortfall')
  }
  if (input.toolCounts.verificationPassed > 0 && input.qualityGateCounts.status !== 'passed') {
    risks.push('tool_reconciliation.quality_gate_stale_after_verification_pass')
  }
  if (qualityGateVerificationPassCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    risks.push('tool_reconciliation.quality_gate_pass_count_mismatch')
  }
  if (input.toolCounts.verificationFailed > 0 && !qualityGateShowsFailedOrBlocked(input.qualityGateCounts)) {
    risks.push('tool_reconciliation.quality_gate_stale_after_verification_fail')
  }
  if (qualityGateVerificationFailCountMismatch(input.toolCounts, input.qualityGateCounts)) {
    risks.push('tool_reconciliation.quality_gate_fail_count_mismatch')
  }
  return risks
}

function selectReconciliationState(input: {
  hasContext: boolean
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts
  todoCounts: RuntimeLongTaskToolReconciliationTodoCounts
  qualityGateCounts: RuntimeLongTaskToolReconciliationQualityCounts
  requirements: string[]
  risks: string[]
}): RuntimeLongTaskToolReconciliationState {
  if (!input.hasContext) {
    return 'no_context'
  }
  if (
    input.toolCounts.blocking > 0
    || input.todoCounts.failed > 0
    || input.todoCounts.blocked > 0
    || input.qualityGateCounts.failed > 0
    || input.qualityGateCounts.blocked > 0
    || input.qualityGateCounts.status === 'failed'
    || input.qualityGateCounts.status === 'blocked'
  ) {
    return 'blocked'
  }
  if (input.requirements.some((requirement) => requirement.includes('quality_gate'))) {
    return 'needs_quality_gate_update'
  }
  if (input.requirements.some((requirement) => requirement.includes('todo'))) {
    return 'needs_todo_update'
  }
  if (input.toolCounts.unresolved > 0 || input.risks.length > 0) {
    return 'unverified'
  }
  return 'aligned'
}

function summarizeTodoSnapshot(todo: RuntimeLongTaskToolReconciliationTodoSnapshot | null | undefined): RuntimeLongTaskToolReconciliationTodoCounts {
  if (!todo) {
    return emptyTodoCounts(false)
  }
  if (Array.isArray(todo.items)) {
    return {
      hasLedger: todo.hasLedger !== false,
      total: todo.items.length,
      completed: countTodoStatus(todo.items, 'completed'),
      pending: countTodoStatus(todo.items, 'pending'),
      running: countTodoStatus(todo.items, 'in_progress'),
      failed: countTodoStatus(todo.items, 'failed'),
      blocked: countTodoStatus(todo.items, 'blocked'),
      skipped: countTodoStatus(todo.items, 'skipped'),
      evidenceItems: todo.items.filter((item) => item.hasEvidence === true || nonNegativeInteger(item.evidenceCount) > 0).length,
    }
  }
  const completed = nonNegativeInteger(todo.completed)
  const pending = nonNegativeInteger(todo.pending)
  const running = nonNegativeInteger(todo.running)
  const failed = nonNegativeInteger(todo.failed)
  const blocked = nonNegativeInteger(todo.blocked)
  const skipped = nonNegativeInteger(todo.skipped)
  const evidenceItems = nonNegativeInteger(todo.evidenceCount)
  const total = nonNegativeInteger(todo.total) || completed + pending + running + failed + blocked + skipped
  return {
    hasLedger: todo.hasLedger !== false && total > 0,
    total,
    completed,
    pending,
    running,
    failed,
    blocked,
    skipped,
    evidenceItems,
  }
}

function summarizeQualityGate(
  qualityGate: RuntimeLongTaskQualityGateSummary | null | undefined,
): RuntimeLongTaskToolReconciliationQualityCounts {
  if (!qualityGate) {
    return emptyQualityCounts()
  }
  const status = readEnum(qualityGate.status, SAFE_QUALITY_STATUSES) ?? 'pending'
  if (Array.isArray(qualityGate.checks)) {
    const requiredChecks = qualityGate.checks.filter((check) => check.required !== false)
    return {
      status,
      required: requiredChecks.length,
      passed: requiredChecks.filter((check) => check.status === 'passed' || check.status === 'skipped').length,
      failed: requiredChecks.filter((check) => check.status === 'failed').length,
      blocked: requiredChecks.filter((check) => check.status === 'blocked').length,
      pending: requiredChecks.filter((check) => check.status === 'planned').length,
      running: requiredChecks.filter((check) => check.status === 'running').length,
    }
  }
  return {
    status,
    required: nonNegativeInteger(qualityGate.required),
    passed: nonNegativeInteger(qualityGate.passed),
    failed: nonNegativeInteger(qualityGate.failed),
    blocked: nonNegativeInteger(qualityGate.blocked),
    pending: nonNegativeInteger(qualityGate.pending),
    running: nonNegativeInteger(qualityGate.running),
  }
}

function qualityGateShowsPassed(qualityGate: RuntimeLongTaskToolReconciliationQualityCounts) {
  return qualityGate.status === 'passed'
    || (qualityGate.required > 0 && qualityGate.passed >= qualityGate.required && qualityGate.failed === 0 && qualityGate.blocked === 0)
}

function qualityGateShowsFailedOrBlocked(qualityGate: RuntimeLongTaskToolReconciliationQualityCounts) {
  return qualityGate.status === 'failed'
    || qualityGate.status === 'blocked'
    || qualityGate.failed > 0
    || qualityGate.blocked > 0
}

function qualityGateVerificationPassCountMismatch(
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts,
  qualityGate: RuntimeLongTaskToolReconciliationQualityCounts,
) {
  return toolCounts.verificationPassed > 0
    && qualityGateShowsPassed(qualityGate)
    && qualityGate.passed !== toolCounts.verificationPassed
}

function qualityGateVerificationFailCountMismatch(
  toolCounts: RuntimeLongTaskToolReconciliationToolCounts,
  qualityGate: RuntimeLongTaskToolReconciliationQualityCounts,
) {
  const failedOrBlockedChecks = qualityGate.failed + qualityGate.blocked
  return toolCounts.verificationFailed > 0
    && qualityGateShowsFailedOrBlocked(qualityGate)
    && failedOrBlockedChecks !== toolCounts.verificationFailed
}

function collectSafeSideEffectRefs(toolResults: RuntimeLongTaskToolReconciliationToolResult[]) {
  const refs: string[] = []
  for (const result of toolResults) {
    appendHashedRef(refs, 'idempotency', result.idempotencyKey)
    appendHashedRef(refs, 'side_effect', result.sideEffectRef)
  }
  return refs.sort()
}

function appendHashedRef(refs: string[], kind: string, value: string | undefined) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) {
    return
  }
  const ref = `${kind}:fnv1a32:${hashText(normalized)}`
  if (!refs.includes(ref)) {
    refs.push(ref)
  }
}

function sanitizeToolCounts(value: unknown): RuntimeLongTaskToolReconciliationToolCounts {
  const record = isRecord(value) ? value : {}
  return {
    total: nonNegativeInteger(record.total),
    completed: nonNegativeInteger(record.completed),
    mutationSuccesses: nonNegativeInteger(record.mutationSuccesses),
    readOnlySuccesses: nonNegativeInteger(record.readOnlySuccesses),
    verificationPassed: nonNegativeInteger(record.verificationPassed),
    verificationFailed: nonNegativeInteger(record.verificationFailed),
    unresolved: nonNegativeInteger(record.unresolved),
    blocking: nonNegativeInteger(record.blocking),
  }
}

function sanitizeTodoCounts(value: unknown): RuntimeLongTaskToolReconciliationTodoCounts {
  const record = isRecord(value) ? value : {}
  return {
    hasLedger: typeof record.hasLedger === 'boolean' ? record.hasLedger : false,
    total: nonNegativeInteger(record.total),
    completed: nonNegativeInteger(record.completed),
    pending: nonNegativeInteger(record.pending),
    running: nonNegativeInteger(record.running),
    failed: nonNegativeInteger(record.failed),
    blocked: nonNegativeInteger(record.blocked),
    skipped: nonNegativeInteger(record.skipped),
    evidenceItems: nonNegativeInteger(record.evidenceItems),
  }
}

function sanitizeQualityGateCounts(value: unknown): RuntimeLongTaskToolReconciliationQualityCounts {
  const record = isRecord(value) ? value : {}
  return {
    status: readEnum(record.status, SAFE_QUALITY_STATUSES) ?? 'none',
    required: nonNegativeInteger(record.required),
    passed: nonNegativeInteger(record.passed),
    failed: nonNegativeInteger(record.failed),
    blocked: nonNegativeInteger(record.blocked),
    pending: nonNegativeInteger(record.pending),
    running: nonNegativeInteger(record.running),
  }
}

function countTodoStatus(items: RuntimeLongTaskTodoItemSnapshot[], status: RuntimeLongTaskTodoItemSnapshot['status']) {
  return items.filter((item) => item.status === status).length
}

function emptyTodoCounts(hasLedger: boolean): RuntimeLongTaskToolReconciliationTodoCounts {
  return {
    hasLedger,
    total: 0,
    completed: 0,
    pending: 0,
    running: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    evidenceItems: 0,
  }
}

function emptyQualityCounts(): RuntimeLongTaskToolReconciliationQualityCounts {
  return {
    status: 'none',
    required: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    pending: 0,
    running: 0,
  }
}

function mergeSafeCodeLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value)))].sort()
}

function mergeSafeRefLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeRefList(value)))].sort()
}

function safeCodeList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_CODE_PATTERN.test(item)))]
}

function safeRefList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_REF_PATTERN.test(item)))]
}

function readEnum<T extends string>(value: unknown, values: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function nonNegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
