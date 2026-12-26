// SPDX-License-Identifier: MPL-2.0
import { normalizeContextCompactionFold } from '@shared/providers/messageMetadata'

import type { ContextCompactionSegment } from './context-compaction'
import { createContextCompactionFoldFromSegment } from './context-compaction-projection'
import type { DbMessage } from '../../persistence/database/app-database'

function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : {}
  } catch {
    return {}
  }
}

function foldIdentity(fold: ReturnType<typeof normalizeContextCompactionFold>): string | null {
  if (!fold) return null
  return fold.segmentId ?? fold.id ?? null
}

function mergeFold(metadata: Record<string, unknown>, value: unknown): Record<string, unknown> {
  const next = normalizeContextCompactionFold(value)
  if (!next) return metadata
  const candidates = [
    metadata.contextCompactionFold,
    ...(Array.isArray(metadata.contextCompactionFolds) ? metadata.contextCompactionFolds : []),
    next,
  ]
    .map(normalizeContextCompactionFold)
    .filter((fold): fold is NonNullable<typeof fold> => Boolean(fold))
  const folds = new Map<string, (typeof candidates)[number]>()
  for (const fold of candidates) {
    const identity = foldIdentity(fold)
    if (identity) folds.set(identity, fold)
  }
  return {
    ...metadata,
    contextCompactionFolds: [...folds.values()],
  }
}

function resolveProjectionTargetIndex(
  messages: readonly DbMessage[],
  segment: ContextCompactionSegment,
): number {
  const checkpoint = segment.replacementCheckpoint
  if (!checkpoint) return -1
  const exactIndex = messages.findIndex((message) => (
    message.id === checkpoint.prefixEndMessageId && message.role === 'assistant'
  ))
  if (exactIndex >= 0) return exactIndex

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (
      message?.role === 'assistant'
      && Number.isSafeInteger(message.historySequence)
      && message.historySequence! <= checkpoint.prefixEndSequence
    ) {
      return index
    }
  }
  return -1
}

/**
 * Reconstruct manual compaction lifecycle UI from durable checkpoint segments.
 * This returns an in-memory Renderer projection and never writes message history.
 */
export function projectManualContextCompactionFoldsOntoDbMessages(
  messages: readonly DbMessage[],
  segments: readonly ContextCompactionSegment[],
): DbMessage[] {
  if (messages.length === 0 || segments.length === 0) return [...messages]
  const projected = [...messages]

  for (const segment of segments) {
    if (segment.trigger !== 'manual_user' && segment.trigger !== 'manual_agent') continue
    const targetIndex = resolveProjectionTargetIndex(projected, segment)
    if (targetIndex < 0) continue
    const target = projected[targetIndex]!
    const metadata = mergeFold(
      parseMetadata(target.metadata),
      createContextCompactionFoldFromSegment(segment),
    )
    projected[targetIndex] = {
      ...target,
      metadata: JSON.stringify(metadata),
    }
  }
  return projected
}
