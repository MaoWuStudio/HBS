// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import {
  isContextCompactionReplacementUsable,
  type ContextCompactionMessageRef,
  type ContextCompactionReplacementCheckpoint,
  type ContextCompactionSegment,
} from './context-compaction'
import { buildRuntimeCompactionHistorySynopsis } from './context-compaction-projection'

export interface ResolvedContextCompactionReplacement {
  segment: ContextCompactionSegment
  messages: RuntimePromptMessage[]
  rawHistoryPrefixMessageCount: number
  /** Parallel stable-reference map; the synthetic synopsis has no raw ref. */
  activeMessageRefs?: Array<ContextCompactionMessageRef | null>
  rawHistoryMessageCount?: number
  sourceHistoryRevision?: number
  prefixEndSequence?: number
  prefixEndMessageId?: string
  projectionKey?: string
}

export interface ContextCompactionReferencedMessage {
  ref: ContextCompactionMessageRef
  message: RuntimePromptMessage
}

/** Manual checkpoints stay effective when automatic replacement is disabled. */
export function isExplicitContextCompactionReplacement(
  segment: ContextCompactionSegment,
): boolean {
  return segment.trigger === 'manual_user'
    || segment.trigger === 'manual_agent'
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n')
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) result[key] = canonicalize(record[key])
  }
  return result
}

function canonicalHistoryMessage(message: RuntimePromptMessage) {
  return {
    role: message.role,
    content: message.content,
    images: (message.images ?? []).map(({ data, ...image }) => ({
      ...image,
      sha256: `sha256:${createHash('sha256').update(data, 'base64').digest('hex')}`,
    })),
    toolCalls: message.toolCalls ?? [],
    ...('segments' in message ? { segments: message.segments } : {}),
  }
}

export function fingerprintContextCompactionHistory(
  messages: readonly RuntimePromptMessage[],
): string {
  const hash = createHash('sha256')
  hash.update('[')
  for (let index = 0; index < messages.length; index += 1) {
    if (index > 0) hash.update(',')
    hash.update(JSON.stringify(canonicalize(canonicalHistoryMessage(messages[index]!))))
  }
  hash.update(']')
  return `sha256:${hash.digest('hex')}`
}

function isRetainableUserMessage(message: RuntimePromptMessage | undefined): boolean {
  return message?.role === 'user'
    && (Boolean(message.content.trim()) || Boolean(message.images?.length))
}

function normalizeContextCompactionMessageRef(
  value: ContextCompactionMessageRef,
): ContextCompactionMessageRef {
  const messageId = typeof value.messageId === 'string' ? value.messageId.trim() : ''
  if (!messageId || !Number.isSafeInteger(value.historySequence) || value.historySequence < 0) {
    throw new Error('Invalid context compaction message reference.')
  }
  return { messageId, historySequence: value.historySequence }
}

function normalizeRetainedMessageRefs(
  values: readonly ContextCompactionMessageRef[],
  prefixEndSequence: number,
): ContextCompactionMessageRef[] {
  const refs = values.map(normalizeContextCompactionMessageRef)
    .sort((left, right) => (
      left.historySequence - right.historySequence
      || left.messageId.localeCompare(right.messageId)
    ))
  const messageIds = new Set<string>()
  const historySequences = new Set<number>()
  for (const ref of refs) {
    if (
      ref.historySequence > prefixEndSequence
      || messageIds.has(ref.messageId)
      || historySequences.has(ref.historySequence)
    ) {
      throw new Error('Invalid retained context compaction message reference.')
    }
    messageIds.add(ref.messageId)
    historySequences.add(ref.historySequence)
  }
  return refs
}

function normalizeRetainedMessageContentOverrides(
  values: readonly (ContextCompactionMessageRef & { content: string })[],
  retainedMessageRefs: readonly ContextCompactionMessageRef[],
): Array<ContextCompactionMessageRef & { content: string }> {
  const retainedKeys = new Set(retainedMessageRefs.map(referencedMessageKey))
  const byKey = new Map<string, ContextCompactionMessageRef & { content: string }>()
  for (const value of values) {
    const ref = normalizeContextCompactionMessageRef(value)
    const content = value.content
    const key = referencedMessageKey(ref)
    if (!retainedKeys.has(key) || typeof content !== 'string' || !content.trim() || byKey.has(key)) {
      throw new Error('Invalid retained context compaction content override.')
    }
    byKey.set(key, { ...ref, content })
  }
  return retainedMessageRefs.flatMap((ref) => {
    const value = byKey.get(referencedMessageKey(ref))
    return value ? [value] : []
  })
}

function normalizeUnsummarizedPrefixMessageCount(
  value: number | undefined,
  activeWorksetStartIndex: number,
): number {
  const count = value ?? 0
  if (
    !Number.isSafeInteger(count)
    || count < 0
    || count > activeWorksetStartIndex
  ) {
    throw new Error('Unsummarized prefix exceeds the summary source boundary.')
  }
  return count
}

export function createContextCompactionReplacementCheckpoint(input: {
  sourceHistoryRevision: number
  prefixEndSequence: number
  prefixEndMessageId: string
  rawHistoryPrefixMessageCount: number
  retainedTailMessageCount: number
  projectionKey: string
  retainedMessageRefs?: readonly ContextCompactionMessageRef[]
  unsummarizedPrefixRefs?: readonly ContextCompactionMessageRef[]
  exactRetainedMessageRefs?: readonly ContextCompactionMessageRef[]
  retainedMessageContentOverrides?: readonly (ContextCompactionMessageRef & { content: string })[]
  parentSegmentId?: string
}): ContextCompactionReplacementCheckpoint {
  if (
    !Number.isSafeInteger(input.sourceHistoryRevision)
    || input.sourceHistoryRevision < 0
    || !Number.isSafeInteger(input.prefixEndSequence)
    || input.prefixEndSequence < 0
    || !Number.isSafeInteger(input.rawHistoryPrefixMessageCount)
    || input.rawHistoryPrefixMessageCount <= 0
    || !Number.isSafeInteger(input.retainedTailMessageCount)
    || input.retainedTailMessageCount < 0
  ) {
    throw new Error('Invalid sequence-anchored context compaction checkpoint.')
  }
  const prefixEndMessageId = input.prefixEndMessageId.trim()
  const projectionKey = input.projectionKey.trim()
  const parentSegmentId = input.parentSegmentId?.trim()
  if (!prefixEndMessageId || !projectionKey) {
    throw new Error('Invalid sequence-anchored context compaction checkpoint identity.')
  }
  const retainedMessageRefs = normalizeRetainedMessageRefs(
    input.retainedMessageRefs ?? [],
    input.prefixEndSequence,
  )
  if (
    retainedMessageRefs.length > input.rawHistoryPrefixMessageCount
    || retainedMessageRefs.some((ref) => (
      (ref.historySequence === input.prefixEndSequence && ref.messageId !== prefixEndMessageId)
      || (ref.messageId === prefixEndMessageId && ref.historySequence !== input.prefixEndSequence)
    ))
  ) {
    throw new Error('Retained message references do not match the prefix anchor.')
  }
  const retainedMessageContentOverrides = normalizeRetainedMessageContentOverrides(
    input.retainedMessageContentOverrides ?? [],
    retainedMessageRefs,
  )
  const unsummarizedPrefixRefs = normalizeRetainedMessageRefs(
    input.unsummarizedPrefixRefs ?? [],
    input.prefixEndSequence,
  )
  if (
    unsummarizedPrefixRefs.length > retainedMessageRefs.length
    || unsummarizedPrefixRefs.some((ref, position) => (
      referencedMessageKey(retainedMessageRefs[position]!) !== referencedMessageKey(ref)
    ))
  ) {
    throw new Error('Unsummarized prefix messages must be the initial retained messages.')
  }
  const unsummarizedPrefixKeys = new Set(unsummarizedPrefixRefs.map(referencedMessageKey))
  const exactRetainedMessageRefs = normalizeRetainedMessageRefs(
    input.exactRetainedMessageRefs ?? [],
    input.prefixEndSequence,
  )
  const retainedKeys = new Set(retainedMessageRefs.map(referencedMessageKey))
  if (exactRetainedMessageRefs.some((ref) => {
    const key = referencedMessageKey(ref)
    return !retainedKeys.has(key) || unsummarizedPrefixKeys.has(key)
  })) {
    throw new Error('Exact-retained image messages must be distinct retained rows.')
  }
  const exactRetainedKeys = new Set(exactRetainedMessageRefs.map(referencedMessageKey))
  if (retainedMessageContentOverrides.some((override) => (
    unsummarizedPrefixKeys.has(referencedMessageKey(override))
  ))) {
    throw new Error('Unsummarized prefix messages cannot have content overrides.')
  }
  if (retainedMessageContentOverrides.some((override) => (
    exactRetainedKeys.has(referencedMessageKey(override))
  ))) {
    throw new Error('Exact-retained image messages cannot have content overrides.')
  }
  return {
    kind: 'history-replacement',
    sourceHistoryRevision: input.sourceHistoryRevision,
    prefixEndSequence: input.prefixEndSequence,
    prefixEndMessageId,
    rawHistoryPrefixMessageCount: input.rawHistoryPrefixMessageCount,
    retainedTailMessageCount: input.retainedTailMessageCount,
    projectionKey,
    ...(retainedMessageRefs.length ? { retainedMessageRefs } : {}),
    ...(unsummarizedPrefixRefs.length ? { unsummarizedPrefixRefs } : {}),
    ...(exactRetainedMessageRefs.length ? { exactRetainedMessageRefs } : {}),
    ...(retainedMessageContentOverrides.length ? { retainedMessageContentOverrides } : {}),
    ...(parentSegmentId ? { parentSegmentId } : {}),
  }
}

export function createContextCompactionReplacementCheckpointForActiveWorkset(input: {
  sourceHistoryRevision: number
  projectionKey: string
  rawHistoryMessageCount: number
  activeWorksetStartIndex: number
  pinnedActiveMessageIndexes: readonly number[]
  unsummarizedPrefixMessageCount?: number
  exactRetainedActiveMessageIndexes?: readonly number[]
  retainedActiveMessageContentOverrides?: readonly { messageIndex: number; content: string }[]
  activeMessageRefs: readonly (ContextCompactionMessageRef | null)[]
  priorReplacement?: ResolvedContextCompactionReplacement | null
}): ContextCompactionReplacementCheckpoint {
  if (
    !Number.isSafeInteger(input.rawHistoryMessageCount)
    || input.rawHistoryMessageCount <= 0
    || !Number.isSafeInteger(input.activeWorksetStartIndex)
    || input.activeWorksetStartIndex < 0
    || input.activeWorksetStartIndex > input.activeMessageRefs.length
  ) {
    throw new Error('Invalid active workset boundary for a context checkpoint.')
  }
  const unsummarizedPrefixMessageCount = normalizeUnsummarizedPrefixMessageCount(
    input.unsummarizedPrefixMessageCount,
    input.activeWorksetStartIndex,
  )
  const priorCheckpoint = input.priorReplacement?.segment.replacementCheckpoint
  const projectionKey = input.projectionKey.trim()
  if (
    priorCheckpoint
    && (
      input.sourceHistoryRevision < priorCheckpoint.sourceHistoryRevision
      || priorCheckpoint.projectionKey !== projectionKey
    )
  ) {
    throw new Error('The prior checkpoint belongs to a different history snapshot or projection.')
  }
  const normalizedRefs = input.activeMessageRefs.map((ref) => (
    ref ? normalizeContextCompactionMessageRef(ref) : null
  ))
  const seenIds = new Set<string>()
  const seenSequences = new Set<number>()
  let previousActiveSequence = -1
  for (const ref of normalizedRefs) {
    if (!ref) continue
    if (
      seenIds.has(ref.messageId)
      || seenSequences.has(ref.historySequence)
      || ref.historySequence <= previousActiveSequence
    ) {
      throw new Error('Active context contains duplicate stable message references.')
    }
    previousActiveSequence = ref.historySequence
    seenIds.add(ref.messageId)
    seenSequences.add(ref.historySequence)
  }
  const expectedRawHistoryMessageCount = (
    priorCheckpoint?.rawHistoryPrefixMessageCount ?? 0
  ) + normalizedRefs.filter((ref) => Boolean(
    ref && (!priorCheckpoint || ref.historySequence > priorCheckpoint.prefixEndSequence),
  )).length
  if (input.rawHistoryMessageCount !== expectedRawHistoryMessageCount) {
    throw new Error('The active references do not cover the declared raw history snapshot.')
  }

  const priorPrefixEndRef = priorCheckpoint
    ? {
        messageId: priorCheckpoint.prefixEndMessageId,
        historySequence: priorCheckpoint.prefixEndSequence,
      }
    : null
  const newlySummarizedRefs = normalizedRefs
    .slice(0, input.activeWorksetStartIndex)
    .filter((ref): ref is ContextCompactionMessageRef => Boolean(
      ref && (!priorCheckpoint || ref.historySequence > priorCheckpoint.prefixEndSequence),
    ))
  const prefixEndRef = [priorPrefixEndRef, ...newlySummarizedRefs]
    .filter((ref): ref is ContextCompactionMessageRef => Boolean(ref))
    .sort((left, right) => right.historySequence - left.historySequence)[0]
  if (!prefixEndRef) {
    throw new Error('A context checkpoint must replace at least one referenced message.')
  }
  const rawHistoryPrefixMessageCount = (
    priorCheckpoint?.rawHistoryPrefixMessageCount ?? 0
  ) + newlySummarizedRefs.length
  if (rawHistoryPrefixMessageCount > input.rawHistoryMessageCount) {
    throw new Error('The context checkpoint prefix exceeds the raw history snapshot.')
  }

  if (input.pinnedActiveMessageIndexes.some((index) => (
    !Number.isSafeInteger(index)
    || index < 0
    || index >= normalizedRefs.length
    || !normalizedRefs[index]
  ))) {
    throw new Error('Pinned context messages require stable message references.')
  }
  const unsummarizedActiveIndexes = Array.from(
    { length: unsummarizedPrefixMessageCount },
    (_, index) => index,
  )
  if (unsummarizedActiveIndexes.some((index) => !normalizedRefs[index])) {
    throw new Error('Unsummarized prefix messages require stable references.')
  }
  const exactRetainedActiveMessageIndexes = [...(input.exactRetainedActiveMessageIndexes ?? [])]
  if (
    new Set(exactRetainedActiveMessageIndexes).size !== exactRetainedActiveMessageIndexes.length
    || exactRetainedActiveMessageIndexes.some((index) => (
      !Number.isSafeInteger(index)
      || index < unsummarizedPrefixMessageCount
      || index >= input.activeWorksetStartIndex
      || !normalizedRefs[index]
    ))
  ) {
    throw new Error('Exact-retained image messages require distinct stable source references.')
  }
  const retainedActiveIndexes = new Set([
    ...input.pinnedActiveMessageIndexes,
    ...unsummarizedActiveIndexes,
    ...exactRetainedActiveMessageIndexes,
  ])
  for (let index = input.activeWorksetStartIndex; index < normalizedRefs.length; index += 1) {
    const ref = normalizedRefs[index]
    if (ref && ref.historySequence <= prefixEndRef.historySequence) {
      retainedActiveIndexes.add(index)
    }
  }
  const retainedMessageRefs = [...retainedActiveIndexes]
    .map((index) => normalizedRefs[index])
    .filter((ref): ref is ContextCompactionMessageRef => Boolean(
      ref && ref.historySequence <= prefixEndRef.historySequence,
    ))
  const priorExactRetainedKeys = new Set(
    (priorCheckpoint?.exactRetainedMessageRefs ?? []).map(referencedMessageKey),
  )
  if (retainedMessageRefs.some((ref) => priorExactRetainedKeys.has(referencedMessageKey(ref)))) {
    // Exact media is a one-checkpoint continuity bridge. Carrying its stable DB
    // reference into another checkpoint would let history repair rehydrate old
    // attachment bytes after the replacement had ostensibly removed them.
    throw new Error('Prior exact-retained media cannot cross a chained checkpoint.')
  }

  const retainedKeys = new Set(retainedMessageRefs.map(referencedMessageKey))
  const unsummarizedPrefixRefs = unsummarizedActiveIndexes
    .map((index) => normalizedRefs[index])
    .filter((ref): ref is ContextCompactionMessageRef => Boolean(ref))
  const unsummarizedPrefixKeys = new Set(unsummarizedPrefixRefs.map(referencedMessageKey))
  const exactRetainedMessageRefs = exactRetainedActiveMessageIndexes
    .map((index) => normalizedRefs[index])
    .filter((ref): ref is ContextCompactionMessageRef => Boolean(ref))
  const exactRetainedKeys = new Set(exactRetainedMessageRefs.map(referencedMessageKey))
  const retainedMessageContentOverridesByKey = new Map<string, ContextCompactionMessageRef & { content: string }>()
  for (const priorOverride of priorCheckpoint?.retainedMessageContentOverrides ?? []) {
    if (
      retainedKeys.has(referencedMessageKey(priorOverride))
      && !unsummarizedPrefixKeys.has(referencedMessageKey(priorOverride))
      && !exactRetainedKeys.has(referencedMessageKey(priorOverride))
    ) {
      retainedMessageContentOverridesByKey.set(referencedMessageKey(priorOverride), priorOverride)
    }
  }
  for (const override of input.retainedActiveMessageContentOverrides ?? []) {
    if (
      !Number.isSafeInteger(override.messageIndex)
      || override.messageIndex < 0
      || override.messageIndex >= normalizedRefs.length
      || typeof override.content !== 'string'
      || !override.content.trim()
    ) {
      throw new Error('Invalid retained active-message content override.')
    }
    const ref = normalizedRefs[override.messageIndex]
    if (!ref || !retainedKeys.has(referencedMessageKey(ref))) {
      throw new Error('Retained active-message content override is not pinned in the replaced prefix.')
    }
    if (unsummarizedPrefixKeys.has(referencedMessageKey(ref))) {
      throw new Error('Unsummarized prefix messages cannot have content overrides.')
    }
    if (exactRetainedKeys.has(referencedMessageKey(ref))) {
      throw new Error('Exact-retained image messages cannot have content overrides.')
    }
    retainedMessageContentOverridesByKey.set(referencedMessageKey(ref), {
      ...ref,
      content: override.content,
    })
  }

  return createContextCompactionReplacementCheckpoint({
    sourceHistoryRevision: input.sourceHistoryRevision,
    prefixEndSequence: prefixEndRef.historySequence,
    prefixEndMessageId: prefixEndRef.messageId,
    rawHistoryPrefixMessageCount,
    retainedTailMessageCount: input.rawHistoryMessageCount - rawHistoryPrefixMessageCount,
    projectionKey,
    retainedMessageRefs,
    unsummarizedPrefixRefs,
    exactRetainedMessageRefs,
    retainedMessageContentOverrides: [...retainedMessageContentOverridesByKey.values()],
    // A fully observed replacement is independently bound by stable DB refs.
    // Only a prefix that the summary model did not observe needs the prior
    // working-history checkpoint to prove what occupied those active slots.
    parentSegmentId: unsummarizedPrefixMessageCount > 0
      ? input.priorReplacement?.segment.id
      : undefined,
  })
}

export function createContextCompactionReplacementCheckpointForWorkingHistory(input: {
  rawMessages: readonly RuntimePromptMessage[]
  sourceHistoryRevision: number
  projectionKey: string
  activeWorksetStartIndex: number
  pinnedActiveMessageIndexes: readonly number[]
  unsummarizedPrefixMessageCount?: number
  exactRetainedActiveMessageIndexes?: readonly number[]
  retainedActiveMessageContentOverrides?: readonly { messageIndex: number; content: string }[]
  activeMessageRefs: readonly (ContextCompactionMessageRef | null)[]
  priorReplacement?: ResolvedContextCompactionReplacement | null
}): ContextCompactionReplacementCheckpoint {
  const priorCheckpoint = input.priorReplacement?.segment.replacementCheckpoint
  if (input.activeMessageRefs.length !== input.rawMessages.length) {
    throw new Error('Working-history messages and stable references are misaligned.')
  }
  if (input.activeMessageRefs.length === 0) {
    throw new Error('A checkpoint requires stable message references.')
  }
  return createContextCompactionReplacementCheckpointForActiveWorkset({
    sourceHistoryRevision: input.sourceHistoryRevision,
    projectionKey: input.projectionKey,
    rawHistoryMessageCount: (
      priorCheckpoint?.rawHistoryPrefixMessageCount ?? 0
    ) + input.activeMessageRefs.filter((ref) => Boolean(
      ref
      && (
        !priorCheckpoint
        || ref.historySequence > priorCheckpoint.prefixEndSequence
      )
    )).length,
    activeWorksetStartIndex: input.activeWorksetStartIndex,
    pinnedActiveMessageIndexes: input.pinnedActiveMessageIndexes,
    unsummarizedPrefixMessageCount: input.unsummarizedPrefixMessageCount,
    exactRetainedActiveMessageIndexes: input.exactRetainedActiveMessageIndexes,
    retainedActiveMessageContentOverrides: input.retainedActiveMessageContentOverrides,
    activeMessageRefs: input.activeMessageRefs,
    priorReplacement: input.priorReplacement,
  })
}

function referencedMessageKey(ref: ContextCompactionMessageRef): string {
  return `${ref.historySequence}\u001f${ref.messageId}`
}

function parseLoadedReferencedMessages(
  values: readonly ContextCompactionReferencedMessage[],
): ContextCompactionReferencedMessage[] | null {
  const parsed: ContextCompactionReferencedMessage[] = []
  const messageIds = new Set<string>()
  const historySequences = new Set<number>()
  try {
    for (const value of values) {
      const ref = normalizeContextCompactionMessageRef(value.ref)
      if (messageIds.has(ref.messageId) || historySequences.has(ref.historySequence)) return null
      messageIds.add(ref.messageId)
      historySequences.add(ref.historySequence)
      parsed.push({ ref, message: value.message })
    }
  } catch {
    return null
  }
  return parsed
}

/**
 * Rehydrates one checkpoint from its explicitly retained messages and the
 * already-loaded suffix. Durable storage owns the snapshot/CAS decision; this
 * pure function only validates that the supplied snapshot matches the
 * checkpoint contract and builds the Provider-neutral working history. The
 * current revision may be newer after append-only writes; non-append mutation
 * must invalidate the durable checkpoint head before this function is called.
 */
export function resolveContextCompactionReplacement(input: {
  segment: ContextCompactionSegment
  sessionId: string
  sourceHistoryRevision: number
  projectionKey: string
  /** Independently rebuilt from the parent checkpoint or canonical DB history. */
  sourceWorkingHistoryPrefixRefs?: readonly ContextCompactionMessageRef[]
  retainedMessages?: readonly ContextCompactionReferencedMessage[]
  tailMessages: readonly ContextCompactionReferencedMessage[]
}): ResolvedContextCompactionReplacement | null {
  const checkpoint = input.segment.replacementCheckpoint
  if (
    input.segment.sessionId !== input.sessionId
    || !checkpoint
    || checkpoint.kind !== 'history-replacement'
    || !isContextCompactionReplacementUsable(input.segment)
    || !Number.isSafeInteger(input.sourceHistoryRevision)
    || input.sourceHistoryRevision < checkpoint.sourceHistoryRevision
    || checkpoint.projectionKey !== input.projectionKey.trim()
  ) {
    return null
  }
  const retainedMessages = parseLoadedReferencedMessages(input.retainedMessages ?? [])
  const tailMessages = parseLoadedReferencedMessages(input.tailMessages)
  if (!retainedMessages || !tailMessages) return null

  const retainedByRef = new Map(
    retainedMessages.map((item) => [referencedMessageKey(item.ref), item] as const),
  )
  const expectedRetainedRefs = checkpoint.retainedMessageRefs ?? []
  if (retainedByRef.size !== expectedRetainedRefs.length) return null
  const orderedRetained = expectedRetainedRefs.map((ref) => retainedByRef.get(referencedMessageKey(ref)))
  if (orderedRetained.some((item) => !item)) return null
  const exactRetained = orderedRetained as ContextCompactionReferencedMessage[]
  const expectedUnsummarizedPrefixCount = input.segment.summaryCoverage
    ?.droppedPrefixMessageCount ?? 0
  const unsummarizedPrefixRefs = checkpoint.unsummarizedPrefixRefs ?? []
  const unsummarizedPrefixKeys = new Set(
    unsummarizedPrefixRefs.map(referencedMessageKey),
  )
  const expectedExactRetainedCount = input.segment.summaryCoverage
    ?.exactRetainedMessageIndexes?.length ?? 0
  const exactRetainedMessageRefs = checkpoint.exactRetainedMessageRefs ?? []
  const exactRetainedKeys = new Set(exactRetainedMessageRefs.map(referencedMessageKey))
  const expectedUnsummarizedPrefixRefs = expectedRetainedRefs.slice(
    0,
    expectedUnsummarizedPrefixCount,
  )
  let sourceWorkingHistoryPrefixRefs: ContextCompactionMessageRef[] = []
  try {
    sourceWorkingHistoryPrefixRefs = (input.sourceWorkingHistoryPrefixRefs ?? [])
      .map(normalizeContextCompactionMessageRef)
  } catch {
    return null
  }
  if (
    unsummarizedPrefixRefs.length !== expectedUnsummarizedPrefixCount
    || expectedUnsummarizedPrefixRefs.length !== expectedUnsummarizedPrefixCount
    || sourceWorkingHistoryPrefixRefs.length !== expectedUnsummarizedPrefixCount
    || unsummarizedPrefixRefs.some((ref, position) => (
      referencedMessageKey(expectedUnsummarizedPrefixRefs[position]!)
        !== referencedMessageKey(ref)
      || referencedMessageKey(sourceWorkingHistoryPrefixRefs[position]!)
        !== referencedMessageKey(ref)
    ))
  ) return null
  if (
    exactRetainedMessageRefs.length !== expectedExactRetainedCount
    || exactRetainedKeys.size !== exactRetainedMessageRefs.length
    || exactRetainedMessageRefs.some((ref) => {
      const key = referencedMessageKey(ref)
      const retained = retainedByRef.get(key)
      return !retained
        || !retained.message.images?.length
        || unsummarizedPrefixKeys.has(key)
    })
  ) return null
  // Stable DB refs are the authority. A non-user row can only survive beside
  // the summary when this checkpoint names that exact row as model-unobserved.
  if (exactRetained.some((item) => (
    !unsummarizedPrefixKeys.has(referencedMessageKey(item.ref))
    && !exactRetainedKeys.has(referencedMessageKey(item.ref))
    && !isRetainableUserMessage(item.message)
  ))) return null
  const contentOverrideByRef = new Map(
    (checkpoint.retainedMessageContentOverrides ?? []).map((override) => [
      referencedMessageKey(override),
      override.content,
    ] as const),
  )
  if ([...unsummarizedPrefixKeys].some((key) => contentOverrideByRef.has(key))) return null
  if ([...exactRetainedKeys].some((key) => contentOverrideByRef.has(key))) return null
  if (exactRetained.some((item) => (
    contentOverrideByRef.has(referencedMessageKey(item.ref))
    && item.message.role !== 'user'
  ))) return null
  const projectedRetained = exactRetained.map((item) => {
    const content = contentOverrideByRef.get(referencedMessageKey(item.ref))
    return content === undefined
      ? item
      : { ...item, message: { ...item.message, content } }
  })

  const allMessageIds = new Set(exactRetained.map((item) => item.ref.messageId))
  const allHistorySequences = new Set(exactRetained.map((item) => item.ref.historySequence))
  let previousTailSequence = checkpoint.prefixEndSequence
  for (const item of tailMessages) {
    if (
      item.ref.historySequence <= previousTailSequence
      || allMessageIds.has(item.ref.messageId)
      || allHistorySequences.has(item.ref.historySequence)
    ) {
      return null
    }
    previousTailSequence = item.ref.historySequence
    allMessageIds.add(item.ref.messageId)
    allHistorySequences.add(item.ref.historySequence)
  }
  if (tailMessages.length < checkpoint.retainedTailMessageCount) return null

  return {
    segment: input.segment,
    rawHistoryPrefixMessageCount: checkpoint.rawHistoryPrefixMessageCount,
    rawHistoryMessageCount: checkpoint.rawHistoryPrefixMessageCount + tailMessages.length,
    sourceHistoryRevision: input.sourceHistoryRevision,
    prefixEndSequence: checkpoint.prefixEndSequence,
    prefixEndMessageId: checkpoint.prefixEndMessageId,
    projectionKey: checkpoint.projectionKey,
    activeMessageRefs: [
      ...exactRetained.map((item) => item.ref),
      null,
      ...tailMessages.map((item) => item.ref),
    ],
    messages: [
      ...projectedRetained.map((item) => item.message),
      {
        role: 'user',
        content: buildRuntimeCompactionHistorySynopsis(input.segment),
      },
      ...tailMessages.map((item) => item.message),
    ],
  }
}

/**
 * Rebinds a resolved checkpoint to the request-local active history after
 * dispatch appends its current user overlay. The durable checkpoint remains
 * the same; only its current suffix view and raw stable-message count advance.
 */
export function bindContextCompactionReplacementToActiveHistory(input: {
  replacement: ResolvedContextCompactionReplacement
  activeMessages: readonly RuntimePromptMessage[]
  activeMessageRefs: readonly (ContextCompactionMessageRef | null)[]
}): ResolvedContextCompactionReplacement | null {
  const checkpoint = input.replacement.segment.replacementCheckpoint
  const replacementRefs = input.replacement.activeMessageRefs
  if (
    !checkpoint
    || checkpoint.kind !== 'history-replacement'
    || !replacementRefs
    || input.activeMessages.length !== input.activeMessageRefs.length
    || input.activeMessages.length < input.replacement.messages.length
    || replacementRefs.length !== input.replacement.messages.length
    || fingerprintContextCompactionHistory(
      input.activeMessages.slice(0, input.replacement.messages.length),
    ) !== fingerprintContextCompactionHistory(input.replacement.messages)
  ) {
    return null
  }

  let normalizedRefs: Array<ContextCompactionMessageRef | null>
  try {
    normalizedRefs = input.activeMessageRefs.map((ref) => (
      ref ? normalizeContextCompactionMessageRef(ref) : null
    ))
  } catch {
    return null
  }
  for (let index = 0; index < replacementRefs.length; index += 1) {
    const expected = replacementRefs[index]
    const actual = normalizedRefs[index]
    if (
      (expected === null) !== (actual === null)
      || (
        expected
        && actual
        && (
          expected.messageId !== actual.messageId
          || expected.historySequence !== actual.historySequence
        )
      )
    ) {
      return null
    }
  }

  const messageIds = new Set<string>()
  const historySequences = new Set<number>()
  let previousHistorySequence = -1
  for (const [index, ref] of normalizedRefs.entries()) {
    if (!ref) continue
    if (
      messageIds.has(ref.messageId)
      || historySequences.has(ref.historySequence)
      || ref.historySequence <= previousHistorySequence
      || (
        index >= replacementRefs.length
        && ref.historySequence <= checkpoint.prefixEndSequence
      )
    ) {
      return null
    }
    messageIds.add(ref.messageId)
    historySequences.add(ref.historySequence)
    previousHistorySequence = ref.historySequence
  }

  return {
    ...input.replacement,
    rawHistoryMessageCount: checkpoint.rawHistoryPrefixMessageCount
      + normalizedRefs.filter((ref) => Boolean(
        ref && ref.historySequence > checkpoint.prefixEndSequence,
      )).length,
    activeMessageRefs: normalizedRefs,
    messages: [...input.activeMessages],
  }
}
