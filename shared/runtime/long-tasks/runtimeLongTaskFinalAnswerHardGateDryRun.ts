// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuardSource,
} from './runtimeLongTaskFinalAnswerSoftGuard'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_DRY_RUN_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-hard-gate-dry-run.v1' as const

export type RuntimeLongTaskFinalAnswerHardGateDryRunDecision =
  | 'pass'
  | 'block'
  | 'unverified'

export interface RuntimeLongTaskFinalAnswerHardGateDryRunInput {
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
}

export interface RuntimeLongTaskFinalAnswerHardGateDryRun {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_DRY_RUN_SCHEMA_VERSION
  decision: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  wouldBlock: boolean
  canClaimCompleted: boolean
  answerStatus: 'completed' | 'blocked' | 'unverified'
  verificationStatus: 'verified' | 'blocked' | 'unverified'
  source?: RuntimeLongTaskFinalAnswerSoftGuardSource
  sourceBindingRef?: string
  requirements: string[]
  blockers: string[]
  safeSummaryLines: string[]
}

const SAFE_DECISIONS = new Set<RuntimeLongTaskFinalAnswerHardGateDryRunDecision>([
  'pass',
  'block',
  'unverified',
])
const SAFE_VERIFICATION_STATUSES = new Set<RuntimeLongTaskFinalAnswerHardGateDryRun['verificationStatus']>([
  'verified',
  'blocked',
  'unverified',
])
const SAFE_SOURCES = new Set<RuntimeLongTaskFinalAnswerSoftGuardSource>([
  'computed_snapshot',
  'runtime_finalizer',
])
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_DRY_RUN_LINE_PATTERNS = [
  /^finalAnswerHardGateDryRun decision=(?:pass|block|unverified) wouldBlock=(?:true|false) canClaimCompleted=(?:true|false) verification=(?:verified|blocked|unverified)$/,
  /^finalAnswerHardGateDryRunSource source=(?:computed_snapshot|runtime_finalizer) guardRef=final_answer_soft_guard:fnv1a32:[a-z0-9]+$/,
  /^finalAnswerHardGateDryRunRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^finalAnswerHardGateDryRunBlockedBy=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

export function buildRuntimeLongTaskFinalAnswerHardGateDryRun(
  input: RuntimeLongTaskFinalAnswerHardGateDryRunInput,
): RuntimeLongTaskFinalAnswerHardGateDryRun | undefined {
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  if (!softGuard) {
    return undefined
  }
  const sourceBindingRef = softGuard.sourceBinding?.guardRef
  const decision = selectDryRunDecision(softGuard)
  const wouldBlock = decision === 'block'
  const dryRun: RuntimeLongTaskFinalAnswerHardGateDryRun = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_DRY_RUN_SCHEMA_VERSION,
    decision,
    wouldBlock,
    canClaimCompleted: decision === 'pass' && softGuard.canClaimCompleted === true,
    answerStatus: softGuard.answerStatus,
    verificationStatus: softGuard.verificationStatus,
    ...(softGuard.sourceBinding?.source ? { source: softGuard.sourceBinding.source } : {}),
    ...(sourceBindingRef ? { sourceBindingRef } : {}),
    requirements: mergeSafeCodeLists(
      softGuard.requirements,
      decision === 'pass' ? ['final_answer_hard_gate.pass_completed_verified'] : undefined,
      decision === 'unverified' ? ['final_answer_hard_gate.require_unverified_declaration'] : undefined,
      decision === 'block' ? ['final_answer_hard_gate.require_blocked_declaration'] : undefined,
    ),
    blockers: mergeSafeCodeLists(
      softGuard.blockers,
      decision === 'block' ? ['final_answer_hard_gate.blocked_status'] : undefined,
      decision === 'unverified' ? ['final_answer_hard_gate.unverified_status'] : undefined,
      !sourceBindingRef ? ['final_answer_hard_gate.source_binding_required'] : undefined,
    ),
    safeSummaryLines: [],
  }
  dryRun.safeSummaryLines = formatRuntimeLongTaskFinalAnswerHardGateDryRunLines(dryRun, {
    trustedSourceBinding: true,
  })
  return dryRun
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(
  value: unknown,
  options: {
    softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  } = {},
): RuntimeLongTaskFinalAnswerHardGateDryRun | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_HARD_GATE_DRY_RUN_SCHEMA_VERSION) {
    return undefined
  }
  const expected = buildRuntimeLongTaskFinalAnswerHardGateDryRun({ softGuard: options.softGuard })
  if (expected) {
    return expected
  }
  return undefined
}

export function formatRuntimeLongTaskFinalAnswerHardGateDryRunLines(
  dryRun: RuntimeLongTaskFinalAnswerHardGateDryRun,
  options: {
    trustedSourceBinding?: boolean
  } = {},
): string[] {
  const requestedDecision = readEnum(dryRun.decision, SAFE_DECISIONS) ?? 'unverified'
  const verificationStatus = readEnum(dryRun.verificationStatus, SAFE_VERIFICATION_STATUSES) ?? 'unverified'
  const source = readEnum(dryRun.source, SAFE_SOURCES)
  const sourceBindingRef = isSafeRef(dryRun.sourceBindingRef) ? dryRun.sourceBindingRef : undefined
  const canClaimCompleted = options.trustedSourceBinding === true
    && requestedDecision === 'pass'
    && dryRun.canClaimCompleted === true
    && Boolean(sourceBindingRef)
  const decision = requestedDecision === 'pass' && !canClaimCompleted ? 'unverified' : requestedDecision
  const lines = [
    [
      `finalAnswerHardGateDryRun decision=${decision}`,
      `wouldBlock=${decision === 'block' ? 'true' : 'false'}`,
      `canClaimCompleted=${canClaimCompleted ? 'true' : 'false'}`,
      `verification=${verificationStatus}`,
    ].join(' '),
  ]
  if (source && sourceBindingRef) {
    lines.push(`finalAnswerHardGateDryRunSource source=${source} guardRef=${sourceBindingRef}`)
  }
  const requirements = mergeSafeCodeLists(dryRun.requirements)
  if (requirements.length) {
    lines.push(`finalAnswerHardGateDryRunRequirements=${requirements.join(', ')}`)
  }
  const blockers = mergeSafeCodeLists(dryRun.blockers)
  if (blockers.length) {
    lines.push(`finalAnswerHardGateDryRunBlockedBy=${blockers.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskFinalAnswerHardGateDryRunLines(lines)
}

export function sanitizeRuntimeLongTaskFinalAnswerHardGateDryRunLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_DRY_RUN_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

function selectDryRunDecision(
  softGuard: RuntimeLongTaskFinalAnswerSoftGuard,
): RuntimeLongTaskFinalAnswerHardGateDryRunDecision {
  if (softGuard.answerStatus === 'blocked' || softGuard.verificationStatus === 'blocked') {
    return 'block'
  }
  if (softGuard.canClaimCompleted === true) {
    return 'pass'
  }
  return 'unverified'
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

function isSafeRef(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REF_PATTERN.test(value.trim())
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readEnum<T extends string>(value: unknown, allowed: Set<T>): T | undefined {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined
}
