// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

import type Database from 'better-sqlite3'
import { consumePendingUsageBeforePrune } from './session-history-usage-import'

import { type PackedSessionImages, type SessionImageVerification, packSessionImages, retainSessionImages, unpackSessionImages } from './session-image-storage'
import {
  HISTORY_TEXT_REFS_TABLE,
  type ProjectedDeferredToolResult,
  hasStoredTextSlots,
  packSessionTexts,
  retainSessionTexts,
  unpackSessionTextRows,
  unpackSessionTexts,
} from './session-text-storage'
import { historyTextColumn, readHistoryTextRows } from './history-text-rows'
import {
  normalizeSessionHistoryLineageMessage,
  parseSessionHistoryMessageSnapshot,
  SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND,
  serializeSessionHistoryMessageSnapshot,
  sessionHistoryMessagesEqual,
  type SessionHistoryCanonicalMessage,
  type SessionHistoryLineageMessage,
} from './session-history-lineage-codec'
import {
  ensureSessionHistoryLineageSchema,
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_REWINDS_TABLE,
  SESSION_HISTORY_LINEAGE_OPERATION_KINDS,
  SESSION_HISTORY_LINEAGE_SCHEMA_VERSION,
  SESSION_HISTORY_ROLLOUTS_TABLE,
  type SessionHistoryLineageOperationKind,
} from './session-history-lineage-schema'

export type SessionHistoryLineageOperation = SessionHistoryLineageOperationKind

/**
 * A resolved position is a borrowed read anchor: callers either consume it in
 * their current SQLite transaction or persist it immediately as an active
 * rollout's history base. It is not a durable lease outside those boundaries.
 */
export interface SessionHistoryPosition {
  readonly rolloutId: string
  readonly endOrdinalExclusive: number
}

export interface SessionHistoryLineageHead extends SessionHistoryPosition {
  readonly sessionId: string
}

interface HeadRow {
  readonly sessionId: string
  readonly rolloutId: string
}

interface RolloutRow {
  readonly rolloutId: string
  readonly sessionId: string
  readonly historyBaseRolloutId: string | null
  readonly historyBaseEndOrdinalExclusive: number | null
  readonly operationKind: string
  readonly schemaVersion: number
  readonly sealedAt: number | null
}

interface EntryRow {
  readonly entryOrdinal: number
  readonly messageId: string
  readonly historySequence: number
  readonly itemKind: string
  readonly payloadJson: string
}

interface LineageFrame {
  readonly rollout: RolloutRow
  readonly endOrdinalExclusive: number
}

export class SessionHistoryLineageConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionHistoryLineageConflictError'
  }
}

export class SessionHistoryLineageIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionHistoryLineageIntegrityError'
  }
}

function nowTimestamp(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : Date.now()
}

function requiredId(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized || /[\0\r\n]/u.test(normalized)) {
    throw new Error(`Session history ${label} is invalid.`)
  }
  return normalized
}

function transaction<T>(database: Database.Database, work: () => T): T {
  return database.transaction(work)()
}

function sessionExists(database: Database.Database, sessionId: string): boolean {
  return Boolean(database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
    .get(sessionId))
}

function readHead(database: Database.Database, sessionId: string): HeadRow | null {
  return database.prepare(`
    SELECT
      session_id AS sessionId,
      current_rollout_id AS rolloutId
    FROM ${SESSION_HISTORY_HEADS_TABLE}
    WHERE session_id = ?
  `).get(sessionId) as HeadRow | undefined ?? null
}

// A deep branch reads the same two indexed queries at every ancestor. Bind
// fresh parameters and read current rows in the caller's SQLite snapshot.
const rolloutReads = new WeakMap<Database.Database, Database.Statement<[string], RolloutRow>>()
const rolloutEndReads = new WeakMap<Database.Database, Database.Statement<[string], { entryOrdinal: number }>>()

function readRollout(database: Database.Database, rolloutId: string): RolloutRow {
  let read = rolloutReads.get(database)
  if (!read) {
    read = database.prepare<[string], RolloutRow>(`
      SELECT
        rollout_id AS rolloutId,
        session_id AS sessionId,
        history_base_rollout_id AS historyBaseRolloutId,
        history_base_end_ordinal_exclusive AS historyBaseEndOrdinalExclusive,
        operation_kind AS operationKind,
        schema_version AS schemaVersion,
        sealed_at AS sealedAt
      FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}
      WHERE rollout_id = ?
    `)
    rolloutReads.set(database, read)
  }
  const row = read.get(rolloutId)
  if (!row) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history rollout "${rolloutId}" is missing.`,
    )
  }
  if (row.schemaVersion !== SESSION_HISTORY_LINEAGE_SCHEMA_VERSION) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history rollout "${rolloutId}" uses an unsupported schema.`,
    )
  }
  if (!SESSION_HISTORY_LINEAGE_OPERATION_KINDS.includes(
    row.operationKind as SessionHistoryLineageOperationKind,
  )) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history rollout "${rolloutId}" uses an unsupported operation.`,
    )
  }
  if (
    (row.historyBaseRolloutId === null) !== (row.historyBaseEndOrdinalExclusive === null)
  ) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history rollout "${rolloutId}" has an incomplete history base.`,
    )
  }
  return row
}

function rolloutDurableEnd(database: Database.Database, rolloutId: string): number {
  let read = rolloutEndReads.get(database)
  if (!read) {
    read = database.prepare<[string], { entryOrdinal: number }>(`
      SELECT entry_ordinal AS entryOrdinal FROM ${SESSION_HISTORY_ENTRIES_TABLE}
      WHERE rollout_id = ? ORDER BY entry_ordinal DESC LIMIT 1
    `)
    rolloutEndReads.set(database, read)
  }
  const row = read.get(rolloutId)
  return (row?.entryOrdinal ?? -1) + 1
}

function entryRows(
  database: Database.Database,
  rolloutId: string,
  endOrdinalExclusive: number,
): EntryRow[] {
  if (!Number.isSafeInteger(endOrdinalExclusive) || endOrdinalExclusive < 0) {
    throw new SessionHistoryLineageIntegrityError('Session history position is invalid.')
  }
  const durableEnd = rolloutDurableEnd(database, rolloutId)
  if (endOrdinalExclusive > durableEnd) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history position exceeds rollout "${rolloutId}".`,
    )
  }
  const rows = readHistoryTextRows(database, ['payloadJson'], bytes => database.prepare(`
    SELECT
      entry_ordinal AS entryOrdinal,
      message_id AS messageId,
      history_sequence AS historySequence,
      item_kind AS itemKind,
      ${historyTextColumn('payload_json', bytes)} AS payloadJson
    FROM ${SESSION_HISTORY_ENTRIES_TABLE}
    WHERE rollout_id = ? AND entry_ordinal < ?
    ORDER BY entry_ordinal ASC
  `).iterate(rolloutId, endOrdinalExclusive)) as EntryRow[]
  if (rows.length !== endOrdinalExclusive) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history rollout "${rolloutId}" has missing entries.`,
    )
  }
  rows.forEach((entry, index) => {
    if (entry.entryOrdinal !== index) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history rollout "${rolloutId}" has a non-contiguous entry sequence.`,
      )
    }
  })
  return rows
}

function resolveLineageFrames(
  database: Database.Database,
  sessionId: string,
  position: SessionHistoryPosition,
  options: { allowForeignCurrentRollout?: boolean } = {},
): LineageFrame[] {
  const frames: LineageFrame[] = []
  const visited = new Set<string>()
  let rolloutId = position.rolloutId
  let endOrdinalExclusive = position.endOrdinalExclusive
  let isCurrentRollout = true
  while (true) {
    if (visited.has(rolloutId)) {
      throw new SessionHistoryLineageIntegrityError('Session history rollout lineage contains a cycle.')
    }
    visited.add(rolloutId)
    const rollout = readRollout(database, rolloutId)
    if (
      isCurrentRollout
      && rollout.sessionId !== sessionId
      && !options.allowForeignCurrentRollout
    ) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history rollout "${rolloutId}" belongs to another session.`,
      )
    }
    if (!Number.isSafeInteger(endOrdinalExclusive) || endOrdinalExclusive < 0) {
      throw new SessionHistoryLineageIntegrityError('Session history position is invalid.')
    }
    if (endOrdinalExclusive > rolloutDurableEnd(database, rolloutId)) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history position exceeds rollout "${rolloutId}".`,
      )
    }
    frames.push({ rollout, endOrdinalExclusive })
    if (!rollout.historyBaseRolloutId) break
    isCurrentRollout = false
    rolloutId = rollout.historyBaseRolloutId
    endOrdinalExclusive = rollout.historyBaseEndOrdinalExclusive!
  }
  frames.reverse()
  return frames
}

function applyEntries(
  sessionId: string,
  rolloutId: string,
  bySequence: Map<number, ReturnType<typeof normalizeSessionHistoryLineageMessage>>,
  idToSequence: Map<string, number>,
  entries: readonly EntryRow[],
  parseSnapshot: (entry: EntryRow) => ReturnType<typeof parseSessionHistoryMessageSnapshot>,
): void {
  for (const entry of entries) {
    if (entry.itemKind !== SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history rollout "${rolloutId}" contains an unsupported entry kind.`,
      )
    }
    let canonical: ReturnType<typeof parseSessionHistoryMessageSnapshot>
    try {
      canonical = parseSnapshot(entry)
    } catch (error) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history rollout "${rolloutId}" contains an invalid message snapshot: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (canonical.id !== entry.messageId || canonical.historySequence !== entry.historySequence) {
      throw new SessionHistoryLineageIntegrityError(
        `Session history rollout "${rolloutId}" contains a misbound message snapshot.`,
      )
    }
    const message = { ...canonical, sessionId }
    const priorSequence = idToSequence.get(message.id)
    if (priorSequence !== undefined && priorSequence !== message.historySequence) {
      throw new SessionHistoryLineageIntegrityError(
        `Message "${message.id}" changed its durable history position.`,
      )
    }
    const occupant = bySequence.get(message.historySequence)
    if (occupant && occupant.id !== message.id) {
      throw new SessionHistoryLineageIntegrityError(
        `History position ${message.historySequence} has conflicting messages.`,
      )
    }
    bySequence.set(message.historySequence, message)
    idToSequence.set(message.id, message.historySequence)
  }
}

type ParsedLineageEntry = { payload: string; value: ReturnType<typeof parseSessionHistoryMessageSnapshot> }
// A disposable parse cache for the latest lineage read, not a durable-history
// authority. The budget limits cached bytes only; oversized histories still read
// completely. Every lookup first compares the actual SQLite payload text.
const parsedLineageReads = new WeakMap<Database.Database, Map<string, ParsedLineageEntry>>()
const LINEAGE_PARSE_CACHE_BYTES = 32 * 1024 * 1024

interface VerifiedHistoryPrefix {
  readonly count: number
  readonly bindings: ReadonlyMap<number, { messageId: string; position: SessionHistoryPosition }>
}

function materializePosition(
  database: Database.Database,
  sessionId: string,
  position: SessionHistoryPosition,
  options: { allowForeignCurrentRollout?: boolean; positionsBySequence?: Map<number, SessionHistoryPosition>; imageVerification?: SessionImageVerification; verifiedPrefix?: VerifiedHistoryPrefix; ancestorEntries?: Map<string, SessionHistoryCanonicalMessage> } = {},
): ReturnType<typeof normalizeSessionHistoryLineageMessage>[] {
  const bySequence = new Map<number, ReturnType<typeof normalizeSessionHistoryLineageMessage>>()
  const idToSequence = new Map<string, number>()
  const previous = parsedLineageReads.get(database)
  const next = new Map<string, ParsedLineageEntry>()
  const sharedTextCache = new Map<string, string>()
  let retainedBytes = 0
  for (const frame of resolveLineageFrames(database, sessionId, position, options)) {
    const frameRows = entryRows(database, frame.rollout.rolloutId, frame.endOrdinalExclusive)
    // Pre-parse and batch-unpack valid text-CAS entries so shared blobs are
    // queried and SHA-256-verified once per rollout instead of once per entry.
    const batchUnpacked = new Map<number, ReturnType<typeof parseSessionHistoryMessageSnapshot>>()
    const pendingRows: ReturnType<typeof parseSessionHistoryMessageSnapshot>[] = []
    const pendingOrdinals: number[] = []
    for (const entry of frameRows) {
      if (entry.itemKind !== SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND) continue
      const key = `${frame.rollout.rolloutId}:${entry.entryOrdinal}`
      const cached = previous?.get(key)
      let value: ReturnType<typeof parseSessionHistoryMessageSnapshot>
      try {
        value = cached?.payload === entry.payloadJson ? cached.value : parseSessionHistoryMessageSnapshot(entry.payloadJson)
      } catch {
        continue
      }
      if (options.verifiedPrefix && entry.historySequence <= options.verifiedPrefix.count) {
        const binding = options.verifiedPrefix.bindings.get(entry.historySequence)
        if (binding?.messageId === value.id && binding.position.rolloutId === frame.rollout.rolloutId
            && binding.position.endOrdinalExclusive === entry.entryOrdinal + 1) continue
      }
      if (hasStoredTextSlots(value.metadata)) {
        pendingRows.push(value)
        pendingOrdinals.push(entry.entryOrdinal)
      }
    }
    if (pendingRows.length > 0) {
      try {
        const unpacked = unpackSessionTextRows(
          database,
          pendingRows,
          (_, index) => [frame.rollout.rolloutId, pendingOrdinals[index]!],
          undefined,
          sharedTextCache,
        )
        for (let index = 0; index < pendingOrdinals.length; index += 1) {
          batchUnpacked.set(pendingOrdinals[index]!, unpacked[index]!)
        }
      } catch {
        // Fall back to per-entry unpack inside applyEntries so the exact corrupt entry reports its error.
      }
    }
    applyEntries(
      sessionId,
      frame.rollout.rolloutId,
      bySequence,
      idToSequence,
      frameRows,
      entry => {
        options.positionsBySequence?.set(entry.historySequence, {
          rolloutId: frame.rollout.rolloutId, endOrdinalExclusive: entry.entryOrdinal + 1,
        })
        const key = `${frame.rollout.rolloutId}:${entry.entryOrdinal}`
        const cached = previous?.get(key)
        const value = cached?.payload === entry.payloadJson ? cached.value : parseSessionHistoryMessageSnapshot(entry.payloadJson)
        const bytes = entry.payloadJson.length * 2
        if (retainedBytes + bytes <= LINEAGE_PARSE_CACHE_BYTES) {
          next.set(key, { payload: entry.payloadJson, value }); retainedBytes += bytes
          if (frame.rollout.rolloutId !== position.rolloutId) options.ancestorEntries?.set(key, value)
        }
        // Undo retains already verified live rows up to a closed tool exchange.
        // Only skip image hydration at the exact same immutable entry.
        if (options.verifiedPrefix && entry.historySequence <= options.verifiedPrefix.count) {
          const binding = options.verifiedPrefix.bindings.get(entry.historySequence)
          if (binding?.messageId === value.id && binding.position.rolloutId === frame.rollout.rolloutId
              && binding.position.endOrdinalExclusive === entry.entryOrdinal + 1) return value
        }
        const owner = [frame.rollout.rolloutId, entry.entryOrdinal] as const
        const textUnpacked = batchUnpacked.get(entry.entryOrdinal)
          ?? (hasStoredTextSlots(value.metadata) ? unpackSessionTexts(database, owner, value) : value)
        return options.imageVerification ? options.imageVerification.project(database, owner, textUnpacked) : unpackSessionImages(database, owner, textUnpacked)
      },
    )
  }
  parsedLineageReads.set(database, next)
  return [...bySequence.values()].sort((left, right) => left.historySequence - right.historySequence)
}

function readOwnedRollout(database: Database.Database, row: HeadRow): RolloutRow {
  const rollout = readRollout(database, row.rolloutId)
  if (rollout.sessionId !== row.sessionId) {
    throw new SessionHistoryLineageIntegrityError(
      `Session history head for "${row.sessionId}" points to another session's rollout.`,
    )
  }
  return rollout
}

function publicHead(database: Database.Database, row: HeadRow): SessionHistoryLineageHead {
  readOwnedRollout(database, row)
  return {
    sessionId: row.sessionId,
    rolloutId: row.rolloutId,
    endOrdinalExclusive: rolloutDurableEnd(database, row.rolloutId),
  }
}

const entryInsertStatements = new WeakMap<Database.Database, Database.Statement>()

export interface PackedSessionHistoryEntry extends PackedSessionImages {
  readonly row: ReturnType<typeof normalizeSessionHistoryLineageMessage>
  readonly textBlobs: ReadonlyMap<string, Buffer>
  readonly deferred?: ProjectedDeferredToolResult
}

function insertEntry(
  database: Database.Database,
  rolloutId: string,
  ordinal: number,
  message: SessionHistoryLineageMessage,
  createdAt: number,
  storedBlobs?: ReadonlyMap<string, Buffer>,
): PackedSessionHistoryEntry {
  const normalized = normalizeSessionHistoryLineageMessage(message)
  const imagePacked = storedBlobs ? { row: normalized, blobs: storedBlobs } : packSessionImages(normalized)
  const textPacked = packSessionTexts(imagePacked.row)
  let insert = entryInsertStatements.get(database)
  if (!insert) {
    insert = database.prepare(`
      INSERT INTO ${SESSION_HISTORY_ENTRIES_TABLE} (
        rollout_id,
        entry_ordinal,
        message_id,
        history_sequence,
        item_kind,
        payload_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    entryInsertStatements.set(database, insert)
  }
  insert.run(
    rolloutId,
    ordinal,
    normalized.id,
    normalized.historySequence,
    SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND,
    serializeSessionHistoryMessageSnapshot(textPacked.row),
    createdAt,
  )
  retainSessionImages(database, [rolloutId, ordinal], imagePacked.blobs)
  retainSessionTexts(database, [rolloutId, ordinal], textPacked.blobs)
  return { row: textPacked.row, blobs: imagePacked.blobs, textBlobs: textPacked.blobs, deferred: textPacked.deferred }
}

export function initializeEmptySessionHistoryLineage(
  database: Database.Database,
  input: {
    sessionId: string
    now?: number
  },
): SessionHistoryLineageHead {
  return initializeSessionHistoryLineageFromHistoryPosition(database, {
    sessionId: input.sessionId,
    historyBase: null,
    operation: 'initial',
    now: input.now,
  })
}

function requireHeadRow(database: Database.Database, sessionId: string): HeadRow {
  if (!sessionExists(database, sessionId)) {
    throw new SessionHistoryLineageIntegrityError(`Session "${sessionId}" does not exist.`)
  }
  const row = readHead(database, sessionId)
  if (!row) {
    throw new SessionHistoryLineageIntegrityError(
      `Session "${sessionId}" is missing its history head.`,
    )
  }
  return row
}

export function getSessionHistoryLineageHead(
  database: Database.Database,
  sessionIdInput: string,
): SessionHistoryLineageHead {
  const sessionId = requiredId(sessionIdInput, 'session id')
  return publicHead(database, requireHeadRow(database, sessionId))
}

export function materializeSessionHistoryRollout(
  database: Database.Database,
  input: {
    sessionId: string
    rolloutId?: string
    endOrdinalExclusive?: number
    positionsBySequence?: Map<number, SessionHistoryPosition>
    imageVerification?: SessionImageVerification
    /** Entries admitted by this traversal's ancestor cutoffs, in their original packed representation. */
    ancestorEntries?: Map<string, SessionHistoryCanonicalMessage>
    verifiedPrefix?: VerifiedHistoryPrefix
  },
): ReturnType<typeof normalizeSessionHistoryLineageMessage>[] {
  const sessionId = requiredId(input.sessionId, 'session id')
  const head = input.rolloutId
    ? null
    : getSessionHistoryLineageHead(database, sessionId)
  const rolloutId = input.rolloutId
    ? requiredId(input.rolloutId, 'rollout id')
    : head!.rolloutId
  const endOrdinalExclusive = input.endOrdinalExclusive
    ?? (head?.endOrdinalExclusive ?? rolloutDurableEnd(database, rolloutId))
  return materializePosition(database, sessionId, { rolloutId, endOrdinalExclusive }, {
    positionsBySequence: input.positionsBySequence, imageVerification: input.imageVerification,
    verifiedPrefix: input.verifiedPrefix, ancestorEntries: input.ancestorEntries,
  })
}

/** Point lookup for an anchored asset. Never materialize messages or load an entire long transcript. */
export function currentHistoryEntryPosition(
  database: Database.Database, sessionId: string, messageId: string, sequence: number,
): SessionHistoryPosition | undefined {
  const head = getSessionHistoryLineageHead(database, sessionId)
  const lookup = database.prepare(`SELECT entry_ordinal FROM ${SESSION_HISTORY_ENTRIES_TABLE}
    WHERE rollout_id=? AND history_sequence=? AND entry_ordinal < ? AND message_id=? AND item_kind=?
    ORDER BY entry_ordinal DESC LIMIT 1`)
  for (const frame of resolveLineageFrames(database, sessionId, head).reverse()) {
    const rolloutId = frame.rollout.rolloutId
    const row = lookup.get(rolloutId, sequence, frame.endOrdinalExclusive, messageId, SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND)
    if (row && typeof row === 'object' && 'entry_ordinal' in row && typeof row.entry_ordinal === 'number') {
      return { rolloutId, endOrdinalExclusive: row.entry_ordinal + 1 }
    }
  }
}

/** Header-only bindings for an already sealed Core position. Payloads remain in SQLite. */
export function readSessionHistoryEntryPositions(
  database: Database.Database,
  sessionId: string,
  position: SessionHistoryPosition,
): ReadonlyMap<number, Readonly<{ messageId: string; position: SessionHistoryPosition }>> {
  const bindings = new Map<number, Readonly<{ messageId: string; position: SessionHistoryPosition }>>()
  const query = database.prepare(`SELECT entry_ordinal AS ordinal, message_id AS messageId, history_sequence AS sequence,
    item_kind AS itemKind FROM ${SESSION_HISTORY_ENTRIES_TABLE} WHERE rollout_id = ? AND entry_ordinal < ? ORDER BY entry_ordinal`)
  for (const frame of resolveLineageFrames(database, sessionId, position)) {
    let count = 0
    for (const row of query.iterate(frame.rollout.rolloutId, frame.endOrdinalExclusive) as Iterable<{
      ordinal: number; messageId: string; sequence: number; itemKind: string;
    }>) {
      const previous = bindings.get(row.sequence)
      if (row.ordinal !== count || row.itemKind !== SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND || (previous && previous.messageId !== row.messageId)) {
        throw new SessionHistoryLineageIntegrityError('Session history entry headers do not match their lineage.')
      }
      bindings.set(row.sequence, { messageId: row.messageId,
        position: { rolloutId: frame.rollout.rolloutId, endOrdinalExclusive: row.ordinal + 1 } })
      count += 1
    }
    if (count !== frame.endOrdinalExclusive) throw new SessionHistoryLineageIntegrityError('Session history lineage has missing entry headers.')
  }
  return bindings
}

/** Resolve one immutable entry, including its exact image owner, without reading BLOBs. */
export function readPackedSessionHistoryMessageAtPosition(
  database: Database.Database,
  input: { sessionId: string; position: SessionHistoryPosition; messageId: string },
) {
  const sessionId = requiredId(input.sessionId, 'session id')
  const messageId = requiredId(input.messageId, 'message id')
  const frames = resolveLineageFrames(database, sessionId, input.position)
  for (const frame of frames.reverse()) {
    const entry = database.prepare(`
      SELECT entry_ordinal AS entryOrdinal, message_id AS messageId,
        history_sequence AS historySequence, item_kind AS itemKind, payload_json AS payloadJson
      FROM ${SESSION_HISTORY_ENTRIES_TABLE}
      WHERE rollout_id = ? AND entry_ordinal < ? AND message_id = ?
      ORDER BY entry_ordinal DESC LIMIT 1
    `).get(frame.rollout.rolloutId, frame.endOrdinalExclusive, messageId) as EntryRow | undefined
    if (!entry) continue
    if (entry.itemKind !== SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND) {
      throw new SessionHistoryLineageIntegrityError('Archived message has an unsupported history item kind.')
    }
    const packed = parseSessionHistoryMessageSnapshot(entry.payloadJson)
    if (packed.id !== messageId || packed.historySequence !== entry.historySequence) {
      throw new SessionHistoryLineageIntegrityError('Archived message snapshot does not match its history identity.')
    }
    return { message: { ...packed, sessionId }, owner: [frame.rollout.rolloutId, entry.entryOrdinal] as const }
  }
  return null
}

/** Reads one archived message without parsing the rest of a transcript window. */
export function readSessionHistoryMessageAtPosition(
  database: Database.Database,
  input: { sessionId: string; position: SessionHistoryPosition; messageId: string },
): ReturnType<typeof normalizeSessionHistoryLineageMessage> | null {
  const entry = readPackedSessionHistoryMessageAtPosition(database, input)
  if (!entry) return null
  const textUnpacked = unpackSessionTexts(database, entry.owner, entry.message)
  return unpackSessionImages(database, entry.owner, textUnpacked)
}

function appendToCurrentRollout(
  database: Database.Database,
  input: {
    sessionId: string
    storedBlobs?: ReadonlyMap<string, Buffer>
    message: SessionHistoryLineageMessage
    now: number
  },
  writeProjection?: (packed: PackedSessionHistoryEntry) => void,
): SessionHistoryLineageHead {
  const headRow = requireHeadRow(database, input.sessionId)
  const rollout = readOwnedRollout(database, headRow)
  if (rollout.sealedAt !== null) {
    throw new SessionHistoryLineageConflictError('Current session history rollout is not appendable.')
  }
  const ordinal = rolloutDurableEnd(database, rollout.rolloutId)
  const packed = insertEntry(database, rollout.rolloutId, ordinal, input.message, input.now, input.storedBlobs)
  const changed = database.prepare(`
    UPDATE ${SESSION_HISTORY_HEADS_TABLE}
    SET updated_at = ?
    WHERE session_id = ? AND current_rollout_id = ?
  `).run(input.now, input.sessionId, rollout.rolloutId)
  if (changed.changes !== 1) {
    throw new SessionHistoryLineageConflictError('Session history head changed during append.')
  }
  const head = publicHead(database, headRow)
  writeProjection?.(packed)
  return head
}

export function appendSessionHistoryMessageSnapshot(
  database: Database.Database,
  input: {
    sessionId: string
    storedBlobs?: ReadonlyMap<string, Buffer>
    message: SessionHistoryLineageMessage
    now?: number
  },
  writeProjection?: (packed: PackedSessionHistoryEntry) => void,
): SessionHistoryLineageHead {
  return transaction(database, () => {
    const sessionId = requiredId(input.sessionId, 'session id')
    const message = normalizeSessionHistoryLineageMessage(input.message)
    if (message.sessionId !== sessionId) {
      throw new Error('Session history message belongs to a different session.')
    }
    if (!message.isComplete) {
      throw new Error('Only completed messages can be appended to session history.')
    }
    return appendToCurrentRollout(database, {
      sessionId,
      message,
      now: nowTimestamp(input.now),
      storedBlobs: input.storedBlobs,
    }, writeProjection)
  })
}

function writeCompletedProjectionMessage(
  database: Database.Database,
  message: ReturnType<typeof normalizeSessionHistoryLineageMessage>,
): void {
  const imagePacked = packSessionImages(message)
  const textPacked = packSessionTexts(imagePacked.row)
  const result = database.prepare(`
    INSERT INTO messages (
      id,
      session_id,
      role,
      content,
      backend_type,
      model_id,
      model_label,
      provider_label,
      thinking,
      timestamp,
      history_sequence,
      is_complete,
      agent_name,
      segments,
      tool_calls,
      attachments,
      metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, id) DO UPDATE SET
      role = excluded.role,
      content = excluded.content,
      backend_type = excluded.backend_type,
      model_id = excluded.model_id,
      model_label = excluded.model_label,
      provider_label = excluded.provider_label,
      thinking = excluded.thinking,
      timestamp = excluded.timestamp,
      history_sequence = excluded.history_sequence,
      is_complete = 1,
      agent_name = excluded.agent_name,
      segments = excluded.segments,
      tool_calls = excluded.tool_calls,
      attachments = excluded.attachments,
      metadata = excluded.metadata
    WHERE messages.session_id = excluded.session_id
  `).run(
    message.id,
    message.sessionId,
    message.role,
    textPacked.row.content,
    message.backendType,
    message.modelId,
    message.modelLabel,
    message.providerLabel,
    textPacked.row.thinking,
    message.timestamp,
    message.historySequence,
    message.agentName,
    textPacked.row.segments,
    textPacked.row.toolCalls,
    textPacked.row.attachments,
    textPacked.row.metadata,
  )
  if (result.changes !== 1) {
    throw new SessionHistoryLineageIntegrityError(
      `Message "${message.id}" belongs to another session projection.`,
    )
  }
  retainSessionImages(database, [message.sessionId, message.id], imagePacked.blobs, true)
  retainSessionTexts(database, [message.sessionId, message.id], textPacked.blobs, true)
}

/**
 * Codex-style direction of authority: immutable rollout items rebuild the
 * completed SQLite projection. Incomplete rows are live overlays and survive
 * until normal completion or interruption recovery publishes a durable item.
 */
export function rebuildCompletedMessageProjectionFromCurrentRollout(
  database: Database.Database,
  sessionIdInput: string,
  verifiedMessages?: ReturnType<typeof materializeSessionHistoryRollout>,
): SessionHistoryLineageHead {
  return transaction(database, () => {
    const sessionId = requiredId(sessionIdInput, 'session id')
    const head = getSessionHistoryLineageHead(database, sessionId)
    const canonical = verifiedMessages ?? materializePosition(database, sessionId, head)
    // A newly moved head can exclude sparse rows from the former prefix. Prune
    // those identities before attempting to read any payload through the new head.
    const projection = database.prepare(`
      SELECT id, history_sequence AS historySequence, is_complete AS isComplete
      FROM messages WHERE session_id = ?
    `).all(sessionId) as { id: string; historySequence: number; isComplete: number }[]
    const canonicalById = new Map(canonical.map((message) => [message.id, message]))
    const canonicalBySequence = new Map(
      canonical.map((message) => [message.historySequence, message]),
    )
    for (const message of projection) {
      const canonicalAtSequence = canonicalBySequence.get(message.historySequence)
      if (
        (message.isComplete && !canonicalById.has(message.id))
        || (canonicalAtSequence && canonicalAtSequence.id !== message.id)
      ) {
        database.prepare('DELETE FROM messages WHERE session_id = ? AND id = ?')
          .run(sessionId, message.id)
      }
    }
    canonical.forEach((message) => writeCompletedProjectionMessage(database, message))
    return head
  })
}

interface HistoryForkBase {
  readonly position: SessionHistoryPosition | null
  readonly replayMessages: readonly ReturnType<typeof normalizeSessionHistoryLineageMessage>[]
  readonly replayImageOwners?: ReadonlyMap<string, readonly [string, number]>
}

export interface SessionHistoryResolvedPrefix extends HistoryForkBase {}

export interface SessionHistoryExternalReference {
  readonly sourceRolloutId: string
  readonly referencingRolloutId: string
  readonly referencingSessionId: string
}

function collapseEmptyHistoryPosition(
  database: Database.Database,
  initial: SessionHistoryPosition | null,
): SessionHistoryPosition | null {
  let position = initial
  while (position?.endOrdinalExclusive === 0) {
    const rollout = readRollout(database, position.rolloutId)
    position = rollout.historyBaseRolloutId
      ? {
          rolloutId: rollout.historyBaseRolloutId,
          endOrdinalExclusive: rollout.historyBaseEndOrdinalExclusive!,
        }
      : null
  }
  return position
}

function historyForkBaseBeforeSequence(
  database: Database.Database,
  sessionId: string,
  current: SessionHistoryLineageHead,
  historySequence: number,
  verifiedLastSequence?: number,
  copyPackedReplay = false,
): HistoryForkBase {
  if (!Number.isSafeInteger(historySequence) || historySequence < 1) {
    throw new Error('Session history fork boundary is invalid.')
  }
  // Core has already verified this head against its message projection in the
  // same transaction. Other callers still validate the canonical payloads here.
  const lastSequence = verifiedLastSequence ?? materializePosition(database, sessionId, current).at(-1)?.historySequence ?? 0
  if (historySequence > lastSequence + 1) {
    throw new Error('Session history fork boundary is outside the current rollout.')
  }
  let position = collapseEmptyHistoryPosition(database, current)
  if (historySequence === lastSequence + 1) return { position, replayMessages: [] }

  const firstExcluded = database.prepare(`
    SELECT entry_ordinal FROM ${SESSION_HISTORY_ENTRIES_TABLE}
    WHERE rollout_id = ? AND entry_ordinal < ? AND history_sequence >= ?
    ORDER BY entry_ordinal LIMIT 1
  `).pluck()
  const lateEntries = database.prepare(`
    SELECT message_id AS id, history_sequence AS sequence FROM ${SESSION_HISTORY_ENTRIES_TABLE}
    WHERE rollout_id = ? AND entry_ordinal >= ? AND entry_ordinal < ? AND history_sequence < ?
  `)
  const late = new Map<number, string>()
  let cut = false
  for (const { rollout, endOrdinalExclusive } of resolveLineageFrames(database, sessionId, current)) {
    const start = cut ? 0 : firstExcluded.get(rollout.rolloutId, endOrdinalExclusive, historySequence) as number | undefined
    if (start === undefined) continue
    if (!cut) {
      position = collapseEmptyHistoryPosition(database, { rolloutId: rollout.rolloutId, endOrdinalExclusive: start })
      cut = true
    }
    for (const row of lateEntries.iterate(rollout.rolloutId, start, endOrdinalExclusive, historySequence) as Iterable<{ id: string; sequence: number }>) {
      late.set(row.sequence, row.id)
    }
  }
  // Only late versions (e.g. a completed tool batch) can differ from the
  // borrowed prefix. Ordinary tail truncation touches no retained bodies.
  const replayMessages: HistoryForkBase['replayMessages'][number][] = []
  const baseOwner = position && late.size ? readRollout(database, position.rolloutId).sessionId : sessionId
  const replayImageOwners = new Map<string, readonly [string, number]>()
  for (const [, messageId] of [...late].sort(([left], [right]) => left - right)) {
    if (copyPackedReplay) {
      const entry = readPackedSessionHistoryMessageAtPosition(database, { sessionId, position: current, messageId })
      if (!entry) throw new SessionHistoryLineageIntegrityError('Late history entry is missing.')
      const base = position && readPackedSessionHistoryMessageAtPosition(database, { sessionId: baseOwner, position, messageId })
      if (!base || !sessionHistoryMessagesEqual(base.message, entry.message)) {
        replayMessages.push(entry.message)
        replayImageOwners.set(messageId, entry.owner)
      }
      continue
    }
    const message = readSessionHistoryMessageAtPosition(database, { sessionId, position: current, messageId })
    if (!message) throw new SessionHistoryLineageIntegrityError('Late history entry is missing.')
    const base = position && readSessionHistoryMessageAtPosition(database, { sessionId: baseOwner, position, messageId })
    if (!base || !sessionHistoryMessagesEqual(base, message)) replayMessages.push(message)
  }
  return { position, replayMessages, ...(replayImageOwners.size ? { replayImageOwners } : {}) }
}

/**
 * Resolves the immutable HistoryPosition for the logical prefix before a
 * history sequence. Rare late snapshots are returned as replay items because
 * an ordinal position alone cannot represent them without including newer
 * entries from the same rollout.
 */
export function resolveSessionHistoryPrefixBeforeSequence(
  database: Database.Database,
  input: {
    sessionId: string
    historySequenceExclusive: number
    /** Only from a full Core validation in this same transaction. */
    verifiedLastSequence?: number
    copyPackedReplay?: boolean
  },
): SessionHistoryResolvedPrefix {
  if ((input.verifiedLastSequence !== undefined || input.copyPackedReplay) && !database.inTransaction) throw new Error('Verified history requires its read transaction.')
  ensureSessionHistoryLineageSchema(database)
  const sessionId = requiredId(input.sessionId, 'session id')
  const current = getSessionHistoryLineageHead(database, sessionId)
  return historyForkBaseBeforeSequence(
    database,
    sessionId,
    current,
    input.historySequenceExclusive,
    input.verifiedLastSequence,
    input.copyPackedReplay,
  )
}

/**
 * Creates a target-owned current rollout whose immutable prefix is shared
 * through a HistoryPosition. Canonical snapshots are session-neutral, so only
 * exceptional late snapshots need to be replayed into the target suffix.
 */
export function initializeSessionHistoryLineageFromHistoryPosition(
  database: Database.Database,
  input: {
    sessionId: string
    historyBase: SessionHistoryPosition | null
    replayMessages?: readonly SessionHistoryLineageMessage[]
    replayImageOwners?: HistoryForkBase['replayImageOwners']
    operation?: SessionHistoryLineageOperation
    originSessionId?: string
    originRolloutId?: string
    boundaryMessageId?: string
    now?: number
  },
): SessionHistoryLineageHead {
  return transaction(database, () => {
    ensureSessionHistoryLineageSchema(database)
    const sessionId = requiredId(input.sessionId, 'session id')
    if (!sessionExists(database, sessionId)) {
      throw new Error(`Session "${sessionId}" does not exist.`)
    }
    if (readHead(database, sessionId)) {
      throw new SessionHistoryLineageConflictError(
        `Session "${sessionId}" already has a history rollout.`,
      )
    }
    const historyBase = input.historyBase
      ? {
          rolloutId: requiredId(input.historyBase.rolloutId, 'history base rollout id'),
          endOrdinalExclusive: input.historyBase.endOrdinalExclusive,
        }
      : null
    if (historyBase) {
      const sourceOwner = readRollout(database, historyBase.rolloutId).sessionId
      resolveLineageFrames(database, sourceOwner, historyBase)
    }
    const replayMessages = (input.replayMessages ?? []).map((message) => {
      const normalized = normalizeSessionHistoryLineageMessage({
        ...message,
        sessionId,
      })
      if (!normalized.isComplete) {
        throw new Error('Only completed messages can be replayed into session history.')
      }
      return normalized
    })
    const now = nowTimestamp(input.now)
    const rolloutId = randomUUID()
    database.prepare(`
      INSERT INTO ${SESSION_HISTORY_ROLLOUTS_TABLE} (
        rollout_id,
        session_id,
        history_base_rollout_id,
        history_base_end_ordinal_exclusive,
        created_from_rollout_id,
        operation_kind,
        boundary_message_id,
        origin_session_id,
        origin_rollout_id,
        schema_version,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rolloutId,
      sessionId,
      historyBase?.rolloutId ?? null,
      historyBase?.endOrdinalExclusive ?? null,
      historyBase?.rolloutId ?? null,
      input.operation ?? 'branch_reference',
      input.boundaryMessageId ?? null,
      input.originSessionId ?? null,
      input.originRolloutId ?? historyBase?.rolloutId ?? null,
      SESSION_HISTORY_LINEAGE_SCHEMA_VERSION,
      now,
    )
    replayMessages.forEach((message, ordinal) => {
      const owner = input.replayImageOwners?.get(message.id)
      if (!owner) {
        insertEntry(database, rolloutId, ordinal, message, now)
        return
      }
      // Copy the immutable version and its CAS links together. No replayed
      // bytes need to cross the JS heap, including late tool settlements.
      const copied = database.prepare(`INSERT INTO ${SESSION_HISTORY_ENTRIES_TABLE}
        (rollout_id, entry_ordinal, message_id, history_sequence, item_kind, payload_json, created_at)
        SELECT ?, ?, message_id, history_sequence, item_kind, payload_json, ? FROM ${SESSION_HISTORY_ENTRIES_TABLE}
        WHERE rollout_id=? AND entry_ordinal=? AND message_id=? AND history_sequence=? AND item_kind=?`)
        .run(rolloutId, ordinal, now, ...owner, message.id, message.historySequence, SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND)
      if (copied.changes !== 1) throw new SessionHistoryLineageIntegrityError('Missing packed history replay binding.')
      database.prepare(`INSERT INTO history_image_refs(owner, slot_key, digest)
        SELECT ?, ?, digest FROM history_image_refs WHERE owner=? AND slot_key=?`).run(rolloutId, ordinal, ...owner)
      database.prepare(`INSERT INTO ${HISTORY_TEXT_REFS_TABLE}(owner, slot_key, digest)
        SELECT ?, ?, digest FROM ${HISTORY_TEXT_REFS_TABLE} WHERE owner=? AND slot_key=?`).run(rolloutId, ordinal, ...owner)
    })
    database.prepare(`
      INSERT INTO ${SESSION_HISTORY_HEADS_TABLE} (
        session_id,
        current_rollout_id,
        updated_at
      ) VALUES (?, ?, ?)
    `).run(sessionId, rolloutId, now)
    return publicHead(database, readHead(database, sessionId)!)
  })
}

export function listSessionHistoryExternalReferences(
  database: Database.Database,
  ownerSessionIdInputs: readonly string[],
): SessionHistoryExternalReference[] {
  const ownerSessionIds = [...new Set(ownerSessionIdInputs.map((sessionId) => (
    requiredId(sessionId, 'session id')
  )))]
  if (ownerSessionIds.length === 0) return []
  const placeholders = ownerSessionIds.map(() => '?').join(', ')
  return database.prepare(`
    SELECT
      source.rollout_id AS sourceRolloutId,
      child.rollout_id AS referencingRolloutId,
      child.session_id AS referencingSessionId
    FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} AS source
    INNER JOIN ${SESSION_HISTORY_ROLLOUTS_TABLE} AS child
      ON child.history_base_rollout_id = source.rollout_id
    WHERE source.session_id IN (${placeholders})
      AND child.session_id NOT IN (${placeholders})
    ORDER BY child.created_at ASC, child.rollout_id ASC
  `).all(...ownerSessionIds, ...ownerSessionIds) as SessionHistoryExternalReference[]
}

export function assertSessionHistoryLineageDeletable(
  database: Database.Database,
  ownerSessionIdInputs: readonly string[],
): void {
  ensureSessionHistoryLineageSchema(database)
  for (const sessionId of ownerSessionIdInputs) {
    requiredId(sessionId, 'session id')
  }
}

/**
 * Removes immutable rollouts that are no longer reachable from any active
 * session head. This is intentionally restricted to destructive lifecycle
 * boundaries after runtime authority is quiesced: ordinary forks may have
 * transaction-scoped HistoryPositions in flight and never invoke this GC.
 * Cross-session HistoryPosition bases remain alive without retaining their
 * source session row.
 */
export function garbageCollectUnreachableSessionHistoryRollouts(
  database: Database.Database,
): number {
  consumePendingUsageBeforePrune(database)
  ensureSessionHistoryLineageSchema(database)
  const deleted = database.prepare(`
    WITH RECURSIVE reachable_rollouts(rollout_id) AS (
      SELECT current_rollout_id
      FROM ${SESSION_HISTORY_HEADS_TABLE}
      UNION
      SELECT source_rollout_id FROM ${SESSION_HISTORY_REWINDS_TABLE}
      UNION
      SELECT rollout.history_base_rollout_id
      FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} AS rollout
      INNER JOIN reachable_rollouts AS reachable
        ON rollout.rollout_id = reachable.rollout_id
      WHERE rollout.history_base_rollout_id IS NOT NULL
    )
    DELETE FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}
    WHERE rollout_id NOT IN (SELECT rollout_id FROM reachable_rollouts)
  `).run()
  return deleted.changes
}

/**
 * Deletes one session's history that no head, rewind record or history base
 * references any more. Unlike the lifecycle GC it also trims a sealed rollout's
 * unreferenced tail: a replaced version lives after the ordinal its successor
 * borrowed as a base. References are collected across all sessions because a
 * branch may borrow this session's prefix. The caller holds the session's
 * history mutation lease inside one SQLite transaction, so no position
 * resolved elsewhere can be in flight against these rows.
 */
export function pruneUnreferencedSessionHistory(
  database: Database.Database,
  sessionIdInput: string,
): void {
  const sessionId = requiredId(sessionIdInput, 'session id')
  consumePendingUsageBeforePrune(database, sessionId)
  ensureSessionHistoryLineageSchema(database)
  const rollouts = database.prepare(`
    SELECT rollout_id AS rolloutId, session_id AS sessionId,
      history_base_rollout_id AS baseId, history_base_end_ordinal_exclusive AS baseEnd
    FROM ${SESSION_HISTORY_ROLLOUTS_TABLE}
  `).all() as Array<{ rolloutId: string; sessionId: string; baseId: string | null; baseEnd: number | null }>
  const byId = new Map(rollouts.map((rollout) => [rollout.rolloutId, rollout]))
  const heads = new Set((database.prepare(`SELECT current_rollout_id AS rolloutId FROM ${SESSION_HISTORY_HEADS_TABLE}`)
    .all() as Array<{ rolloutId: string }>).map((head) => head.rolloutId))
  // Exclusive end referenced per rollout; a head keeps everything it has appended.
  const referenced = new Map<string, number>()
  const pending: string[] = []
  const reference = (rolloutId: string, end: number) => {
    const previous = referenced.get(rolloutId)
    if (previous === undefined) pending.push(rolloutId)
    if (previous === undefined || previous < end) referenced.set(rolloutId, end)
  }
  for (const rolloutId of heads) reference(rolloutId, Number.MAX_SAFE_INTEGER)
  for (const source of database.prepare(`
    SELECT source_rollout_id AS rolloutId, source_end_ordinal_exclusive AS endOrdinalExclusive
    FROM ${SESSION_HISTORY_REWINDS_TABLE}
  `).all() as Array<{ rolloutId: string; endOrdinalExclusive: number }>) reference(source.rolloutId, source.endOrdinalExclusive)
  // Materializing any position of a rollout reads its whole borrowed base prefix.
  while (pending.length) {
    const rollout = byId.get(pending.pop()!)
    if (rollout?.baseId && rollout.baseEnd !== null) reference(rollout.baseId, rollout.baseEnd)
  }
  const deleteEntries = database.prepare(`DELETE FROM ${SESSION_HISTORY_ENTRIES_TABLE} WHERE rollout_id = ? AND entry_ordinal >= ?`)
  const deleteRollout = database.prepare(`DELETE FROM ${SESSION_HISTORY_ROLLOUTS_TABLE} WHERE rollout_id = ?`)
  for (const rollout of rollouts) {
    if (rollout.sessionId !== sessionId || heads.has(rollout.rolloutId)) continue
    const end = referenced.get(rollout.rolloutId)
    deleteEntries.run(rollout.rolloutId, end ?? 0)
    if (end === undefined) deleteRollout.run(rollout.rolloutId)
  }
}

export function forkSessionHistoryRollout(
  database: Database.Database,
  input: {
    sessionId: string
    baseHistorySequenceExclusive?: number | null
    /** Last sequence of the current lineage verified in the caller's transaction. */
    verifiedLastSequence?: number
    operation: SessionHistoryLineageOperation
    boundaryMessageId?: string
    /** Explicit archived base used by reversible Host history operations. */
    historyBase?: SessionHistoryPosition
    now?: number
  },
): SessionHistoryLineageHead {
  return transaction(database, () => {
    const sessionId = requiredId(input.sessionId, 'session id')
    const now = nowTimestamp(input.now)
    const current = getSessionHistoryLineageHead(database, sessionId)
    if (input.historyBase) resolveLineageFrames(database, sessionId, input.historyBase)
    const forkBase = input.historyBase
      ? { position: input.historyBase, replayMessages: [] }
      : input.baseHistorySequenceExclusive === undefined
      || input.baseHistorySequenceExclusive === null
      ? {
          position: collapseEmptyHistoryPosition(
            database,
            materializePosition(database, sessionId, current).length > 0
              ? { rolloutId: current.rolloutId, endOrdinalExclusive: current.endOrdinalExclusive }
              : null,
          ),
          replayMessages: [],
        }
      : historyForkBaseBeforeSequence(
          database,
          sessionId,
          current,
          input.baseHistorySequenceExclusive,
          input.verifiedLastSequence,
        )
    const base = forkBase.position
    const rolloutId = randomUUID()
    database.prepare(`
      INSERT INTO ${SESSION_HISTORY_ROLLOUTS_TABLE} (
        rollout_id,
        session_id,
        history_base_rollout_id,
        history_base_end_ordinal_exclusive,
        created_from_rollout_id,
        operation_kind,
        boundary_message_id,
        schema_version,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rolloutId,
      sessionId,
      base?.rolloutId ?? null,
      base?.endOrdinalExclusive ?? null,
      current.rolloutId,
      input.operation,
      input.boundaryMessageId ?? null,
      SESSION_HISTORY_LINEAGE_SCHEMA_VERSION,
      now,
    )
    const changed = database.prepare(`
      UPDATE ${SESSION_HISTORY_HEADS_TABLE}
      SET current_rollout_id = ?, updated_at = ?
      WHERE session_id = ? AND current_rollout_id = ?
    `).run(rolloutId, now, sessionId, current.rolloutId)
    if (changed.changes !== 1) {
      throw new SessionHistoryLineageConflictError('Session history head changed during rollout switch.')
    }
    database.prepare(`
      UPDATE ${SESSION_HISTORY_ROLLOUTS_TABLE}
      SET sealed_at = COALESCE(sealed_at, ?)
      WHERE rollout_id = ?
    `).run(now, current.rolloutId)
    forkBase.replayMessages.forEach((message, ordinal) => {
      insertEntry(database, rolloutId, ordinal, message, now)
    })
    return publicHead(database, readHead(database, sessionId)!)
  })
}

export function resetSessionHistoryLineage(
  database: Database.Database,
  sessionIdInput: string,
  now?: number,
): SessionHistoryLineageHead {
  return transaction(database, () => {
    const sessionId = requiredId(sessionIdInput, 'session id')
    getSessionHistoryLineageHead(database, sessionId)
    consumePendingUsageBeforePrune(database, sessionId)
    // Explicit history clearing owns archived rewinds as well as the live projection.
    database.prepare(`DELETE FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE session_id = ?`).run(sessionId)
    database.prepare(`DELETE FROM ${SESSION_HISTORY_HEADS_TABLE} WHERE session_id = ?`)
      .run(sessionId)
    garbageCollectUnreachableSessionHistoryRollouts(database)
    return initializeEmptySessionHistoryLineage(database, {
      sessionId,
      now,
    })
  })
}

export { ensureSessionHistoryLineageSchema }
export type { SessionHistoryLineageMessage }
