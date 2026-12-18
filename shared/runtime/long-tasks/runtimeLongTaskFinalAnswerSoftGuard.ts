// SPDX-License-Identifier: MPL-2.0
import {
  buildRuntimeLongTaskFinalAnswerContract,
  formatRuntimeLongTaskFinalAnswerContractLines,
  sanitizeRuntimeLongTaskFinalAnswerContract,
  sanitizeRuntimeLongTaskFinalAnswerLines,
  type RuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerStatus,
  type RuntimeLongTaskFinalAnswerVerificationStatus,
} from './runtimeLongTaskFinalAnswerContract'
import {
  formatRuntimeLongTaskHarnessReadbackLines,
  sanitizeRuntimeLongTaskHarnessReadbackCard,
  sanitizeRuntimeLongTaskHarnessReadbackLines,
  type RuntimeLongTaskHarnessReadbackCard,
} from './runtimeLongTaskHarnessReadback'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'

export const RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-soft-guard.v1' as const

export type RuntimeLongTaskFinalAnswerSoftGuardState =
  | 'no_context'
  | 'completed'
  | 'blocked'
  | 'unverified'

export type RuntimeLongTaskFinalAnswerSoftGuardSource =
  | 'computed_snapshot'
  | 'runtime_finalizer'

export type RuntimeLongTaskFinalAnswerSoftGuardSourceInput =
  | 'final_answer_contract'
  | 'long_task_readback'

export interface RuntimeLongTaskFinalAnswerSoftGuardInput {
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract | null
  longTaskReadback?: RuntimeLongTaskHarnessReadbackCard | null
  assistantResponseText?: string | null
  assistantResponsePresent?: boolean
  source?: RuntimeLongTaskFinalAnswerSoftGuardSource
}

export interface RuntimeLongTaskFinalAnswerSoftGuardSourceBinding {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SOURCE_BINDING_SCHEMA_VERSION
  source: RuntimeLongTaskFinalAnswerSoftGuardSource
  generatedFrom: RuntimeLongTaskFinalAnswerSoftGuardSourceInput[]
  finalAnswerContractRef?: string
  readbackRef?: string
  guardRef: string
}

export interface RuntimeLongTaskFinalAnswerSoftGuard {
  schemaVersion: typeof RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SCHEMA_VERSION
  guardState: RuntimeLongTaskFinalAnswerSoftGuardState
  answerStatus: RuntimeLongTaskFinalAnswerStatus
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
  canClaimCompleted: boolean
  assistantResponsePresent: boolean
  requirements: string[]
  blockers: string[]
  finalAnswerLines: string[]
  readbackLines: string[]
  sourceBinding?: RuntimeLongTaskFinalAnswerSoftGuardSourceBinding
  safeSummaryLines: string[]
}

export const RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SOURCE_BINDING_SCHEMA_VERSION = '2026-06-11.long-task-final-answer-soft-guard-source.v1' as const

const SAFE_GUARD_STATES = new Set<RuntimeLongTaskFinalAnswerSoftGuardState>([
  'no_context',
  'completed',
  'blocked',
  'unverified',
])

const SAFE_FINAL_ANSWER_STATUSES = new Set<RuntimeLongTaskFinalAnswerStatus>([
  'completed',
  'blocked',
  'unverified',
])

const SAFE_VERIFICATION_STATUSES = new Set<RuntimeLongTaskFinalAnswerVerificationStatus>([
  'verified',
  'blocked',
  'unverified',
])
const SAFE_SOURCES = new Set<RuntimeLongTaskFinalAnswerSoftGuardSource>([
  'computed_snapshot',
  'runtime_finalizer',
])
const SOURCE_INPUT_ORDER: RuntimeLongTaskFinalAnswerSoftGuardSourceInput[] = [
  'final_answer_contract',
  'long_task_readback',
]
const SAFE_SOURCE_INPUTS = new Set<RuntimeLongTaskFinalAnswerSoftGuardSourceInput>(SOURCE_INPUT_ORDER)

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_SOFT_GUARD_LINE_PATTERNS = [
  /^finalAnswerSoftGuard state=(?:no_context|completed|blocked|unverified) canClaimCompleted=(?:true|false) responsePresent=(?:true|false) verification=(?:verified|blocked|unverified)$/,
  /^finalAnswerSoftGuardSource source=(?:computed_snapshot|runtime_finalizer) inputs=(?:none|final_answer_contract(?:, long_task_readback)?|long_task_readback) guardRef=final_answer_soft_guard:fnv1a32:[a-z0-9]+$/,
  /^finalAnswerSoftGuardRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^finalAnswerSoftGuardBlockedBy=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

export function buildRuntimeLongTaskFinalAnswerSoftGuard(
  input: RuntimeLongTaskFinalAnswerSoftGuardInput,
): RuntimeLongTaskFinalAnswerSoftGuard | undefined {
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(input.safeResumeContext)
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(input.finalAnswerContract)
    ?? (safeResumeContext ? buildRuntimeLongTaskFinalAnswerContract({ safeResumeContext }) : undefined)
  const safeFinalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(finalAnswerContract)
  const safeReadback = sanitizeRuntimeLongTaskHarnessReadbackCard(input.longTaskReadback)

  if (!safeResumeContext && !safeFinalAnswerContract && !safeReadback) {
    return undefined
  }

  const guardState = selectGuardState(safeFinalAnswerContract, safeReadback)
  const answerStatus = safeFinalAnswerContract?.answerStatus ?? readbackAnswerStatus(safeReadback) ?? 'unverified'
  const verificationStatus = safeFinalAnswerContract?.verificationStatus ?? readbackVerificationStatus(safeReadback) ?? 'unverified'
  const requirements = mergeSafeCodeLists(
    safeFinalAnswerContract?.finalAnswerRequirements,
    safeReadback?.requirements,
  )
  const blockers = mergeSafeCodeLists(
    safeFinalAnswerContract?.blockingRequirements,
    safeReadback?.blockers,
  )
  const finalAnswerLines = safeFinalAnswerContract
    ? sanitizeRuntimeLongTaskFinalAnswerLines(formatRuntimeLongTaskFinalAnswerContractLines(safeFinalAnswerContract))
    : []
  const readbackLines = safeReadback
    ? sanitizeRuntimeLongTaskHarnessReadbackLines(formatRuntimeLongTaskHarnessReadbackLines(safeReadback))
    : []
  const sourceBinding = buildRuntimeLongTaskFinalAnswerSourceBinding({
    source: input.source ?? 'computed_snapshot',
    guardState,
    answerStatus,
    verificationStatus,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
  })
  const canClaimCompleted = canSoftGuardClaimCompleted({
    requested: safeFinalAnswerContract?.canClaimCompleted === true,
    guardState,
    answerStatus,
    verificationStatus,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
    sourceBinding,
  })
  const assistantResponsePresent = input.assistantResponsePresent
    ?? Boolean(input.assistantResponseText?.trim())
  const guard: RuntimeLongTaskFinalAnswerSoftGuard = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SCHEMA_VERSION,
    guardState,
    answerStatus,
    verificationStatus,
    canClaimCompleted,
    assistantResponsePresent,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
    sourceBinding,
    safeSummaryLines: [],
  }
  guard.safeSummaryLines = formatRuntimeLongTaskFinalAnswerSoftGuardLines(guard)
  return guard
}

export function sanitizeRuntimeLongTaskFinalAnswerSoftGuard(
  value: unknown,
): RuntimeLongTaskFinalAnswerSoftGuard | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SCHEMA_VERSION) {
    return undefined
  }
  const guardState = readEnum(value.guardState, SAFE_GUARD_STATES)
  const answerStatus = readEnum(value.answerStatus, SAFE_FINAL_ANSWER_STATUSES)
  const verificationStatus = readEnum(value.verificationStatus, SAFE_VERIFICATION_STATUSES)
  const canClaimCompleted = readBoolean(value.canClaimCompleted)
  const assistantResponsePresent = readBoolean(value.assistantResponsePresent)
  if (
    !guardState
    || !answerStatus
    || !verificationStatus
    || canClaimCompleted === undefined
    || assistantResponsePresent === undefined
  ) {
    return undefined
  }
  const requirements = mergeSafeCodeLists(value.requirements)
  const blockers = mergeSafeCodeLists(value.blockers)
  const finalAnswerLines = sanitizeRuntimeLongTaskFinalAnswerLines(value.finalAnswerLines)
  const readbackLines = sanitizeRuntimeLongTaskHarnessReadbackLines(value.readbackLines)
  const sourceBinding = sanitizeRuntimeLongTaskFinalAnswerSourceBinding(value.sourceBinding, {
    guardState,
    answerStatus,
    verificationStatus,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
  })
  const guard: RuntimeLongTaskFinalAnswerSoftGuard = {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SCHEMA_VERSION,
    guardState,
    answerStatus,
    verificationStatus,
    canClaimCompleted: canSoftGuardClaimCompleted({
      requested: canClaimCompleted,
      guardState,
      answerStatus,
      verificationStatus,
      requirements,
      blockers,
      finalAnswerLines,
      readbackLines,
      sourceBinding,
    }),
    assistantResponsePresent,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
    ...(sourceBinding ? { sourceBinding } : {}),
    safeSummaryLines: [],
  }
  guard.safeSummaryLines = formatRuntimeLongTaskFinalAnswerSoftGuardLines(guard)
  return guard
}

export function sanitizeRuntimeLongTaskFinalAnswerSoftGuardLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_SOFT_GUARD_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

export function formatRuntimeLongTaskFinalAnswerSoftGuardLines(
  guard: RuntimeLongTaskFinalAnswerSoftGuard,
): string[] {
  const guardState = readEnum(guard.guardState, SAFE_GUARD_STATES) ?? 'unverified'
  const answerStatus = readEnum(guard.answerStatus, SAFE_FINAL_ANSWER_STATUSES) ?? 'unverified'
  const verificationStatus = readEnum(guard.verificationStatus, SAFE_VERIFICATION_STATUSES) ?? 'unverified'
  const requirements = mergeSafeCodeLists(guard.requirements)
  const blockers = mergeSafeCodeLists(guard.blockers)
  const finalAnswerLines = sanitizeRuntimeLongTaskFinalAnswerLines(guard.finalAnswerLines)
  const readbackLines = sanitizeRuntimeLongTaskHarnessReadbackLines(guard.readbackLines)
  const sourceBinding = sanitizeRuntimeLongTaskFinalAnswerSourceBinding(guard.sourceBinding, {
    guardState,
    answerStatus,
    verificationStatus,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
  })
  const canClaimCompleted = canSoftGuardClaimCompleted({
    requested: guard.canClaimCompleted,
    guardState,
    answerStatus,
    verificationStatus,
    requirements,
    blockers,
    finalAnswerLines,
    readbackLines,
    sourceBinding,
  })
  const lines = [
    [
      `finalAnswerSoftGuard state=${guardState}`,
      `canClaimCompleted=${canClaimCompleted ? 'true' : 'false'}`,
      `responsePresent=${guard.assistantResponsePresent === true ? 'true' : 'false'}`,
      `verification=${verificationStatus}`,
    ].join(' '),
  ]
  if (sourceBinding) {
    lines.push([
      `finalAnswerSoftGuardSource source=${sourceBinding.source}`,
      `inputs=${sourceBinding.generatedFrom.length ? sourceBinding.generatedFrom.join(', ') : 'none'}`,
      `guardRef=${sourceBinding.guardRef}`,
    ].join(' '))
  }
  if (requirements.length) {
    lines.push(`finalAnswerSoftGuardRequirements=${requirements.join(', ')}`)
  }
  if (blockers.length) {
    lines.push(`finalAnswerSoftGuardBlockedBy=${blockers.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskFinalAnswerSoftGuardLines(lines)
}

function selectGuardState(
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined,
  readback: RuntimeLongTaskHarnessReadbackCard | undefined,
): RuntimeLongTaskFinalAnswerSoftGuardState {
  if (finalAnswerContract?.canClaimCompleted === true && finalAnswerContract.answerStatus === 'completed') {
    return 'completed'
  }
  if (finalAnswerContract?.answerStatus === 'blocked' || readback?.overallState === 'blocked') {
    return 'blocked'
  }
  if (finalAnswerContract || readback) {
    return 'unverified'
  }
  return 'no_context'
}

function readbackAnswerStatus(
  readback: RuntimeLongTaskHarnessReadbackCard | undefined,
): RuntimeLongTaskFinalAnswerStatus | undefined {
  return readback?.answerStatus === 'completed'
    || readback?.answerStatus === 'blocked'
    || readback?.answerStatus === 'unverified'
    ? readback.answerStatus
    : undefined
}

function readbackVerificationStatus(
  readback: RuntimeLongTaskHarnessReadbackCard | undefined,
): RuntimeLongTaskFinalAnswerVerificationStatus | undefined {
  return readback?.verificationStatus === 'verified'
    || readback?.verificationStatus === 'blocked'
    || readback?.verificationStatus === 'unverified'
    ? readback.verificationStatus
    : undefined
}

function canSoftGuardClaimCompleted(input: {
  requested: boolean
  guardState: RuntimeLongTaskFinalAnswerSoftGuardState
  answerStatus: RuntimeLongTaskFinalAnswerStatus
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
  requirements: string[]
  blockers: string[]
  finalAnswerLines: string[]
  readbackLines: string[]
  sourceBinding?: RuntimeLongTaskFinalAnswerSoftGuardSourceBinding
}) {
  if (
    input.requested !== true
    || input.guardState !== 'completed'
    || input.answerStatus !== 'completed'
    || input.verificationStatus !== 'verified'
    || input.blockers.length > 0
    || !input.requirements.includes('final_answer.must_state_completed_with_verification')
    || !input.sourceBinding
    || !input.sourceBinding.generatedFrom.includes('final_answer_contract')
    || !input.sourceBinding.generatedFrom.includes('long_task_readback')
  ) {
    return false
  }
  return input.finalAnswerLines.includes('finalAnswer status=completed canClaimCompleted=true verification=verified')
    && input.readbackLines.some((line) => /^readback state=completed sections=\d+ requirements=\d+ blockers=0 refs=\d+$/.test(line))
}

function buildRuntimeLongTaskFinalAnswerSourceBinding(input: {
  source: RuntimeLongTaskFinalAnswerSoftGuardSource
  guardState: RuntimeLongTaskFinalAnswerSoftGuardState
  answerStatus: RuntimeLongTaskFinalAnswerStatus
  verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
  requirements: string[]
  blockers: string[]
  finalAnswerLines: string[]
  readbackLines: string[]
}): RuntimeLongTaskFinalAnswerSoftGuardSourceBinding {
  const generatedFrom = sourceInputsFor(input)
  const finalAnswerContractRef = input.finalAnswerLines.length
    ? hashedRef('final_answer_contract', input.finalAnswerLines)
    : undefined
  const readbackRef = input.readbackLines.length
    ? hashedRef('long_task_readback', input.readbackLines)
    : undefined
  const guardRef = hashedRef('final_answer_soft_guard', {
    source: input.source,
    generatedFrom,
    guardState: input.guardState,
    answerStatus: input.answerStatus,
    verificationStatus: input.verificationStatus,
    requirements: input.requirements,
    blockers: input.blockers,
    finalAnswerLines: input.finalAnswerLines,
    readbackLines: input.readbackLines,
    finalAnswerContractRef,
    readbackRef,
  })
  return {
    schemaVersion: RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SOURCE_BINDING_SCHEMA_VERSION,
    source: input.source,
    generatedFrom,
    ...(finalAnswerContractRef ? { finalAnswerContractRef } : {}),
    ...(readbackRef ? { readbackRef } : {}),
    guardRef,
  }
}

function sanitizeRuntimeLongTaskFinalAnswerSourceBinding(
  value: unknown,
  input: {
    guardState: RuntimeLongTaskFinalAnswerSoftGuardState
    answerStatus: RuntimeLongTaskFinalAnswerStatus
    verificationStatus: RuntimeLongTaskFinalAnswerVerificationStatus
    requirements: string[]
    blockers: string[]
    finalAnswerLines: string[]
    readbackLines: string[]
  },
): RuntimeLongTaskFinalAnswerSoftGuardSourceBinding | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_FINAL_ANSWER_SOFT_GUARD_SOURCE_BINDING_SCHEMA_VERSION) {
    return undefined
  }
  const source = readEnum(value.source, SAFE_SOURCES)
  if (!source) {
    return undefined
  }
  const generatedFrom = safeSourceInputList(value.generatedFrom)
  const expected = buildRuntimeLongTaskFinalAnswerSourceBinding({
    source,
    ...input,
  })
  if (!sameStringList(generatedFrom, expected.generatedFrom)) {
    return undefined
  }
  if (!sameOptionalRef(value.finalAnswerContractRef, expected.finalAnswerContractRef)) {
    return undefined
  }
  if (!sameOptionalRef(value.readbackRef, expected.readbackRef)) {
    return undefined
  }
  if (value.guardRef !== expected.guardRef) {
    return undefined
  }
  return expected
}

function sourceInputsFor(input: {
  finalAnswerLines: string[]
  readbackLines: string[]
}) {
  return SOURCE_INPUT_ORDER.filter((sourceInput) => {
    if (sourceInput === 'final_answer_contract') {
      return input.finalAnswerLines.length > 0
    }
    return input.readbackLines.length > 0
  })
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

function safeSourceInputList(value: unknown): RuntimeLongTaskFinalAnswerSoftGuardSourceInput[] {
  if (!Array.isArray(value)) {
    return []
  }
  const safeInputs = new Set(value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item): item is RuntimeLongTaskFinalAnswerSoftGuardSourceInput => SAFE_SOURCE_INPUTS.has(item as RuntimeLongTaskFinalAnswerSoftGuardSourceInput)))
  return SOURCE_INPUT_ORDER.filter((item) => safeInputs.has(item))
}

function sameStringList(left: string[], right: string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function sameOptionalRef(value: unknown, expected: string | undefined) {
  if (expected === undefined) {
    return value === undefined
  }
  return value === expected && isSafeRef(value)
}

function isSafeRef(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REF_PATTERN.test(value.trim())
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

function hashedRef(prefix: string, value: unknown) {
  return `${prefix}:fnv1a32:${hashText(canonicalJson(value))}`
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}
