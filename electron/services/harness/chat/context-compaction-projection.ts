// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessContextCheckpoint,
  HarnessMessage,
} from '@hongbaoshu/harness-core'
import type { ContextCompactionFold } from '@shared/chat/workbenchMessageProtocol'
import { CONTEXT_COMPACTION_SUMMARY_MARKER } from '@shared/runtime/context/contextCompactionMarker'

import type { ContextCompactionSegment } from './context-compaction'

export type HarnessCoreContextCompactionTrigger =
  | 'manual'
  | 'auto_budget'
  | 'overflow_retry'

export type HarnessCoreContextCompactionPresentationCheckpoint = Pick<
  HarnessContextCheckpoint,
  | 'id'
  | 'createdAt'
  | 'sourceMessageCount'
  | 'sourceProjection'
  | 'summary'
  | 'estimatedTokensBefore'
  | 'estimatedTokensAfter'
  | 'metadata'
>

interface HarnessCoreContextCompactionFoldInput {
  readonly checkpointId: string
  readonly summary: string
  readonly trigger: HarnessCoreContextCompactionTrigger
  readonly createdAt?: string
  readonly sourceMessageCount?: number
  readonly sourceProjection?: 'tool_results'
  readonly sourceTokens?: number
  readonly summaryTokens?: number
  readonly replacementTokens?: number
  readonly durationMs?: number
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

function requireContextCompactionSummary(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('Context compaction summary must be text.')
  }
  if (!value.trim()) {
    throw new TypeError('Context compaction summary must not be empty.')
  }
  return value
}

export function harnessCoreContextCompactionFoldId(checkpointId: string): string {
  return `harness-core-context-compaction:${checkpointId}`
}

export function readHarnessCoreContextCompactionSummary(
  checkpoint: Pick<HarnessContextCheckpoint, 'summary'>,
): string {
  return requireContextCompactionSummary(checkpoint.summary
    .flatMap((part) => part.type === 'text' ? [part.text] : [])
    .join('\n'))
}

function checkpointCompactionTrigger(
  checkpoint: HarnessCoreContextCompactionPresentationCheckpoint,
): Exclude<HarnessCoreContextCompactionTrigger, 'manual'> | 'manual' {
  const mode = checkpoint.metadata?.contextCompactionMode
  if (mode === 'manual') return 'manual'
  if (mode === 'provider_overflow') return 'overflow_retry'
  if (mode === 'automatic') return 'auto_budget'

  const recovery = checkpoint.metadata?.contextRecovery
  const recoveryKind = recovery !== null
    && typeof recovery === 'object'
    && !Array.isArray(recovery)
    ? (recovery as Readonly<Record<string, unknown>>).kind
    : undefined
  return recoveryKind === 'model_context_overflow'
    ? 'overflow_retry'
    : 'auto_budget'
}

export function findHarnessCoreContextCompactionAssistantAnchor(
  checkpoint: Pick<HarnessContextCheckpoint, 'sourceMessageIds'>,
  messages: readonly Pick<HarnessMessage, 'id' | 'role'>[],
): string | undefined {
  const rolesById = new Map(messages.map((message) => [message.id, message.role]))
  for (let index = checkpoint.sourceMessageIds.length - 1; index >= 0; index -= 1) {
    const messageId = checkpoint.sourceMessageIds[index]
    if (messageId && rolesById.get(messageId) === 'assistant') return messageId
  }
  return undefined
}

export function createHarnessCoreContextCompactionFold(
  input: Readonly<HarnessCoreContextCompactionFoldInput>,
): ContextCompactionFold {
  const summary = requireContextCompactionSummary(input.summary)
  const sourceTokens = nonNegativeNumber(input.sourceTokens)
  const replacementTokens = nonNegativeNumber(input.replacementTokens)
  const sourceMessageCount = nonNegativeNumber(input.sourceMessageCount)
  const summaryTokens = nonNegativeNumber(input.summaryTokens)
  const durationMs = nonNegativeNumber(input.durationMs)
  return {
    id: harnessCoreContextCompactionFoldId(input.checkpointId),
    title: input.sourceProjection === 'tool_results' ? '工具结果已压缩' : '上下文已压缩',
    summary,
    retained: [],
    omitted: [],
    recoveryPoints: [],
    channel: 'active_compaction',
    trigger: input.trigger,
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    ...(sourceMessageCount === undefined ? {} : { sourceMessageCount }),
    ...(input.sourceProjection === undefined ? {} : { sourceProjection: input.sourceProjection }),
    ...(sourceTokens === undefined ? {} : { sourceTokens }),
    ...(summaryTokens === undefined ? {} : { summaryTokens }),
    ...(replacementTokens === undefined ? {} : { replacementTokens }),
    ...(sourceTokens === undefined || replacementTokens === undefined
      ? {} : { savedTokens: Math.max(0, sourceTokens - replacementTokens) }),
    ...(durationMs === undefined ? {} : { durationMs }),
    refs: [`harness-core:${input.checkpointId}`],
  }
}

export function createHarnessCoreContextCompactionFoldFromCheckpoint(
  checkpoint: HarnessCoreContextCompactionPresentationCheckpoint,
  trigger: HarnessCoreContextCompactionTrigger = checkpointCompactionTrigger(checkpoint),
): ContextCompactionFold {
  return createHarnessCoreContextCompactionFold({
    checkpointId: checkpoint.id,
    summary: readHarnessCoreContextCompactionSummary(checkpoint),
    trigger,
    createdAt: new Date(checkpoint.createdAt).toISOString(),
    sourceMessageCount: checkpoint.sourceMessageCount,
    sourceProjection: checkpoint.sourceProjection,
    sourceTokens: checkpoint.estimatedTokensBefore,
    summaryTokens: nonNegativeNumber(checkpoint.metadata?.outputTokens),
    replacementTokens: checkpoint.estimatedTokensAfter,
  })
}

export function createContextCompactionFoldFromSegment(
  segment: ContextCompactionSegment,
): ContextCompactionFold {
  return {
    id: `context-compaction:${segment.id}`,
    segmentId: segment.id,
    title: '上下文已压缩',
    summary: requireContextCompactionSummary(segment.summary),
    retained: [],
    omitted: [],
    recoveryPoints: [],
    channel: segment.channel,
    trigger: segment.trigger,
    createdAt: segment.createdAt,
    sourceTokens: segment.tokenStats?.inputTokensBefore ?? segment.tokenStats?.sourceTokens,
    summaryTokens: segment.tokenStats?.summaryTokens,
    replacementTokens: segment.tokenStats?.inputTokensAfter,
    savedTokens: segment.tokenStats?.inputTokensBefore !== undefined
      && segment.tokenStats.inputTokensAfter !== undefined
      ? Math.max(0, segment.tokenStats.inputTokensBefore - segment.tokenStats.inputTokensAfter)
      : undefined,
    refs: [segment.id],
  }
}

function stripLeadingModelSummaryMarker(summary: string): string {
  if (!summary.startsWith(CONTEXT_COMPACTION_SUMMARY_MARKER)) {
    return summary
  }
  return summary.slice(CONTEXT_COMPACTION_SUMMARY_MARKER.length).replace(/^\s+/, '')
}

/** Rehydrates a stable synopsis for legacy HBS compaction checkpoints. */
export function buildRuntimeCompactionHistorySynopsis(
  segment: ContextCompactionSegment,
): string {
  return [
    CONTEXT_COMPACTION_SUMMARY_MARKER,
    'The earlier conversation is summarized below for continuity:',
    stripLeadingModelSummaryMarker(segment.summary),
  ].join('\n')
}
