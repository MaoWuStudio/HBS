// SPDX-License-Identifier: MPL-2.0
import { currentCommittedRetrySnapshot } from './committed-retry-snapshot'
import { readCoreCheckpointReadProofStamp } from './core-checkpoint-read-proof'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  parseSessionHistoryMessageSnapshot,
  SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND,
  type SessionHistoryCanonicalMessage,
} from './session-history-lineage-codec'
import type { SessionHistoryPosition } from './session-history-lineage'
import { packSessionImages, unpackSessionImages, type UnpackSessionImagesOptions } from './session-image-storage'
import { hasStoredTextSlots, packSessionTexts, unpackSessionTexts } from './session-text-storage'
import {
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
} from './session-history-lineage-schema'

export const INHERITED_PLAIN_MESSAGE_METADATA_KEY = 'hbsInheritedPlainMessageV1'
export const CORRUPTED_INHERITED_MESSAGE_PLACEHOLDER = '[历史继承消息已损坏或无法解析]'
const markerPrefix = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
export const OUTLINE_PREVIEW_CHARACTERS = 360
/** Keeps the indexed navigation flags without duplicating settled call output or attachment metadata. */
export const INHERITED_TOOL_CALLS_PROJECTION = '[{}]'
export const INHERITED_ATTACHMENTS_PROJECTION = '[{}]'

type MessagePayload = {
  content: string
  metadata?: string | null
  segments?: string | null
  thinking?: string | null
  toolCalls?: string | null
  attachments?: string | null
}

function fingerprint({ content, metadata, segments, thinking, toolCalls, attachments }: MessagePayload, extended = false): string {
  const hash = createHash('sha256')
    .update(`${content.length}:`).update(content)
    .update(`${metadata?.length ?? -1}:`).update(metadata ?? '')
    .update(`${segments?.length ?? -1}:`).update(segments ?? '')
  if (extended) {
    hash.update(`${thinking?.length ?? -1}:`).update(thinking ?? '')
      .update(`${toolCalls?.length ?? -1}:`).update(toolCalls ?? '')
      .update(`${attachments?.length ?? -1}:`).update(attachments ?? '')
  }
  return hash.digest('hex')
}

export function encodeInheritedPlainMessageMetadata(
  rolloutId: string,
  ordinal: number,
  payload: MessagePayload,
  extended = false,
): string {
  const witness = createInheritedMessageProjectionWitness(payload, extended)
  return encodeInheritedMessageProjectionWitness(rolloutId, ordinal, witness, extended)
}

type ProjectionWitness = { digest: string; preview: string; packedDigest?: string }

// Keep the original expanded fingerprint readable by older clients. Bind it to
// the exact packed fields so text-only readers can verify a fork without bytes.
function packedWitness(payload: MessagePayload, expandedDigest: string, extended: boolean): string {
  return createHash('sha256').update(expandedDigest).update(fingerprint(payload, extended)).digest('hex')
}

export function createInheritedMessageProjectionWitness(payload: MessagePayload, extended = true): ProjectionWitness {
  const preview = Array.from(payload.content.slice(0, OUTLINE_PREVIEW_CHARACTERS * 2))
    .slice(0, OUTLINE_PREVIEW_CHARACTERS).join('')
  const digest = fingerprint(payload, extended)
  // A tagged fingerprint binds the encoded slots and their ordered CAS digests.
  // Full readers verify this first, then verify each BLOB against its digest.
  if (extended && (payload.metadata?.includes('"hbsStoredImageSlotsV1":') || hasStoredTextSlots(payload.metadata))) {
    return { digest: `packed:${digest}`, preview }
  }
  const packedImages = packSessionImages(payload)
  const packedTexts = packSessionTexts(packedImages.row)
  const hasPacked = packedImages.blobs.size > 0 || packedTexts.blobs.size > 0
  return { digest, preview, ...(hasPacked ? { packedDigest: packedWitness(packedTexts.row, digest, extended) } : {}) }
}

export function encodeInheritedMessageProjectionWitness(
  rolloutId: string,
  ordinal: number,
  witness: Readonly<ProjectionWitness>,
  extended = true,
): string {
  return JSON.stringify({
    [INHERITED_PLAIN_MESSAGE_METADATA_KEY]: [rolloutId, ordinal, witness.digest, witness.preview, ...(extended ? [2] : [])],
    ...(witness.packedDigest ? { packedDigest: witness.packedDigest } : {}),
  })
}

type InheritedProjectionRow = MessagePayload & {
  readonly id: string
  readonly sessionId: string
  readonly role: string
  readonly historySequence?: number | null
}

const inheritedEntryReads = new WeakMap<Database.Database, Database.Statement>()
const inheritedPageReads = new WeakMap<Database.Database, Database.Statement>()

const ancestorReferenceQuery = () => `WITH RECURSIVE ancestors(rollout_id, cutoff) AS (
  SELECT current.history_base_rollout_id, current.history_base_end_ordinal_exclusive
  FROM ${SESSION_HISTORY_HEADS_TABLE} head
  JOIN ${SESSION_HISTORY_ROLLOUTS_TABLE} current ON current.rollout_id = head.current_rollout_id
  WHERE head.session_id = ? AND current.session_id = head.session_id
    AND current.history_base_rollout_id IS NOT NULL
  UNION
  SELECT parent.history_base_rollout_id, parent.history_base_end_ordinal_exclusive
  FROM ancestors
  JOIN ${SESSION_HISTORY_ROLLOUTS_TABLE} parent ON parent.rollout_id = ancestors.rollout_id
  WHERE parent.history_base_rollout_id IS NOT NULL
)`

export function isInheritedPlainMessageMetadata(metadata: string | null | undefined): boolean {
  return metadata?.startsWith(markerPrefix) === true
}

export function usesPackedInheritanceDigest(metadata: string | null): boolean {
  if (!metadata?.includes('"packed:')) return false
  const fields: unknown = JSON.parse(metadata)[INHERITED_PLAIN_MESSAGE_METADATA_KEY]
  return Array.isArray(fields) && typeof fields[2] === 'string' && fields[2].startsWith('packed:')
}

interface InheritedProjectionReference {
  readonly rolloutId: string
  readonly ordinal: number
  readonly digest: string
  readonly packedDigest?: string
  readonly extended: boolean
}

function readReference(row: InheritedProjectionRow): InheritedProjectionReference | undefined {
  if (!isInheritedPlainMessageMetadata(row.metadata)) return
  const parsed = JSON.parse(row.metadata!) as Record<string, unknown>
  const ref = parsed[INHERITED_PLAIN_MESSAGE_METADATA_KEY]
  const extended = Array.isArray(ref) && ref.length === 5 && ref[4] === 2
  if (row.content !== '' || row.segments != null || !Array.isArray(ref) || (ref.length !== 4 && !extended) || typeof ref[0] !== 'string'
    || !Number.isSafeInteger(ref[1]) || ref[1] < 0 || (!extended && (ref[1] + 1 !== row.historySequence || row.attachments != null))
    || (extended && (row.thinking != null || (row.attachments != null && row.attachments !== INHERITED_ATTACHMENTS_PROJECTION) || (row.toolCalls != null && row.toolCalls !== INHERITED_TOOL_CALLS_PROJECTION)))
    || typeof ref[2] !== 'string' || typeof ref[3] !== 'string') {
    throw new TypeError('Inherited session message projection has an invalid history reference.')
  }
  if (parsed.packedDigest !== undefined && typeof parsed.packedDigest !== 'string') {
    throw new TypeError('Invalid packed inheritance fingerprint.')
  }
  return { rolloutId: ref[0], ordinal: ref[1], digest: ref[2], extended, packedDigest: parsed.packedDigest }
}

/** Resolve the byte owner from the stored row after hydration has verified its ancestry. */
export function storedMessageImageOwner(row: InheritedProjectionRow): readonly [string, string | number] {
  const reference = readReference(row)
  return reference ? [reference.rolloutId, reference.ordinal] : [row.sessionId, row.id]
}

function restoreProjection<T extends InheritedProjectionRow>(row: T, reference: InheritedProjectionReference, canonical: SessionHistoryCanonicalMessage): T {
  if (canonical.id !== row.id || canonical.role !== row.role || canonical.historySequence !== row.historySequence
    || !canonical.isComplete || fingerprint(canonical, reference.extended) !== reference.digest) {
    throw new TypeError('Inherited session message projection diverges from its immutable history entry.')
  }
  return {
    ...row, content: canonical.content, metadata: canonical.metadata, segments: canonical.segments,
    ...(reference.extended ? { thinking: canonical.thinking, toolCalls: canonical.toolCalls, attachments: canonical.attachments } : {}),
  }
}

function degradeInheritedPlainMessageRow<T extends InheritedProjectionRow>(row: T): T {
  return {
    ...row,
    content: CORRUPTED_INHERITED_MESSAGE_PLACEHOLDER,
    metadata: null,
    segments: null,
    thinking: null,
    toolCalls: null,
    attachments: null,
  }
}

function isSessionImageUnpackError(error: unknown): boolean {
  return error instanceof TypeError
    && typeof error.message === 'string'
    && error.message.startsWith('session_image_')
}

function hasCurrentImageProof(database: Database.Database, sessionId: string): boolean {
  if (!database.inTransaction) return false
  if (currentCommittedRetrySnapshot(database, sessionId)) return true
  const revision = database.prepare('SELECT revision FROM hbs_harness_core_session_state WHERE session_id = ?').pluck().get(sessionId)
  return typeof revision === 'number' && Boolean(readCoreCheckpointReadProofStamp(database, sessionId, revision))
}

function restoreProjectionFromSnapshot<T extends InheritedProjectionRow>(
  database: Database.Database,
  row: T,
  reference: InheritedProjectionReference,
  snapshot: SessionHistoryCanonicalMessage,
  options?: UnpackSessionImagesOptions,
  imageProof?: boolean,
): T {
  const degradeCorrupted = options?.degradeCorrupted === true
  try {
    const owner = [reference.rolloutId, reference.ordinal] as const
    const projectionOnly = options?.imageRead === 'references' || options?.imageRead === 'text' || options?.imageRead === 'user_only' && row.role !== 'user'
    const textSkipMode = options?.textRead === 'defer_tool_results' || options?.textRead === 'skip_tool_calls'
    const snapshotHasPackedText = hasStoredTextSlots(snapshot.metadata)
    if (reference.extended && reference.digest.startsWith('packed:')) {
      const targetDigest = reference.digest.slice(7)
      // Text CAS can pack live rows and immutable ancestors in either order.
      // Try exact match against the stored packed snapshot first (avoiding text BLOB reads on
      // deferred pages), then normalize text/image slots if one side was packed earlier.
      if (snapshotHasPackedText && fingerprint(snapshot, true) === targetDigest) {
        const restored = restoreProjection(row, { ...reference, digest: targetDigest }, snapshot)
        const textUnpacked = unpackSessionTexts(database, owner, restored, options)
        if (projectionOnly) return textUnpacked
        return unpackSessionImages(database, owner, textUnpacked)
      }
      const textResolved = snapshotHasPackedText ? unpackSessionTexts(database, owner, snapshot) : snapshot
      const packed = textResolved.metadata?.includes('"hbsStoredImageSlotsV1":') ? textResolved : packSessionImages(textResolved).row
      const restored = restoreProjection(row, { ...reference, digest: targetDigest }, packed)
      // An inline ancestor does not own CAS links. Return its real fields
      // after verifying the packed witness, including on projection-only reads.
      if (packed !== textResolved) return { ...restored, metadata: textResolved.metadata, attachments: textResolved.attachments }
      if (projectionOnly) return restored
      return unpackSessionImages(database, owner, restored)
    }
    // Fast path for packed ancestors when reading a disposable projection (including
    // deferred tool results) with a verified packedDigest or active read proof.
    if ((projectionOnly || textSkipMode) && (snapshotHasPackedText || snapshot.metadata?.includes('"hbsStoredImageSlotsV1":'))) {
      if (reference.packedDigest !== undefined && packedWitness(snapshot, reference.digest, reference.extended) !== reference.packedDigest) {
        throw new TypeError('Inherited message packed fingerprint mismatch.')
      }
      if (reference.packedDigest !== undefined || (imageProof ?? hasCurrentImageProof(database, row.sessionId))) {
        if (snapshot.id !== row.id || snapshot.role !== row.role || !snapshot.isComplete
          || snapshot.historySequence !== row.historySequence) throw new TypeError('Inherited message identity mismatch.')
        const projectedRow = { ...row, content: snapshot.content, metadata: snapshot.metadata, segments: snapshot.segments,
          ...(reference.extended ? { thinking: snapshot.thinking, toolCalls: snapshot.toolCalls, attachments: snapshot.attachments } : {}) }
        const textUnpacked = snapshotHasPackedText ? unpackSessionTexts(database, owner, projectedRow, options) : projectedRow
        if (projectionOnly) return textUnpacked
        return unpackSessionImages(database, owner, textUnpacked)
      }
    }
    const textCanonical = snapshotHasPackedText ? unpackSessionTexts(database, owner, snapshot) : snapshot
    if (!textCanonical.metadata?.includes('"hbsStoredImageSlotsV1":')) {
      return restoreProjection(row, reference, textCanonical)
    }
    const canonical = unpackSessionImages(database, owner, textCanonical)
    const restored = restoreProjection(row, reference, canonical)
    return projectionOnly ? { ...restored, metadata: textCanonical.metadata, attachments: textCanonical.attachments } : restored
  } catch (error) {
    if (!degradeCorrupted) throw error
    if (isSessionImageUnpackError(error)) {
      try {
        const owner = [reference.rolloutId, reference.ordinal] as const
        const degradedText = unpackSessionTexts(database, owner, snapshot, { degradeCorrupted: true })
        const degraded = unpackSessionImages(
          database,
          owner,
          degradedText,
          { degradeCorrupted: true },
        )
        if (
          degraded.id === row.id
          && degraded.role === row.role
          && degraded.historySequence === row.historySequence
          && degraded.isComplete
        ) {
          return {
            ...row,
            content: degraded.content,
            metadata: degraded.metadata,
            segments: degraded.segments,
            ...(reference.extended
              ? {
                  thinking: degraded.thinking,
                  toolCalls: degraded.toolCalls,
                  attachments: degraded.attachments,
                }
              : {}),
          }
        }
      } catch {
        // Fall through to full placeholder degradation.
      }
    }
    return degradeInheritedPlainMessageRow(row)
  }
}

/** Recover a display payload from the immutable entry, independently of the parent's live rows. */
export function hydrateInheritedPlainMessageRow<T extends InheritedProjectionRow>(
  database: Database.Database,
  row: T,
  verified?: Readonly<{ position: SessionHistoryPosition; message: SessionHistoryCanonicalMessage }>,
  options?: UnpackSessionImagesOptions,
): T {
  const degradeCorrupted = options?.degradeCorrupted === true
  let reference: InheritedProjectionReference | undefined
  try {
    reference = readReference(row)
  } catch (error) {
    if (!degradeCorrupted) throw error
    return degradeInheritedPlainMessageRow(row)
  }
  if (!reference) return row
  // The supplied canonical message has already been expanded. A packed witness
  // must be checked against the immutable entry in its original representation.
  if (!reference.digest.startsWith('packed:') && verified?.position.rolloutId === reference.rolloutId && verified.position.endOrdinalExclusive === reference.ordinal + 1) {
    try {
      return restoreProjection(row, reference, verified.message)
    } catch (error) {
      if (!degradeCorrupted) throw error
      return degradeInheritedPlainMessageRow(row)
    }
  }
  try {
    const snapshot = readInheritedPlainSnapshot(database, row, reference.rolloutId, reference.ordinal)
    return restoreProjectionFromSnapshot(database, row, reference, snapshot, options)
  } catch (error) {
    if (!degradeCorrupted) throw error
    return degradeInheritedPlainMessageRow(row)
  }
}

/** Resolve a page against one ancestry lookup while streaming only its requested payloads. */
export function hydrateInheritedPlainMessagePage<T extends InheritedProjectionRow>(
  database: Database.Database,
  rows: readonly T[],
  options?: UnpackSessionImagesOptions,
  ancestors?: { sessionId: string; entries: ReadonlyMap<string, SessionHistoryCanonicalMessage> },
): T[] {
  const degradeCorrupted = options?.degradeCorrupted === true
  const references = new Map<number, InheritedProjectionReference>()
  const resolved = [...rows]
  const requests: [number, string, number, string, number | null | undefined][] = []
  rows.forEach((row, index) => {
    try {
      const reference = readReference(row)
      if (!reference) return
      const ancestor = ancestors?.sessionId === row.sessionId
        ? ancestors.entries.get(`${reference.rolloutId}:${reference.ordinal}`) : undefined
      if (ancestor) {
        resolved[index] = restoreProjectionFromSnapshot(database, row, reference, ancestor, options)
        return
      }
      references.set(index, reference)
      requests.push([index, reference.rolloutId, reference.ordinal, row.id, row.historySequence])
    } catch (error) {
      if (!degradeCorrupted) throw error
      resolved[index] = degradeInheritedPlainMessageRow(row)
    }
  })
  if (!requests.length) return resolved
  const sessionId = rows[0]!.sessionId
  if (rows.some(row => row.sessionId !== sessionId)) {
    return rows.map(row => hydrateInheritedPlainMessageRow(database, row, undefined, options))
  }
  let readPage = inheritedPageReads.get(database)
  if (!readPage) {
    readPage = database.prepare(`
      ${ancestorReferenceQuery()}
      SELECT json_extract(request.value, '$[0]') AS rowIndex, entry.payload_json AS payloadJson
      FROM json_each(?) request CROSS JOIN ${SESSION_HISTORY_ENTRIES_TABLE} entry
      WHERE entry.rollout_id = json_extract(request.value, '$[1]') AND entry.entry_ordinal = json_extract(request.value, '$[2]')
        AND entry.message_id = json_extract(request.value, '$[3]') AND entry.history_sequence = json_extract(request.value, '$[4]')
        AND entry.item_kind = ? AND EXISTS (
          SELECT 1 FROM ancestors WHERE rollout_id = entry.rollout_id AND entry.entry_ordinal < cutoff
        )
    `)
    inheritedPageReads.set(database, readPage)
  }
  // better-sqlite3 cannot query PRAGMAs while the lineage cursor is active.
  const imageProof = Boolean(options?.imageRead) && hasCurrentImageProof(database, sessionId)
  const seenIndexes = new Set<number>()
  for (const { rowIndex, payloadJson } of readPage.iterate(
    sessionId, JSON.stringify(requests), SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND,
  ) as Iterable<{ rowIndex: number; payloadJson: string }>) {
    const reference = references.get(rowIndex)!
    seenIndexes.add(rowIndex)
    try {
      const snapshot = parseSessionHistoryMessageSnapshot(payloadJson)
      resolved[rowIndex] = restoreProjectionFromSnapshot(database, rows[rowIndex]!, reference, snapshot, options, imageProof)
    } catch (error) {
      if (!degradeCorrupted) throw error
      resolved[rowIndex] = degradeInheritedPlainMessageRow(rows[rowIndex]!)
    }
  }
  if (seenIndexes.size !== requests.length) {
    if (!degradeCorrupted) {
      throw new TypeError('Inherited session message projection is missing its history entry.')
    }
    for (const [index] of requests) {
      if (!seenIndexes.has(index)) {
        resolved[index] = degradeInheritedPlainMessageRow(rows[index]!)
      }
    }
  }
  return resolved
}

function readInheritedPlainSnapshot(
  database: Database.Database,
  row: InheritedProjectionRow,
  rolloutId: string,
  ordinal: number,
): SessionHistoryCanonicalMessage {
  let readEntry = inheritedEntryReads.get(database)
  if (!readEntry) {
    readEntry = database.prepare(`
      ${ancestorReferenceQuery()}
      SELECT entry.payload_json AS payloadJson
      FROM ${SESSION_HISTORY_ENTRIES_TABLE} entry
      WHERE entry.rollout_id = ? AND entry.entry_ordinal = ? AND entry.message_id = ?
        AND entry.history_sequence = ? AND entry.item_kind = ?
        AND EXISTS (SELECT 1 FROM ancestors WHERE rollout_id = entry.rollout_id AND entry.entry_ordinal < cutoff)
    `)
    inheritedEntryReads.set(database, readEntry)
  }
  const entry = readEntry.get(row.sessionId, rolloutId, ordinal, row.id, row.historySequence, SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND) as { payloadJson: string } | undefined
  if (!entry) throw new TypeError('Inherited session message projection is missing its history entry.')
  return parseSessionHistoryMessageSnapshot(entry.payloadJson)
}
