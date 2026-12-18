// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import {
  normalizeContextCompactionTelemetryMetadata,
  normalizeProviderMessageMetadata,
  type ContextCompactionCheckpointStatus,
  type ContextCompactionSummaryUsageMetadata,
  type ContextCompactionTelemetryMetadata,
  type ContextCompactionTelemetryOutcome,
  type ContextCompactionTelemetryTokenStats,
  type ContextCompactionTelemetryTrigger,
} from '@shared/providers/messageMetadata'

const MAX_ATTEMPT_ID_LENGTH = 128
const MAX_SEGMENT_ID_LENGTH = 256
const MAX_FAILURE_REASON_LENGTH = 128
const MAX_PROVIDER_REQUEST_ID_LENGTH = 256
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const SAFE_FAILURE_REASON = /^[a-z0-9][a-z0-9._:-]*$/
const SUMMARY_USAGE_TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'cacheWriteInputTokens',
  'reasoningTokens',
  'totalTokens',
] as const
const SUMMARY_USAGE_EVENT_SEMANTICS = new Set([
  'final_snapshot',
  'cumulative_snapshot',
  'delta',
])
const MAX_SUMMARY_USAGE_TOKENS = Number.MAX_SAFE_INTEGER

export interface ContextCompactionTelemetryAttempt {
  readonly attemptId: string
  readonly trigger: ContextCompactionTelemetryTrigger
  readonly startedAtMs: number
}

export interface ContextCompactionSummaryUsageAccumulator {
  capture(value: ContextCompactionSummaryUsageMetadata | unknown): void
  snapshot(): ContextCompactionSummaryUsageMetadata | undefined
}

type SummaryUsageEntry = {
  requestSequence?: number
  providerRequestId?: string
  usageEventSemantics?: ContextCompactionSummaryUsageMetadata['usageEventSemantics']
  tokens: ContextCompactionSummaryUsageMetadata
}

export interface StartContextCompactionTelemetryOptions {
  /** Test seam only. Invalid or oversized values fail closed to a fresh UUID. */
  createAttemptId?: () => string
  startedAtMs?: number
}

export interface ContextCompactionTelemetryCompletion {
  /** The checkpoint may reveal a more authoritative trigger than dispatch knew at start. */
  trigger?: ContextCompactionTelemetryTrigger
  outcome?: Exclude<ContextCompactionTelemetryOutcome, 'failed'>
  checkpointStatus: ContextCompactionCheckpointStatus
  segmentId?: string
  tokenStats?: ContextCompactionTelemetryTokenStats
  firstPostInputTokens?: number
  summaryUsage?: ContextCompactionSummaryUsageMetadata | unknown
  completedAtMs?: number
}

export interface ContextCompactionTelemetryFailure {
  failureReason: string
  checkpointStatus: ContextCompactionCheckpointStatus
  segmentId?: string
  tokenStats?: ContextCompactionTelemetryTokenStats
  firstPostInputTokens?: number
  summaryUsage?: ContextCompactionSummaryUsageMetadata | unknown
  completedAtMs?: number
}

function readFiniteNonnegativeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback
}

function readSafeIdentifier(
  value: unknown,
  maxLength: number,
  pattern: RegExp = SAFE_IDENTIFIER,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= maxLength && pattern.test(trimmed)
    ? trimmed
    : undefined
}

function createBoundedAttemptId(createAttemptId?: () => string): string {
  let candidate: unknown
  try {
    candidate = createAttemptId?.()
  } catch {
    // A diagnostic identifier must never make dispatch fail.
  }
  return readSafeIdentifier(candidate, MAX_ATTEMPT_ID_LENGTH) ?? randomUUID()
}

function projectSummaryUsage(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const key of SUMMARY_USAGE_TOKEN_FIELDS) projected[key] = source[key]
  projected.requestSequence = source.requestSequence
  const providerRequestId = readSafeIdentifier(
    source.providerRequestId,
    MAX_PROVIDER_REQUEST_ID_LENGTH,
  )
  if (providerRequestId) projected.providerRequestId = providerRequestId
  if (
    typeof source.usageEventSemantics === 'string'
    && SUMMARY_USAGE_EVENT_SEMANTICS.has(source.usageEventSemantics)
  ) {
    projected.usageEventSemantics = source.usageEventSemantics
  }
  return projected
}

function normalizeProjectedSummaryUsage(
  value: ContextCompactionSummaryUsageMetadata | unknown,
): ContextCompactionSummaryUsageMetadata | undefined {
  return normalizeContextCompactionTelemetryMetadata({
    attemptId: 'summary-usage-projection',
    trigger: 'manual',
    outcome: 'skipped',
    checkpointStatus: 'not_attempted',
    summaryUsage: projectSummaryUsage(value),
  })?.summaryUsage
}

/**
 * Narrows validated Provider metadata to the body-free compaction usage
 * contract. The result is deliberately not a Provider usage event: callers
 * can account for summary requests without moving the answer usage anchor.
 */
export function projectContextCompactionSummaryUsageFromProviderMetadata(
  value: unknown,
): ContextCompactionSummaryUsageMetadata | undefined {
  const usage = normalizeProviderMessageMetadata(value)?.providerUsage
  if (!usage) return undefined
  return normalizeProjectedSummaryUsage({
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cacheMeasuredInputTokens === undefined && usage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: usage.cacheReadInputTokens }
      : {}),
    ...(usage.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: usage.cacheCreationInputTokens }
      : {}),
    ...(usage.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: usage.cacheWriteInputTokens }
      : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    ...(usage.requestSequence !== undefined
      ? { requestSequence: usage.requestSequence }
      : {}),
    ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
    ...(usage.usageEventSemantics
      ? { usageEventSemantics: usage.usageEventSemantics }
      : {}),
  })
}

function pickSummaryUsageTokens(
  usage: ContextCompactionSummaryUsageMetadata,
): ContextCompactionSummaryUsageMetadata {
  const result: ContextCompactionSummaryUsageMetadata = {}
  for (const key of SUMMARY_USAGE_TOKEN_FIELDS) {
    const value = usage[key]
    if (typeof value === 'number') result[key] = value
  }
  return result
}

function sumSummaryUsageTokens(
  current: ContextCompactionSummaryUsageMetadata,
  next: ContextCompactionSummaryUsageMetadata,
): ContextCompactionSummaryUsageMetadata {
  const result: ContextCompactionSummaryUsageMetadata = {}
  for (const key of SUMMARY_USAGE_TOKEN_FIELDS) {
    const currentValue = current[key]
    const nextValue = next[key]
    if (typeof currentValue !== 'number' && typeof nextValue !== 'number') continue
    result[key] = Math.min(
      MAX_SUMMARY_USAGE_TOKENS,
      (currentValue ?? 0) + (nextValue ?? 0),
    )
  }
  return result
}

function sameSummaryUsageIdentity(
  entry: SummaryUsageEntry,
  usage: ContextCompactionSummaryUsageMetadata,
): boolean {
  if (entry.providerRequestId && usage.providerRequestId) {
    return entry.providerRequestId === usage.providerRequestId
  }
  return entry.requestSequence !== undefined
    && usage.requestSequence !== undefined
    && entry.requestSequence === usage.requestSequence
}

/**
 * Accumulates every Provider request used to build one compacted summary.
 * Snapshots replace an earlier event for the same request, while deltas add to
 * that request. Events without explicit semantics retain legacy additive
 * behavior because there is no safe way to infer that they are duplicates.
 */
export function createContextCompactionSummaryUsageAccumulator():
ContextCompactionSummaryUsageAccumulator {
  const entries: SummaryUsageEntry[] = []

  return {
    capture(value) {
      const usage = normalizeProjectedSummaryUsage(value)
      if (!usage) return
      const tokens = pickSummaryUsageTokens(usage)
      const hasSemantics = usage.usageEventSemantics !== undefined
      const existingIndex = hasSemantics
        ? entries.findIndex((entry) => (
            entry.usageEventSemantics !== undefined
            && sameSummaryUsageIdentity(entry, usage)
          ))
        : -1

      if (existingIndex < 0) {
        entries.push({
          requestSequence: usage.requestSequence,
          providerRequestId: usage.providerRequestId,
          usageEventSemantics: usage.usageEventSemantics,
          tokens,
        })
        return
      }

      const existing = entries[existingIndex]
      entries[existingIndex] = {
        requestSequence: usage.requestSequence ?? existing.requestSequence,
        providerRequestId: usage.providerRequestId ?? existing.providerRequestId,
        usageEventSemantics: usage.usageEventSemantics,
        tokens: usage.usageEventSemantics === 'delta'
          ? sumSummaryUsageTokens(existing.tokens, tokens)
          : tokens,
      }
    },
    snapshot() {
      if (entries.length === 0) return undefined
      const aggregate = entries.reduce<ContextCompactionSummaryUsageMetadata>(
        (current, entry) => sumSummaryUsageTokens(current, entry.tokens),
        {},
      )
      const single = entries.length === 1 ? entries[0] : undefined
      return normalizeProjectedSummaryUsage({
        ...aggregate,
        ...(single?.requestSequence !== undefined
          ? { requestSequence: single.requestSequence }
          : {}),
        ...(single?.providerRequestId
          ? { providerRequestId: single.providerRequestId }
          : {}),
        usageEventSemantics: 'cumulative_snapshot',
      })
    },
  }
}

function resolveDurationMs(attempt: ContextCompactionTelemetryAttempt, completedAtMs: unknown): number {
  const end = readFiniteNonnegativeNumber(completedAtMs, Date.now())
  return Math.max(0, Math.floor(end - attempt.startedAtMs))
}

function buildContextCompactionTelemetry(
  attempt: ContextCompactionTelemetryAttempt,
  input: Readonly<{
    trigger?: ContextCompactionTelemetryTrigger
    outcome: ContextCompactionTelemetryOutcome
    checkpointStatus: ContextCompactionCheckpointStatus
    failureReason?: string
    segmentId?: string
    tokenStats?: ContextCompactionTelemetryTokenStats
    firstPostInputTokens?: number
    summaryUsage?: ContextCompactionSummaryUsageMetadata | unknown
    completedAtMs?: number
  }>,
): ContextCompactionTelemetryMetadata {
  const segmentId = readSafeIdentifier(input.segmentId, MAX_SEGMENT_ID_LENGTH)
  const failureReason = readSafeIdentifier(
    input.failureReason,
    MAX_FAILURE_REASON_LENGTH,
    SAFE_FAILURE_REASON,
  )
  const normalized = normalizeContextCompactionTelemetryMetadata({
    attemptId: attempt.attemptId,
    trigger: input.trigger ?? attempt.trigger,
    outcome: input.outcome,
    checkpointStatus: input.checkpointStatus,
    ...(segmentId ? { segmentId } : {}),
    ...(failureReason ? { failureReason } : {}),
    tokenStats: input.tokenStats,
    durationMs: resolveDurationMs(attempt, input.completedAtMs),
    firstPostInputTokens: input.firstPostInputTokens,
    summaryUsage: projectSummaryUsage(input.summaryUsage),
  })
  if (!normalized) {
    throw new Error('context_compaction_telemetry_normalization_failed')
  }
  return normalized
}

export function startContextCompactionTelemetry(
  trigger: ContextCompactionTelemetryTrigger,
  options: StartContextCompactionTelemetryOptions = {},
): ContextCompactionTelemetryAttempt {
  return Object.freeze({
    attemptId: createBoundedAttemptId(options.createAttemptId),
    trigger,
    startedAtMs: readFiniteNonnegativeNumber(options.startedAtMs, Date.now()),
  })
}

export function completeContextCompactionTelemetry(
  attempt: ContextCompactionTelemetryAttempt,
  input: ContextCompactionTelemetryCompletion,
): ContextCompactionTelemetryMetadata {
  return buildContextCompactionTelemetry(attempt, {
    ...input,
    outcome: input.outcome ?? 'succeeded',
  })
}

export function failContextCompactionTelemetry(
  attempt: ContextCompactionTelemetryAttempt,
  input: ContextCompactionTelemetryFailure,
): ContextCompactionTelemetryMetadata {
  return buildContextCompactionTelemetry(attempt, {
    ...input,
    outcome: 'failed',
  })
}
