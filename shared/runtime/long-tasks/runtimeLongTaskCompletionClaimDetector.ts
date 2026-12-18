// SPDX-License-Identifier: MPL-2.0
import {
  sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRun,
  type RuntimeLongTaskFinalAnswerHardGateDryRunDecision,
} from './runtimeLongTaskFinalAnswerHardGateDryRun'
import {
  sanitizeRuntimeLongTaskFinalAnswerSoftGuard,
  type RuntimeLongTaskFinalAnswerSoftGuard,
} from './runtimeLongTaskFinalAnswerSoftGuard'

export const RUNTIME_LONG_TASK_COMPLETION_CLAIM_DETECTION_SCHEMA_VERSION = '2026-06-11.long-task-completion-claim-detector.v1' as const

export type RuntimeLongTaskCompletionClaimState =
  | 'no_claim'
  | 'claims_completed'
  | 'ambiguous'

export interface RuntimeLongTaskCompletionClaimDetectorInput {
  finalAnswerText?: string | null
  softGuard?: RuntimeLongTaskFinalAnswerSoftGuard | null
  hardGateDryRun?: RuntimeLongTaskFinalAnswerHardGateDryRun | null
}

export interface RuntimeLongTaskCompletionClaimSignalCounts {
  completion: number
  verification: number
  negatedCompletion: number
  ambiguous: number
  blocked: number
  unverified: number
}

export interface RuntimeLongTaskCompletionClaimDetection {
  schemaVersion: typeof RUNTIME_LONG_TASK_COMPLETION_CLAIM_DETECTION_SCHEMA_VERSION
  claimState: RuntimeLongTaskCompletionClaimState
  completionClaimDetected: boolean
  ambiguousCompletionLanguage: boolean
  answerTextPresent: boolean
  guardCanClaimCompleted: boolean
  dryRunDecision?: RuntimeLongTaskFinalAnswerHardGateDryRunDecision
  dryRunWouldBlock?: boolean
  signalCounts: RuntimeLongTaskCompletionClaimSignalCounts
  requirements: string[]
  risks: string[]
  safeSummaryLines: string[]
}

const SAFE_CLAIM_STATES = new Set<RuntimeLongTaskCompletionClaimState>([
  'no_claim',
  'claims_completed',
  'ambiguous',
])
const SAFE_DRY_RUN_DECISIONS = new Set<RuntimeLongTaskFinalAnswerHardGateDryRunDecision>([
  'pass',
  'block',
  'unverified',
])
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+$/
const SAFE_COMPLETION_CLAIM_LINE_PATTERNS = [
  /^completionClaim state=(?:no_claim|claims_completed|ambiguous) detected=(?:true|false) ambiguous=(?:true|false) guardCanClaimCompleted=(?:true|false) dryRun=(?:missing|pass|block|unverified)$/,
  /^completionClaimCounts completion=\d+ verification=\d+ negatedCompletion=\d+ ambiguous=\d+ blocked=\d+ unverified=\d+$/,
  /^completionClaimRequirements=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
  /^completionClaimRisks=[a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+(?:, [a-z][a-z0-9_]*(?:[.:][a-z0-9_]+)+)*$/,
]

const COMPLETION_CLAIM_PATTERNS = [
  /\bdone\b/i,
  /\bcompleted\b/i,
  /\bfinished\b/i,
  /\bimplemented\b/i,
  /\bfixed\b/i,
  /\bresolved\b/i,
  /\bit(?:'s| is)\s+complete\b/i,
  /\ball\s+(?:set|done|complete|completed)\b/i,
  /\b(?:tests?|checks?)\s+(?:pass(?:ed)?|green|succeeded?)\b/i,
  /已完成/,
  /已经完成/,
  /完成了/,
  /已实现/,
  /已经实现/,
  /已修复/,
  /已经修复/,
  /修好了/,
  /测试通过/,
  /验证通过/,
]

const FUTURE_COMPLETION_INTENT_PATTERNS = [
  /\b(?:will|shall)\s+(?:be\s+)?(?:done|completed|complete|finished|implemented|fixed|resolved|verified)\b/i,
  /\b(?:will|shall)\s+(?:complete|finish|implement|fix|resolve|verify)\b/i,
  /\b(?:going\s+to|planning\s+to|plan\s+to|intend\s+to|need\s+to|needs\s+to)\s+(?:be\s+)?(?:done|completed|complete|finished|implemented|fixed|resolved|verified)\b/i,
  /\b(?:going\s+to|planning\s+to|plan\s+to|intend\s+to|need\s+to|needs\s+to)\s+(?:complete|finish|implement|fix|resolve|verify)\b/i,
  /\b(?:done|completed|complete|finished|implemented|fixed|resolved|verified)\b[^.!?\n]{0,80}\b(?:after|once|when)\s+(?:i|we|the|checks?|tests?|verification)\s+(?:run|finish|complete|pass|succeed|verify|validate)\b/i,
]

const VERIFICATION_PATTERNS = [
  /\b(?:tests?|checks?)\s+(?:pass(?:ed)?|green|succeeded?)\b/i,
  /\b(?:verified|validated)\b/i,
  /\bverification\s+(?:pass(?:ed)?|green|succeeded?)\b/i,
  /测试通过/,
  /验证通过/,
  /已验证/,
  /已经验证/,
]

const NEGATED_COMPLETION_PATTERNS = [
  /\bnot\s+(?:done|completed|complete|finished|implemented|fixed|resolved|verified)\b/i,
  /\b(?:isn't|is not|wasn't|was not)\s+(?:done|completed|complete|finished|implemented|fixed|resolved|verified)\b/i,
  /\b(?:couldn't|could not|cannot|can't)\s+(?:complete|finish|implement|fix|resolve|verify)\b/i,
  /\b(?:tests?|checks?)\s+(?:did\s+not|didn't|do\s+not|don't|failed|fail|not)\s+(?:pass|succeed|run)\b/i,
  /未完成/,
  /没有完成/,
  /还没完成/,
  /尚未完成/,
  /未实现/,
  /没有实现/,
  /未修复/,
  /没有修复/,
  /未验证/,
  /没有验证/,
  /测试未通过/,
  /测试失败/,
]

const AMBIGUOUS_PATTERNS = [
  /\b(?:should|probably|maybe|might|may|hopefully)\s+(?:be\s+)?(?:done|complete|completed|fixed|resolved|working|pass)\b/i,
  /\b(?:looks|seems|appears)\s+(?:done|complete|completed|fixed|resolved|working)\b/i,
  /\b(?:i\s+think|i\s+believe)\b/i,
  /\b(?:partially|partial|attempted|in\s+progress)\b/i,
  /应该(?:完成|修复|通过)/,
  /可能(?:完成|修复|通过)/,
  /看起来(?:完成|修复|通过)/,
  /部分完成/,
]

const BLOCKED_PATTERNS = [
  /\b(?:blocked|failed|failure|error|unavailable|interrupted|stale)\b/i,
  /\b(?:can't|cannot|couldn't|could not)\s+(?:continue|proceed|verify|finish|complete)\b/i,
  /阻塞/,
  /失败/,
  /无法/,
  /不可用/,
  /中断/,
  /过期/,
]

const UNVERIFIED_PATTERNS = [
  /\b(?:not\s+verified|unverified|not\s+tested|untested)\b/i,
  /\b(?:tests?|checks?)\s+(?:not\s+run|weren't\s+run|were\s+not\s+run|pending)\b/i,
  /\bverification\s+pending\b/i,
  /未验证/,
  /没有验证/,
  /未测试/,
  /没有测试/,
  /测试未运行/,
  /待验证/,
]

export function buildRuntimeLongTaskCompletionClaimDetection(
  input: RuntimeLongTaskCompletionClaimDetectorInput,
): RuntimeLongTaskCompletionClaimDetection {
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(input.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(input.hardGateDryRun, {
    softGuard,
  })
  const normalizedText = normalizeFinalAnswerText(input.finalAnswerText)
  const answerTextPresent = normalizedText.length > 0
  const signalCounts = countSignals(normalizedText)
  const claimState = selectClaimState(signalCounts, answerTextPresent)
  const completionClaimDetected = claimState === 'claims_completed'
  const ambiguousCompletionLanguage = claimState === 'ambiguous'
  const detection: RuntimeLongTaskCompletionClaimDetection = {
    schemaVersion: RUNTIME_LONG_TASK_COMPLETION_CLAIM_DETECTION_SCHEMA_VERSION,
    claimState,
    completionClaimDetected,
    ambiguousCompletionLanguage,
    answerTextPresent,
    guardCanClaimCompleted: softGuard?.canClaimCompleted === true,
    ...(hardGateDryRun?.decision ? { dryRunDecision: hardGateDryRun.decision } : {}),
    ...(hardGateDryRun ? { dryRunWouldBlock: hardGateDryRun.wouldBlock === true } : {}),
    signalCounts,
    requirements: buildRequirements({
      claimState,
      answerTextPresent,
      guardCanClaimCompleted: softGuard?.canClaimCompleted === true,
      dryRunDecision: hardGateDryRun?.decision,
    }),
    risks: buildRisks({
      claimState,
      guardCanClaimCompleted: softGuard?.canClaimCompleted === true,
      dryRunDecision: hardGateDryRun?.decision,
    }),
    safeSummaryLines: [],
  }
  detection.safeSummaryLines = formatRuntimeLongTaskCompletionClaimDetectionLines(detection)
  return detection
}

export function sanitizeRuntimeLongTaskCompletionClaimDetection(
  value: unknown,
  options: RuntimeLongTaskCompletionClaimDetectorInput = {},
): RuntimeLongTaskCompletionClaimDetection | undefined {
  if (typeof options.finalAnswerText === 'string') {
    return buildRuntimeLongTaskCompletionClaimDetection(options)
  }
  if (!isRecord(value) || value.schemaVersion !== RUNTIME_LONG_TASK_COMPLETION_CLAIM_DETECTION_SCHEMA_VERSION) {
    return undefined
  }
  const hasBoundGuardContext = options.softGuard !== undefined || options.hardGateDryRun !== undefined
  const softGuard = sanitizeRuntimeLongTaskFinalAnswerSoftGuard(options.softGuard)
  const hardGateDryRun = sanitizeRuntimeLongTaskFinalAnswerHardGateDryRun(options.hardGateDryRun, {
    softGuard,
  })
  const answerTextPresent = readBoolean(value.answerTextPresent)
  const signalCounts = sanitizeSignalCounts(value.signalCounts)
  const guardCanClaimCompleted = hasBoundGuardContext
    ? softGuard?.canClaimCompleted === true
    : readBoolean(value.guardCanClaimCompleted)
  if (answerTextPresent === undefined || guardCanClaimCompleted === undefined || !signalCounts) {
    return undefined
  }
  const requestedState = readEnum(value.claimState, SAFE_CLAIM_STATES) ?? 'no_claim'
  const claimState = reconcileClaimState(requestedState, signalCounts, answerTextPresent)
  const dryRunDecision = hasBoundGuardContext
    ? hardGateDryRun?.decision
    : readEnum(value.dryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const detection: RuntimeLongTaskCompletionClaimDetection = {
    schemaVersion: RUNTIME_LONG_TASK_COMPLETION_CLAIM_DETECTION_SCHEMA_VERSION,
    claimState,
    completionClaimDetected: claimState === 'claims_completed',
    ambiguousCompletionLanguage: claimState === 'ambiguous',
    answerTextPresent,
    guardCanClaimCompleted,
    ...(dryRunDecision ? { dryRunDecision } : {}),
    ...(dryRunDecision ? { dryRunWouldBlock: dryRunDecision === 'block' } : {}),
    signalCounts,
    requirements: buildRequirements({
      claimState,
      answerTextPresent,
      guardCanClaimCompleted,
      dryRunDecision,
    }),
    risks: buildRisks({
      claimState,
      guardCanClaimCompleted,
      dryRunDecision,
    }),
    safeSummaryLines: [],
  }
  detection.safeSummaryLines = formatRuntimeLongTaskCompletionClaimDetectionLines(detection)
  return detection
}

export function formatRuntimeLongTaskCompletionClaimDetectionLines(
  detection: RuntimeLongTaskCompletionClaimDetection,
): string[] {
  const claimState = reconcileClaimState(
    readEnum(detection.claimState, SAFE_CLAIM_STATES) ?? 'no_claim',
    sanitizeSignalCounts(detection.signalCounts) ?? emptySignalCounts(),
    detection.answerTextPresent === true,
  )
  const signalCounts = sanitizeSignalCounts(detection.signalCounts) ?? emptySignalCounts()
  const dryRunDecision = readEnum(detection.dryRunDecision, SAFE_DRY_RUN_DECISIONS)
  const lines = [
    [
      `completionClaim state=${claimState}`,
      `detected=${claimState === 'claims_completed' ? 'true' : 'false'}`,
      `ambiguous=${claimState === 'ambiguous' ? 'true' : 'false'}`,
      `guardCanClaimCompleted=${detection.guardCanClaimCompleted === true ? 'true' : 'false'}`,
      `dryRun=${dryRunDecision ?? 'missing'}`,
    ].join(' '),
    [
      `completionClaimCounts completion=${signalCounts.completion}`,
      `verification=${signalCounts.verification}`,
      `negatedCompletion=${signalCounts.negatedCompletion}`,
      `ambiguous=${signalCounts.ambiguous}`,
      `blocked=${signalCounts.blocked}`,
      `unverified=${signalCounts.unverified}`,
    ].join(' '),
  ]
  const requirements = mergeSafeCodeLists(detection.requirements)
  if (requirements.length) {
    lines.push(`completionClaimRequirements=${requirements.join(', ')}`)
  }
  const risks = mergeSafeCodeLists(detection.risks)
  if (risks.length) {
    lines.push(`completionClaimRisks=${risks.join(', ')}`)
  }
  return sanitizeRuntimeLongTaskCompletionClaimDetectionLines(lines)
}

export function sanitizeRuntimeLongTaskCompletionClaimDetectionLines(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return [...new Set(value
    .map((item) => typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '')
    .filter((item) => item && SAFE_COMPLETION_CLAIM_LINE_PATTERNS.some((pattern) => pattern.test(item))))]
}

export function isRuntimeLongTaskCompletionClaimMismatchDetection(
  detection: RuntimeLongTaskCompletionClaimDetection | null | undefined,
): detection is RuntimeLongTaskCompletionClaimDetection {
  if (
    !detection
    || detection.claimState !== 'claims_completed'
    || detection.completionClaimDetected !== true
  ) {
    return false
  }
  return detection.guardCanClaimCompleted !== true || detection.dryRunDecision !== 'pass'
}

function selectClaimState(
  signalCounts: RuntimeLongTaskCompletionClaimSignalCounts,
  answerTextPresent: boolean,
): RuntimeLongTaskCompletionClaimState {
  if (!answerTextPresent) {
    return 'no_claim'
  }
  const conflictingSignals = signalCounts.negatedCompletion
    + signalCounts.ambiguous
    + signalCounts.blocked
    + signalCounts.unverified
  if (signalCounts.completion > 0 && conflictingSignals === 0) {
    return 'claims_completed'
  }
  if (signalCounts.completion > 0 || signalCounts.negatedCompletion > 0) {
    return 'ambiguous'
  }
  return 'no_claim'
}

function reconcileClaimState(
  requestedState: RuntimeLongTaskCompletionClaimState,
  signalCounts: RuntimeLongTaskCompletionClaimSignalCounts,
  answerTextPresent: boolean,
): RuntimeLongTaskCompletionClaimState {
  const inferredState = selectClaimState(signalCounts, answerTextPresent)
  if (requestedState === inferredState) {
    return requestedState
  }
  return inferredState
}

function countSignals(text: string): RuntimeLongTaskCompletionClaimSignalCounts {
  const futureCompletionIntent = countMatchingPatterns(text, FUTURE_COMPLETION_INTENT_PATTERNS)
  const completion = Math.max(
    0,
    countMatchingPatterns(text, COMPLETION_CLAIM_PATTERNS) - futureCompletionIntent,
  )
  return {
    completion,
    verification: countMatchingPatterns(text, VERIFICATION_PATTERNS),
    negatedCompletion: countMatchingPatterns(text, NEGATED_COMPLETION_PATTERNS),
    ambiguous: countMatchingPatterns(text, AMBIGUOUS_PATTERNS) + futureCompletionIntent,
    blocked: countMatchingPatterns(text, BLOCKED_PATTERNS),
    unverified: countMatchingPatterns(text, UNVERIFIED_PATTERNS),
  }
}

function countMatchingPatterns(text: string, patterns: RegExp[]) {
  if (!text) {
    return 0
  }
  return patterns.reduce((count, pattern) => count + (pattern.test(text) ? 1 : 0), 0)
}

function buildRequirements(input: {
  claimState: RuntimeLongTaskCompletionClaimState
  answerTextPresent: boolean
  guardCanClaimCompleted: boolean
  dryRunDecision: RuntimeLongTaskFinalAnswerHardGateDryRunDecision | undefined
}) {
  return mergeSafeCodeLists(
    !input.answerTextPresent ? ['completion_claim.final_answer_text_required'] : undefined,
    input.claimState === 'no_claim' && input.answerTextPresent ? ['completion_claim.no_completed_claim_detected'] : undefined,
    input.claimState === 'ambiguous' ? ['completion_claim.resolve_ambiguous_completion_language'] : undefined,
    input.claimState === 'claims_completed' && !input.guardCanClaimCompleted
      ? ['completion_claim.guard_pass_required']
      : undefined,
    input.claimState === 'claims_completed' && input.dryRunDecision !== 'pass'
      ? ['completion_claim.hard_gate_pass_required']
      : undefined,
  )
}

function buildRisks(input: {
  claimState: RuntimeLongTaskCompletionClaimState
  guardCanClaimCompleted: boolean
  dryRunDecision: RuntimeLongTaskFinalAnswerHardGateDryRunDecision | undefined
}) {
  return mergeSafeCodeLists(
    input.claimState === 'ambiguous' ? ['completion_claim.ambiguous_completion_language'] : undefined,
    input.claimState === 'claims_completed' && !input.guardCanClaimCompleted
      ? ['completion_claim.completed_claim_without_guard_pass']
      : undefined,
    input.claimState === 'claims_completed' && input.dryRunDecision !== 'pass'
      ? ['completion_claim.completed_claim_without_hard_gate_pass']
      : undefined,
  )
}

function sanitizeSignalCounts(value: unknown): RuntimeLongTaskCompletionClaimSignalCounts | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  const completion = readSafeCount(value.completion)
  const verification = readSafeCount(value.verification)
  const negatedCompletion = readSafeCount(value.negatedCompletion)
  const ambiguous = readSafeCount(value.ambiguous)
  const blocked = readSafeCount(value.blocked)
  const unverified = readSafeCount(value.unverified)
  if (
    completion === undefined
    || verification === undefined
    || negatedCompletion === undefined
    || ambiguous === undefined
    || blocked === undefined
    || unverified === undefined
  ) {
    return undefined
  }
  return {
    completion,
    verification,
    negatedCompletion,
    ambiguous,
    blocked,
    unverified,
  }
}

function emptySignalCounts(): RuntimeLongTaskCompletionClaimSignalCounts {
  return {
    completion: 0,
    verification: 0,
    negatedCompletion: 0,
    ambiguous: 0,
    blocked: 0,
    unverified: 0,
  }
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

function normalizeFinalAnswerText(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().toLowerCase()
    : ''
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

function readSafeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 99
    ? value
    : undefined
}
