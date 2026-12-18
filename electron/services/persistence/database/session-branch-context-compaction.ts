// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import {
  CONTEXT_COMPACTION_PROJECTION_KEY,
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
} from './context-compaction-schema'

type JsonRecord = Record<string, unknown>

type PortableMessageRef = {
  readonly messageId: string
  readonly historySequence: number
}

type PortableContentOverride = PortableMessageRef & {
  readonly content: string
}

type PortableCheckpoint = {
  readonly raw: JsonRecord
  readonly sourceHistoryRevision: number
  readonly prefixEndSequence: number
  readonly prefixEndMessageId: string
  readonly rawHistoryPrefixMessageCount: number
  readonly retainedTailMessageCount: number
  readonly projectionKey: string
  readonly retainedMessageRefs: readonly PortableMessageRef[]
  readonly retainedMessageContentOverrides: readonly PortableContentOverride[]
  readonly parentSegmentId?: string
}

type PortableCheckpointSegment = {
  readonly raw: JsonRecord
  readonly id: string
  readonly sessionId: string
  readonly parentSessionId?: string
  readonly rootSessionId?: string
  readonly droppedPrefixMessageCount: number
  readonly checkpoint: PortableCheckpoint
}

type StoredCheckpointRow = {
  sessionId: string
  segmentId: string
  parentSegmentId: string | null
  serialized: string
  segmentBytes: number
  createdAt: number
  updatedAt: number
  checkpointKind: string
  prefixEndSequence: number | null
  prefixEndMessageId: string | null
  sourceHistoryRevision: number | null
  projectionKey: string | null
}

type ParsedCheckpointRow = {
  readonly row: StoredCheckpointRow
  readonly segment: PortableCheckpointSegment
  readonly checkpoint: PortableCheckpoint
}

export interface SessionBranchContextCompactionRebindResult {
  readonly activeSegmentId?: string
  readonly clonedSegmentIds: readonly string[]
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function parseMessageRefs(
  value: unknown,
  prefixEndSequence: number,
  prefixEndMessageId: string,
): PortableMessageRef[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const refs: PortableMessageRef[] = []
  const messageIds = new Set<string>()
  const sequences = new Set<number>()
  for (const candidate of value) {
    if (!isRecord(candidate)) return null
    const messageId = nonEmptyString(candidate.messageId)
    const historySequence = candidate.historySequence
    if (
      !messageId
      || !Number.isSafeInteger(historySequence)
      || Number(historySequence) < 1
      || Number(historySequence) > prefixEndSequence
      || (historySequence === prefixEndSequence && messageId !== prefixEndMessageId)
      || (messageId === prefixEndMessageId && historySequence !== prefixEndSequence)
      || messageIds.has(messageId)
      || sequences.has(Number(historySequence))
      || Number(historySequence) <= (refs.at(-1)?.historySequence ?? 0)
    ) {
      return null
    }
    messageIds.add(messageId)
    sequences.add(Number(historySequence))
    refs.push({ messageId, historySequence: Number(historySequence) })
  }
  return refs
}

function referencedKey(ref: PortableMessageRef): string {
  return `${ref.historySequence}\u001f${ref.messageId}`
}

function parseRefSubset(
  value: unknown,
  retainedKeys: ReadonlySet<string>,
): PortableMessageRef[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const refs: PortableMessageRef[] = []
  const keys = new Set<string>()
  for (const candidate of value) {
    if (!isRecord(candidate)) return null
    const messageId = nonEmptyString(candidate.messageId)
    const historySequence = candidate.historySequence
    if (!messageId || !Number.isSafeInteger(historySequence) || Number(historySequence) < 1) {
      return null
    }
    const ref = { messageId, historySequence: Number(historySequence) }
    const key = referencedKey(ref)
    if (
      !retainedKeys.has(key)
      || keys.has(key)
      || ref.historySequence <= (refs.at(-1)?.historySequence ?? 0)
    ) {
      return null
    }
    keys.add(key)
    refs.push(ref)
  }
  return refs
}

function parseSummaryCoverage(raw: unknown): {
  droppedPrefixMessageCount: number
  exactRetainedMessageCount: number
} | null {
  if (raw === undefined) {
    return { droppedPrefixMessageCount: 0, exactRetainedMessageCount: 0 }
  }
  if (!isRecord(raw)) return null
  const sourceMessageCount = raw.sourceMessageCount
  const summarizedStartIndex = raw.summarizedStartIndex
  const summarizedEndIndexExclusive = raw.summarizedEndIndexExclusive
  const summarizedMessageCount = raw.summarizedMessageCount
  const droppedPrefixMessageCount = raw.droppedPrefixMessageCount
  if (
    !isSafeNonNegativeInteger(sourceMessageCount)
    || !isSafeNonNegativeInteger(summarizedStartIndex)
    || !isSafeNonNegativeInteger(summarizedEndIndexExclusive)
    || !isSafeNonNegativeInteger(summarizedMessageCount)
    || !isSafeNonNegativeInteger(droppedPrefixMessageCount)
    || summarizedStartIndex !== droppedPrefixMessageCount
    || summarizedEndIndexExclusive !== sourceMessageCount
    || summarizedMessageCount !== summarizedEndIndexExclusive - summarizedStartIndex
    || summarizedMessageCount <= 0
  ) {
    return null
  }
  const exactIndexes = raw.exactRetainedMessageIndexes
  if (exactIndexes !== undefined && (
    !Array.isArray(exactIndexes)
    || exactIndexes.some((value) => !isSafeNonNegativeInteger(value))
    || new Set(exactIndexes).size !== exactIndexes.length
    || exactIndexes.some((value, index) => (
      Number(value) < summarizedStartIndex
      || Number(value) >= summarizedEndIndexExclusive
      || (index > 0 && Number(value) <= Number(exactIndexes[index - 1]))
    ))
  )) {
    return null
  }
  return {
    droppedPrefixMessageCount,
    exactRetainedMessageCount: Array.isArray(exactIndexes) ? exactIndexes.length : 0,
  }
}

function parsePortableCheckpointSegment(
  raw: unknown,
  expectedSessionId: string,
): PortableCheckpointSegment | null {
  if (!isRecord(raw)) return null
  const id = nonEmptyString(raw.id)
  const sessionId = nonEmptyString(raw.sessionId)
  const qualityStatus = isRecord(raw.quality) ? nonEmptyString(raw.quality.status) : undefined
  const coverage = parseSummaryCoverage(raw.summaryCoverage)
  const checkpointRaw = raw.replacementCheckpoint
  if (
    raw.version !== 1
    || !id
    || sessionId !== expectedSessionId
    || !nonEmptyString(raw.channel)
    || !nonEmptyString(raw.trigger)
    || !nonEmptyString(raw.scope)
    || !nonEmptyString(raw.createdAt)
    || !nonEmptyString(raw.createdBy)
    || !nonEmptyString(raw.summary)
    || qualityStatus === 'rejected'
    || qualityStatus === 'superseded'
    || !coverage
    || !isRecord(checkpointRaw)
    || checkpointRaw.kind !== 'history-replacement'
  ) {
    return null
  }
  const sourceHistoryRevision = checkpointRaw.sourceHistoryRevision
  const prefixEndSequence = checkpointRaw.prefixEndSequence
  const prefixEndMessageId = nonEmptyString(checkpointRaw.prefixEndMessageId)
  const rawHistoryPrefixMessageCount = checkpointRaw.rawHistoryPrefixMessageCount
  const retainedTailMessageCount = checkpointRaw.retainedTailMessageCount
  const projectionKey = nonEmptyString(checkpointRaw.projectionKey)
  if (
    !isSafeNonNegativeInteger(sourceHistoryRevision)
    || !isSafeNonNegativeInteger(prefixEndSequence)
    || !prefixEndMessageId
    || !Number.isSafeInteger(rawHistoryPrefixMessageCount)
    || Number(rawHistoryPrefixMessageCount) <= 0
    || !isSafeNonNegativeInteger(retainedTailMessageCount)
    || !projectionKey
  ) {
    return null
  }
  const retainedMessageRefs = parseMessageRefs(
    checkpointRaw.retainedMessageRefs,
    prefixEndSequence,
    prefixEndMessageId,
  )
  if (!retainedMessageRefs || retainedMessageRefs.length > Number(rawHistoryPrefixMessageCount)) {
    return null
  }
  const retainedKeys = new Set(retainedMessageRefs.map(referencedKey))
  const unsummarizedRefs = parseRefSubset(checkpointRaw.unsummarizedPrefixRefs, retainedKeys)
  const exactRefs = parseRefSubset(checkpointRaw.exactRetainedMessageRefs, retainedKeys)
  if (!unsummarizedRefs || !exactRefs) return null
  const unsummarizedKeys = new Set(unsummarizedRefs.map(referencedKey))
  const exactKeys = new Set(exactRefs.map(referencedKey))
  if (
    unsummarizedRefs.length !== coverage.droppedPrefixMessageCount
    || exactRefs.length !== coverage.exactRetainedMessageCount
    || exactRefs.some((ref) => unsummarizedKeys.has(referencedKey(ref)))
  ) {
    return null
  }
  const overrides = checkpointRaw.retainedMessageContentOverrides
  const retainedMessageContentOverrides: PortableContentOverride[] = []
  if (overrides !== undefined) {
    if (!Array.isArray(overrides)) return null
    const overrideKeys = new Set<string>()
    for (const override of overrides) {
      if (!isRecord(override)) return null
      const content = typeof override.content === 'string' && override.content.trim()
        ? override.content
        : undefined
      if (!content) return null
      const messageId = nonEmptyString(override.messageId)
      const historySequence = override.historySequence
      if (!messageId || !Number.isSafeInteger(historySequence)) return null
      const key = referencedKey({ messageId, historySequence: Number(historySequence) })
      if (
        !retainedKeys.has(key)
        || unsummarizedKeys.has(key)
        || exactKeys.has(key)
        || overrideKeys.has(key)
      ) {
        return null
      }
      overrideKeys.add(key)
      retainedMessageContentOverrides.push({
        messageId,
        historySequence: Number(historySequence),
        content,
      })
    }
  }
  const parentSegmentId = nonEmptyString(checkpointRaw.parentSegmentId)
  if (parentSegmentId === id) return null
  const checkpoint: PortableCheckpoint = {
    raw: checkpointRaw,
    sourceHistoryRevision,
    prefixEndSequence,
    prefixEndMessageId,
    rawHistoryPrefixMessageCount: Number(rawHistoryPrefixMessageCount),
    retainedTailMessageCount,
    projectionKey,
    retainedMessageRefs,
    retainedMessageContentOverrides,
    ...(parentSegmentId ? { parentSegmentId } : {}),
  }
  return {
    raw,
    id,
    sessionId,
    ...(nonEmptyString(raw.parentSessionId) ? { parentSessionId: nonEmptyString(raw.parentSessionId) } : {}),
    ...(nonEmptyString(raw.rootSessionId) ? { rootSessionId: nonEmptyString(raw.rootSessionId) } : {}),
    droppedPrefixMessageCount: coverage.droppedPrefixMessageCount,
    checkpoint,
  }
}

function requiredParentSegmentId(segment: PortableCheckpointSegment): string | undefined {
  return segment.droppedPrefixMessageCount > 0
    ? segment.checkpoint.parentSegmentId
    : undefined
}

function parseStoredCheckpointRow(
  sourceSessionId: string,
  row: StoredCheckpointRow,
): ParsedCheckpointRow | null {
  const actualBytes = typeof row.serialized === 'string'
    ? Buffer.byteLength(row.serialized, 'utf8')
    : 0
  if (
    row.sessionId !== sourceSessionId
    || !row.segmentId
    || actualBytes <= 0
    || actualBytes !== row.segmentBytes
    || row.checkpointKind !== 'history-replacement'
  ) {
    return null
  }
  let raw: unknown
  try {
    raw = JSON.parse(row.serialized)
  } catch {
    return null
  }
  const segment = parsePortableCheckpointSegment(raw, sourceSessionId)
  const checkpoint = segment?.checkpoint
  if (
    !segment
    || segment.id !== row.segmentId
    || (checkpoint?.parentSegmentId ?? null) !== row.parentSegmentId
    || checkpoint?.prefixEndSequence !== row.prefixEndSequence
    || checkpoint.prefixEndMessageId !== row.prefixEndMessageId
    || checkpoint.sourceHistoryRevision !== row.sourceHistoryRevision
    || checkpoint.projectionKey !== row.projectionKey
  ) {
    return null
  }
  return { row, segment, checkpoint }
}

function loadParsedSourceCheckpoints(
  database: Database.Database,
  sourceSessionId: string,
): Map<string, ParsedCheckpointRow> {
  const rows = database.prepare(`
    SELECT
      session_id AS sessionId,
      segment_id AS segmentId,
      parent_segment_id AS parentSegmentId,
      segment_json AS serialized,
      segment_bytes AS segmentBytes,
      created_at AS createdAt,
      updated_at AS updatedAt,
      checkpoint_kind AS checkpointKind,
      prefix_end_sequence AS prefixEndSequence,
      prefix_end_message_id AS prefixEndMessageId,
      source_history_revision AS sourceHistoryRevision,
      projection_key AS projectionKey
    FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
    ORDER BY updated_at DESC, created_at DESC, rowid DESC
  `).all(sourceSessionId) as StoredCheckpointRow[]

  const parsed = new Map<string, ParsedCheckpointRow>()
  for (const row of rows) {
    const checkpoint = parseStoredCheckpointRow(sourceSessionId, row)
    if (!checkpoint) {
      continue
    }
    parsed.set(row.segmentId, checkpoint)
  }
  return parsed
}

function historyRevision(database: Database.Database, sessionId: string): number | null {
  const row = database.prepare(`
    SELECT revision
    FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
    WHERE session_id = ?
  `).get(sessionId) as { revision?: unknown } | undefined
  return isSafeNonNegativeInteger(row?.revision) ? row.revision : null
}

function messageRefExists(
  database: Database.Database,
  sessionId: string,
  ref: PortableMessageRef,
): boolean {
  const row = database.prepare(`
    SELECT history_sequence AS historySequence
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, ref.messageId) as { historySequence?: unknown } | undefined
  return row?.historySequence === ref.historySequence
}

function targetPortableUserContent(
  database: Database.Database,
  sessionId: string,
  ref: PortableMessageRef,
): string | null {
  const row = database.prepare(`
    SELECT
      messages.role,
      messages.content,
      projections.provider_content AS providerContent
    FROM messages
    LEFT JOIN ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} AS projections
      ON projections.session_id = messages.session_id
      AND projections.message_id = messages.id
      AND projections.history_sequence = messages.history_sequence
    WHERE messages.session_id = ?
      AND messages.id = ?
      AND messages.history_sequence = ?
  `).get(
    sessionId,
    ref.messageId,
    ref.historySequence,
  ) as { role?: unknown; content?: unknown; providerContent?: unknown } | undefined
  if (row?.role !== 'user' || typeof row.content !== 'string') return null
  return typeof row.providerContent === 'string' ? row.providerContent : row.content
}

function branchTailMessageCount(input: Readonly<{
  database: Database.Database
  targetSessionId: string
  prefixEndSequence: number
  boundaryHistorySequence: number
}>): number | null {
  const row = input.database.prepare(`
    SELECT COUNT(*) AS count
    FROM messages
    WHERE session_id = ?
      AND history_sequence > ?
      AND history_sequence <= ?
  `).get(
    input.targetSessionId,
    input.prefixEndSequence,
    input.boundaryHistorySequence,
  ) as { count?: unknown }
  return isSafeNonNegativeInteger(row.count) ? row.count : null
}

function rebindPortableContentOverrides(input: Readonly<{
  database: Database.Database
  targetSessionId: string
  checkpoint: PortableCheckpoint
}>): PortableContentOverride[] | null {
  for (const sourceOverride of input.checkpoint.retainedMessageContentOverrides) {
    const targetContent = targetPortableUserContent(
      input.database,
      input.targetSessionId,
      sourceOverride,
    )
    if (targetContent === null || !targetContent.trim()) return null
  }
  // Target session user messages and their summary-safe portable projections are
  // already copied intact into `messages` / `main_provider_user_content_projections`
  // without source-only hydration, so do not re-slice them to a token budget.
  return []
}

function checkpointFitsBranch(input: Readonly<{
  database: Database.Database
  sourceSessionId: string
  targetSessionId: string
  boundaryHistorySequence: number
  checkpointRetention: 'through_boundary' | 'before_boundary'
  sourceHistoryRevision: number
  item: ParsedCheckpointRow
}>): boolean {
  const { checkpoint } = input.item
  const exceedsBoundary = input.checkpointRetention === 'before_boundary'
    ? checkpoint.prefixEndSequence >= input.boundaryHistorySequence
    : checkpoint.prefixEndSequence > input.boundaryHistorySequence
  if (
    checkpoint.projectionKey !== CONTEXT_COMPACTION_PROJECTION_KEY
    || checkpoint.sourceHistoryRevision > input.sourceHistoryRevision
    || exceedsBoundary
  ) {
    return false
  }
  const refs = [
    { messageId: checkpoint.prefixEndMessageId, historySequence: checkpoint.prefixEndSequence },
    ...checkpoint.retainedMessageRefs,
  ]
  if (refs.some((ref) => (
    !messageRefExists(input.database, input.sourceSessionId, ref)
    || !messageRefExists(input.database, input.targetSessionId, ref)
  ))) {
    return false
  }
  return branchTailMessageCount({
    database: input.database,
    targetSessionId: input.targetSessionId,
    prefixEndSequence: checkpoint.prefixEndSequence,
    boundaryHistorySequence: input.boundaryHistorySequence,
  }) !== null
}

function resolveRequiredCheckpointChain(input: Readonly<{
  database: Database.Database
  sourceSessionId: string
  targetSessionId: string
  boundaryHistorySequence: number
  checkpointRetention: 'through_boundary' | 'before_boundary'
  sourceHistoryRevision: number
  checkpointsById: ReadonlyMap<string, ParsedCheckpointRow>
  active: ParsedCheckpointRow
}>): ParsedCheckpointRow[] | null {
  const resolved: ParsedCheckpointRow[] = []
  const complete = new Set<string>()
  const visiting = new Set<string>()
  const visit = (item: ParsedCheckpointRow): boolean => {
    if (complete.has(item.segment.id)) return true
    if (visiting.has(item.segment.id) || !checkpointFitsBranch({
      ...input,
      // Parent segments sit strictly earlier than active, so standard <= suffices once active fits.
      checkpointRetention: item === input.active ? input.checkpointRetention : 'through_boundary',
      item,
    })) return false
    visiting.add(item.segment.id)
    const parentId = requiredParentSegmentId(item.segment)
    if (parentId) {
      const parent = input.checkpointsById.get(parentId)
      if (!parent || !visit(parent)) return false
    }
    visiting.delete(item.segment.id)
    complete.add(item.segment.id)
    resolved.push(item)
    return true
  }
  return visit(input.active) ? resolved : null
}

function rebindCheckpointSegment(input: Readonly<{
  database: Database.Database
  item: ParsedCheckpointRow
  sourceSessionId: string
  targetSessionId: string
  targetHistoryRevision: number
  boundaryHistorySequence: number
}>): JsonRecord | null {
  const {
    parentSegmentId: _sourceParentSegmentId,
    retainedMessageContentOverrides: _sourceContentOverrides,
    ...portableCheckpoint
  } = input.item.checkpoint.raw
  const parentSegmentId = requiredParentSegmentId(input.item.segment)
  const retainedTailMessageCount = branchTailMessageCount({
    database: input.database,
    targetSessionId: input.targetSessionId,
    prefixEndSequence: input.item.checkpoint.prefixEndSequence,
    boundaryHistorySequence: input.boundaryHistorySequence,
  })
  if (retainedTailMessageCount === null) return null
  const retainedMessageContentOverrides = rebindPortableContentOverrides({
    database: input.database,
    targetSessionId: input.targetSessionId,
    checkpoint: input.item.checkpoint,
  })
  if (!retainedMessageContentOverrides) return null
  return {
    ...input.item.segment.raw,
    sessionId: input.targetSessionId,
    parentSessionId: input.sourceSessionId,
    rootSessionId: input.item.segment.rootSessionId
      ?? input.item.segment.parentSessionId
      ?? input.sourceSessionId,
    replacementCheckpoint: {
      ...portableCheckpoint,
      sourceHistoryRevision: input.targetHistoryRevision,
      retainedTailMessageCount,
      ...(parentSegmentId ? { parentSegmentId } : {}),
      ...(retainedMessageContentOverrides.length > 0
        ? { retainedMessageContentOverrides }
        : {}),
    },
  }
}

/** Rebinds the newest checkpoint that can still resolve inside a branch boundary. */
export function rebindSessionBranchContextCompaction(input: Readonly<{
  database: Database.Database
  sourceSessionId: string
  targetSessionId: string
  boundaryHistorySequence: number
  targetHistoryRevision: number
  timestamp: number
  checkpointRetention?: 'through_boundary' | 'before_boundary'
}>): SessionBranchContextCompactionRebindResult {
  const checkpointRetention = input.checkpointRetention ?? 'through_boundary'
  const targetRevision = historyRevision(input.database, input.targetSessionId)
  if (
    !isSafeNonNegativeInteger(input.boundaryHistorySequence)
    || !isSafeNonNegativeInteger(input.targetHistoryRevision)
    || targetRevision !== input.targetHistoryRevision
  ) {
    throw new Error('Cannot bind context compaction to a stale branch history snapshot.')
  }
  const sourceRevision = historyRevision(input.database, input.sourceSessionId)
  const checkpointsById = sourceRevision === null
    ? new Map<string, ParsedCheckpointRow>()
    : loadParsedSourceCheckpoints(input.database, input.sourceSessionId)
  const candidates = [...checkpointsById.values()]
    .filter((item) => (
      item.checkpoint.projectionKey === CONTEXT_COMPACTION_PROJECTION_KEY
      && (checkpointRetention === 'before_boundary'
        ? item.checkpoint.prefixEndSequence < input.boundaryHistorySequence
        : item.checkpoint.prefixEndSequence <= input.boundaryHistorySequence)
    ))
    .sort((left, right) => (
      right.checkpoint.prefixEndSequence - left.checkpoint.prefixEndSequence
      || right.row.updatedAt - left.row.updatedAt
      || right.row.createdAt - left.row.createdAt
      || right.segment.id.localeCompare(left.segment.id)
    ))

  let active: ParsedCheckpointRow | undefined
  let chain: ParsedCheckpointRow[] | null = null
  if (sourceRevision !== null) {
    for (const candidate of candidates) {
      const candidateChain = resolveRequiredCheckpointChain({
        database: input.database,
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        boundaryHistorySequence: input.boundaryHistorySequence,
        checkpointRetention,
        sourceHistoryRevision: sourceRevision,
        checkpointsById,
        active: candidate,
      })
      if (candidateChain) {
        active = candidate
        chain = candidateChain
        break
      }
    }
  }

  const serializedChain = (chain ?? []).map((item) => {
    const segment = rebindCheckpointSegment({
      database: input.database,
      item,
      sourceSessionId: input.sourceSessionId,
      targetSessionId: input.targetSessionId,
      targetHistoryRevision: input.targetHistoryRevision,
      boundaryHistorySequence: input.boundaryHistorySequence,
    })
    if (!segment) return null
    const parsed = parsePortableCheckpointSegment(segment, input.targetSessionId)
    const serialized = parsed ? JSON.stringify(segment) : ''
    const segmentBytes = Buffer.byteLength(serialized, 'utf8')
    return parsed && segmentBytes > 0
      ? { source: item, segment: parsed, serialized, segmentBytes }
      : null
  })
  const canPersistChain = serializedChain.every((item) => item !== null)

  input.database.prepare(`
    DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
  `).run(input.targetSessionId)
  if (!active || !canPersistChain) return { clonedSegmentIds: [] }

  const insert = input.database.prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
      created_at, updated_at, checkpoint_kind, prefix_end_sequence,
      prefix_end_message_id, source_history_revision, projection_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'history-replacement', ?, ?, ?, ?)
  `)
  const clonedSegmentIds: string[] = []
  const timestamp = Number.isFinite(input.timestamp)
    ? Math.max(0, Math.floor(input.timestamp))
    : Date.now()
  for (const item of serializedChain) {
    if (!item) continue
    const checkpoint = item.segment.checkpoint
    insert.run(
      input.targetSessionId,
      item.segment.id,
      checkpoint.parentSegmentId ?? null,
      item.serialized,
      item.segmentBytes,
      item.source.row.createdAt,
      timestamp,
      checkpoint.prefixEndSequence,
      checkpoint.prefixEndMessageId,
      input.targetHistoryRevision,
      checkpoint.projectionKey,
    )
    clonedSegmentIds.push(item.segment.id)
  }
  return { activeSegmentId: active.segment.id, clonedSegmentIds }
}
