// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLongTaskHarnessState,
} from './runtimeLongTaskHarnessContract'
import {
  sanitizeRuntimeLongTaskHarnessSafeResumeContext,
  type RuntimeLongTaskHarnessSafeResumeContext,
} from './runtimeLongTaskHarnessResumeContext'
import {
  sanitizeRuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerContract,
  type RuntimeLongTaskFinalAnswerStatus,
  type RuntimeLongTaskFinalAnswerVerificationStatus,
} from './runtimeLongTaskFinalAnswerContract'

export const RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION = '2026-06-11.long-task-harness-readback.v1' as const

export type RuntimeLongTaskHarnessReadbackOverallState =
  | RuntimeLongTaskHarnessState
  | 'no_context'

export type RuntimeLongTaskHarnessReadbackSectionId =
  | 'task'
  | 'checkpoint'
  | 'todo'
  | 'quality_gate'
  | 'resume'
  | 'final_answer'

export type RuntimeLongTaskHarnessReadbackStatus =
  | 'unknown'
  | 'no_context'
  | 'not_started'
  | 'running'
  | 'completed'
  | 'blocked'
  | 'unverified'
  | 'ready'
  | 'verified'
  | 'not_ready'
  | 'none'
  | 'pending'
  | 'planned'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'superseded'

export interface RuntimeLongTaskHarnessReadbackSection {
  id: RuntimeLongTaskHarnessReadbackSectionId
  status: RuntimeLongTaskHarnessReadbackStatus
  secondaryStatus?: RuntimeLongTaskHarnessReadbackStatus
  counts: Record<string, number>
  flags: Record<string, boolean>
  requirements: string[]
  blockers: string[]
  refs: string[]
}

export interface RuntimeLongTaskHarnessReadbackCard {
  schemaVersion: typeof RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION
  overallState: RuntimeLongTaskHarnessReadbackOverallState
  taskState?: RuntimeLongTaskHarnessState
  answerStatus?: RuntimeLongTaskFinalAnswerStatus
  verificationStatus?: RuntimeLongTaskFinalAnswerVerificationStatus
  canResume?: boolean
  canClaimCompleted?: boolean
  sections: RuntimeLongTaskHarnessReadbackSection[]
  requirements: string[]
  blockers: string[]
  refs: string[]
}

export interface RuntimeLongTaskHarnessReadbackInput {
  structured?: unknown
  safeResumeContext?: RuntimeLongTaskHarnessSafeResumeContext | null
  finalAnswerContract?: RuntimeLongTaskFinalAnswerContract | null
}

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_REF_PATTERN = /^[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+$/
const SAFE_READBACK_LINE_PATTERNS = [
  /^readback state=(?:no_context|not_started|running|completed|blocked|unverified) sections=\d+ requirements=\d+ blockers=\d+ refs=\d+$/,
  /^readbackRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^readbackBlockedBy=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^readbackRefs=[a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+(?:, [a-z][a-z0-9_]*:fnv1a32:[a-z0-9]+)*$/,
]
const SAFE_HARNESS_STATES = new Set<RuntimeLongTaskHarnessState>([
  'not_started',
  'running',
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
const SAFE_SECTION_IDS = new Set<RuntimeLongTaskHarnessReadbackSectionId>([
  'task',
  'checkpoint',
  'todo',
  'quality_gate',
  'resume',
  'final_answer',
])
const SAFE_COUNT_KEYS = new Set([
  'total',
  'completed',
  'pending',
  'running',
  'failed',
  'blocked',
  'skipped',
  'required',
  'passed',
])
const SAFE_FLAG_KEYS = new Set([
  'hasResumeContext',
  'hasFinalAnswerContract',
  'recoverable',
  'staleChecked',
  'lastSafeActionKnown',
  'superseded',
  'canResume',
  'staleCheckRequired',
  'currentStateCheckRequired',
  'canClaimCompleted',
])

export function buildRuntimeLongTaskHarnessReadbackCard(
  input: RuntimeLongTaskHarnessReadbackInput,
): RuntimeLongTaskHarnessReadbackCard {
  const structured = isRecord(input.structured) ? input.structured : undefined
  const safeResumeContext = sanitizeRuntimeLongTaskHarnessSafeResumeContext(
    input.safeResumeContext ?? structured?.safeResumeContext,
  )
  const finalAnswerContract = sanitizeRuntimeLongTaskFinalAnswerContract(
    input.finalAnswerContract ?? structured?.safeFinalAnswerContract,
  )
  const overallState = selectOverallState([
    safeResumeContext?.taskState,
    finalAnswerContract?.taskState,
  ])
  const sections = [
    taskSection(overallState, safeResumeContext, finalAnswerContract),
    checkpointSection(safeResumeContext),
    todoSection(safeResumeContext),
    qualityGateSection(safeResumeContext),
    resumeSection(safeResumeContext),
    finalAnswerSection(finalAnswerContract, safeResumeContext),
  ].filter((section): section is RuntimeLongTaskHarnessReadbackSection => Boolean(section))

  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION,
    overallState,
    ...(safeResumeContext?.taskState || finalAnswerContract?.taskState ? {
      taskState: finalAnswerContract?.taskState ?? safeResumeContext?.taskState,
    } : {}),
    ...(finalAnswerContract ? {
      answerStatus: finalAnswerContract.answerStatus,
      verificationStatus: finalAnswerContract.verificationStatus,
      canClaimCompleted: finalAnswerContract.canClaimCompleted,
    } : {}),
    ...(safeResumeContext ? { canResume: safeResumeContext.resume.canResume } : {}),
    sections,
    requirements: mergeSafeCodeLists(sections.flatMap((section) => section.requirements)),
    blockers: mergeSafeCodeLists(sections.flatMap((section) => section.blockers)),
    refs: mergeSafeRefs(sections.flatMap((section) => section.refs)),
  }
}

export function sanitizeRuntimeLongTaskHarnessReadbackCard(
  value: unknown,
): RuntimeLongTaskHarnessReadbackCard | undefined {
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION) {
    return undefined
  }
  const overallState = safeReadbackState(value.overallState)
  const sections = sanitizeSections(value.sections)
  const requirements = mergeSafeCodeLists(
    value.requirements,
    sections.flatMap((section) => section.requirements),
  )
  const blockers = mergeSafeCodeLists(
    value.blockers,
    sections.flatMap((section) => section.blockers),
  )
  const refs = mergeSafeRefs(
    value.refs,
    sections.flatMap((section) => section.refs),
  )
  const taskState = readEnum(value.taskState, SAFE_HARNESS_STATES)
  const answerStatus = readEnum(value.answerStatus, SAFE_FINAL_ANSWER_STATUSES)
  const verificationStatus = readEnum(value.verificationStatus, SAFE_VERIFICATION_STATUSES)
  const canResume = readBoolean(value.canResume)
  const canClaimCompleted = readBoolean(value.canClaimCompleted)

  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION,
    overallState,
    ...(taskState ? { taskState } : {}),
    ...(answerStatus ? { answerStatus } : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(canResume !== undefined ? { canResume } : {}),
    ...(canClaimCompleted !== undefined ? { canClaimCompleted } : {}),
    sections,
    requirements,
    blockers,
    refs,
  }
}

export function sanitizeRuntimeLongTaskHarnessReadbackLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_READBACK_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

export function formatRuntimeLongTaskHarnessReadbackLines(
  card: RuntimeLongTaskHarnessReadbackCard,
): string[] {
  const safeCard = sanitizeRuntimeLongTaskHarnessReadbackCard(card) ?? emptyReadbackCard()
  const requirements = mergeSafeCodeLists(safeCard.requirements)
  const blockers = mergeSafeCodeLists(safeCard.blockers)
  const refs = mergeSafeRefs(safeCard.refs)
  const lines = [
    [
      `readback state=${safeCard.overallState}`,
      `sections=${safeCard.sections.length}`,
      `requirements=${requirements.length}`,
      `blockers=${blockers.length}`,
      `refs=${refs.length}`,
    ].join(' '),
  ]
  if (requirements.length > 0) {
    lines.push(`readbackRequirements=${requirements.join(', ')}`)
  }
  if (blockers.length > 0) {
    lines.push(`readbackBlockedBy=${blockers.join(', ')}`)
  }
  if (refs.length > 0) {
    lines.push(`readbackRefs=${refs.join(', ')}`)
  }
  return lines
}

function emptyReadbackCard(): RuntimeLongTaskHarnessReadbackCard {
  return {
    schemaVersion: RUNTIME_LONG_TASK_HARNESS_READBACK_SCHEMA_VERSION,
    overallState: 'no_context',
    sections: [],
    requirements: [],
    blockers: [],
    refs: [],
  }
}

function taskSection(
  overallState: RuntimeLongTaskHarnessReadbackOverallState,
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  if (overallState === 'no_context') {
    return undefined
  }
  return section('task', overallState, {
    flags: {
      hasResumeContext: Boolean(safeResumeContext),
      hasFinalAnswerContract: Boolean(finalAnswerContract),
    },
  })
}

function checkpointSection(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  const checkpoint = safeResumeContext?.checkpoint
  if (!checkpoint) {
    return undefined
  }
  return section('checkpoint', checkpoint.status, {
    flags: {
      recoverable: checkpoint.recoverable,
      staleChecked: checkpoint.staleChecked,
      lastSafeActionKnown: checkpoint.lastSafeActionKnown,
      superseded: checkpoint.superseded,
    },
  })
}

function todoSection(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  const todo = safeResumeContext?.todo
  if (!todo) {
    return undefined
  }
  const status = todo.blocked > 0 || todo.failed > 0
    ? 'blocked'
    : todo.running > 0
      ? 'running'
      : todo.pending > 0
        ? 'not_started'
        : todo.total > 0 && todo.completed >= todo.total
          ? 'completed'
          : 'unknown'
  return section('todo', status, {
    counts: {
      total: todo.total,
      completed: todo.completed,
      pending: todo.pending,
      running: todo.running,
      failed: todo.failed,
      blocked: todo.blocked,
      skipped: todo.skipped,
    },
  })
}

function qualityGateSection(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  const qualityGate = safeResumeContext?.qualityGate
  if (!qualityGate) {
    return undefined
  }
  return section('quality_gate', qualityGate.status ?? 'unknown', {
    counts: {
      required: qualityGate.required,
      passed: qualityGate.passed,
      failed: qualityGate.failed,
      blocked: qualityGate.blocked,
      pending: qualityGate.pending,
      running: qualityGate.running,
    },
  })
}

function resumeSection(
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  if (!safeResumeContext) {
    return undefined
  }
  const resume = safeResumeContext.resume
  return section('resume', resume.canResume ? 'ready' : 'not_ready', {
    flags: {
      canResume: resume.canResume,
      staleCheckRequired: resume.staleCheckRequired,
      currentStateCheckRequired: resume.currentStateCheckRequired,
    },
    requirements: resume.requirements,
    refs: resume.doNotRepeatSideEffectRefs,
  })
}

function finalAnswerSection(
  finalAnswerContract: RuntimeLongTaskFinalAnswerContract | undefined,
  safeResumeContext: RuntimeLongTaskHarnessSafeResumeContext | undefined,
): RuntimeLongTaskHarnessReadbackSection | undefined {
  if (!finalAnswerContract && !safeResumeContext) {
    return undefined
  }
  return section('final_answer', finalAnswerContract?.answerStatus ?? 'unverified', {
    secondaryStatus: finalAnswerContract?.verificationStatus ?? 'unverified',
    flags: {
      canClaimCompleted: finalAnswerContract?.canClaimCompleted === true,
    },
    requirements: mergeSafeCodeLists(
      finalAnswerContract?.finalAnswerRequirements,
      safeResumeContext?.finalAnswer.requirements,
    ),
    blockers: finalAnswerContract?.blockingRequirements ?? [],
  })
}

function section(
  id: RuntimeLongTaskHarnessReadbackSectionId,
  status: RuntimeLongTaskHarnessReadbackStatus,
  options: {
    secondaryStatus?: unknown
    counts?: unknown
    flags?: unknown
    requirements?: unknown
    blockers?: unknown
    refs?: unknown
  } = {},
): RuntimeLongTaskHarnessReadbackSection {
  return {
    id,
    status: safeSectionStatus(status),
    ...(options.secondaryStatus ? { secondaryStatus: safeSectionStatus(options.secondaryStatus) } : {}),
    counts: safeCounts(options.counts),
    flags: safeFlags(options.flags),
    requirements: mergeSafeCodeLists(options.requirements),
    blockers: mergeSafeCodeLists(options.blockers),
    refs: mergeSafeRefs(options.refs),
  }
}

function sanitizeSections(value: unknown): RuntimeLongTaskHarnessReadbackSection[] {
  if (!Array.isArray(value)) {
    return []
  }
  const seen = new Set<RuntimeLongTaskHarnessReadbackSectionId>()
  return value.filter(isRecord).map((item) => {
    const id = readEnum(item.id, SAFE_SECTION_IDS)
    if (!id || seen.has(id)) {
      return null
    }
    seen.add(id)
    return section(id, safeSectionStatus(item.status), {
      ...(item.secondaryStatus ? { secondaryStatus: safeSectionStatus(item.secondaryStatus) } : {}),
      counts: item.counts,
      flags: item.flags,
      requirements: item.requirements,
      blockers: item.blockers,
      refs: item.refs,
    })
  }).filter((item): item is RuntimeLongTaskHarnessReadbackSection => Boolean(item))
}

function selectOverallState(
  states: Array<RuntimeLongTaskHarnessState | undefined>,
): RuntimeLongTaskHarnessReadbackOverallState {
  const safeStates = states.filter((state): state is RuntimeLongTaskHarnessState => Boolean(state))
  if (!safeStates.length) {
    return 'no_context'
  }
  if (safeStates.includes('blocked')) {
    return 'blocked'
  }
  if (safeStates.includes('running')) {
    return 'running'
  }
  if (safeStates.includes('not_started')) {
    return 'not_started'
  }
  if (safeStates.includes('unverified')) {
    return 'unverified'
  }
  return 'completed'
}

function mergeSafeCodeLists(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeCodeList(value)))].sort()
}

function mergeSafeRefs(...values: Array<unknown>) {
  return [...new Set(values.flatMap((value) => safeRefList(value)))].sort()
}

function safeCodeList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_CODE_PATTERN.test(item))
}

function safeRefList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter((item) => item && SAFE_REF_PATTERN.test(item))
}

function safeCounts(value: unknown): Record<string, number> {
  if (!isRecord(value)) {
    return {}
  }
  const counts: Record<string, number> = {}
  for (const [key, rawValue] of Object.entries(value)) {
    if (!SAFE_COUNT_KEYS.has(key)) {
      continue
    }
    counts[key] = nonNegativeInteger(Number(rawValue))
  }
  return counts
}

function safeFlags(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) {
    return {}
  }
  const flags: Record<string, boolean> = {}
  for (const [key, rawValue] of Object.entries(value)) {
    if (!SAFE_FLAG_KEYS.has(key) || typeof rawValue !== 'boolean') {
      continue
    }
    flags[key] = rawValue
  }
  return flags
}

function safeReadbackState(value: unknown): RuntimeLongTaskHarnessReadbackOverallState {
  return [
    'no_context',
    'not_started',
    'running',
    'completed',
    'blocked',
    'unverified',
  ].includes(value as string)
    ? value as RuntimeLongTaskHarnessReadbackOverallState
    : 'no_context'
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readEnum<T extends string>(value: unknown, values: ReadonlySet<T>): T | undefined {
  return typeof value === 'string' && values.has(value as T) ? value as T : undefined
}

function safeSectionStatus(value: unknown): RuntimeLongTaskHarnessReadbackStatus {
  return [
    'unknown',
    'no_context',
    'not_started',
    'running',
    'completed',
    'blocked',
    'unverified',
    'ready',
    'verified',
    'not_ready',
    'none',
    'pending',
    'planned',
    'passed',
    'failed',
    'skipped',
    'cancelled',
    'superseded',
  ].includes(value as string)
    ? value as RuntimeLongTaskHarnessReadbackStatus
    : 'unknown'
}

function nonNegativeInteger(value: number | undefined) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value as number)) : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
