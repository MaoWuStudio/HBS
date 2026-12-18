// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { stripProvisionalSessionMetadata } from '@shared/chat/provisionalSessionLifecycle'

import {
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from './hbs-harness-storage-schema'

export const HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY =
  'harnessSessionTranscriptOwnerV1' as const
export const HARNESS_SESSION_TRANSCRIPT_OWNER_SCHEMA_VERSION = 1 as const

export type HarnessSessionTranscriptOwner = 'unassigned_v1' | 'legacy' | 'core_v1'
export type HarnessSessionTranscriptWriter = Exclude<
  HarnessSessionTranscriptOwner,
  'unassigned_v1'
>
export type HarnessSessionTranscriptOwnerSeed = HarnessSessionTranscriptOwner

export interface HarnessSessionTranscriptOwnerMetadata {
  readonly schemaVersion: typeof HARNESS_SESSION_TRANSCRIPT_OWNER_SCHEMA_VERSION
  readonly owner: HarnessSessionTranscriptOwner
}

export interface HarnessSessionMetadataWritePreparation {
  readonly expectedRawMetadata: string | null
  readonly metadataJson: string | null
  readonly owner: HarnessSessionTranscriptOwner
}

type StoredSessionMetadataRow = Readonly<{
  metadata: string | null
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isHarnessSessionTranscriptOwner(
  value: unknown,
): value is HarnessSessionTranscriptOwner {
  return value === 'unassigned_v1' || value === 'legacy' || value === 'core_v1'
}

function isHarnessSessionTranscriptWriter(
  value: unknown,
): value is HarnessSessionTranscriptWriter {
  return value === 'legacy' || value === 'core_v1'
}

/** Stored owner metadata or its owned rows disagree for one durable session. */
export class HarnessSessionTranscriptOwnerIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HarnessSessionTranscriptOwnerIntegrityError'
  }
}

function invalidOwnerMetadata(): never {
  throw new HarnessSessionTranscriptOwnerIntegrityError(
    'harness_session_transcript_owner_metadata_invalid',
  )
}

function requireOwner(value: unknown): HarnessSessionTranscriptOwner {
  if (!isHarnessSessionTranscriptOwner(value)) return invalidOwnerMetadata()
  return value
}

function ownerMetadata(
  owner: HarnessSessionTranscriptOwner,
): Readonly<HarnessSessionTranscriptOwnerMetadata> {
  return Object.freeze({
    schemaVersion: HARNESS_SESSION_TRANSCRIPT_OWNER_SCHEMA_VERSION,
    owner,
  })
}

export function decodeStoredSessionMetadata(
  raw: string | null,
): Record<string, unknown> | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return invalidOwnerMetadata()
  }
  if (!isRecord(parsed)) return invalidOwnerMetadata()
  return parsed
}

// Compare the last metadata bytes in SQLite before bringing a large document
// back across the native boundary. Every call still reads the current row;
// another writer, rollback, corruption or removal cannot reuse a stale owner.
// Keep only the scalar owner, never the mutable metadata used by writers.
const lastDecodedOwner = new WeakMap<Database.Database, {
  raw: Buffer | null
  owner: HarnessSessionTranscriptOwner
  read: Database.Statement
}>()

function readStoredSessionMetadataRow(
  database: Database.Database,
  sessionId: string,
): Readonly<{
  raw: string | null
  decoded: Record<string, unknown> | null
}> {
  const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?')
    .get(sessionId) as StoredSessionMetadataRow | undefined
  if (!row) throw new Error('harness_session_transcript_owner_session_missing')
  return Object.freeze({
    raw: row.metadata,
    decoded: decodeStoredSessionMetadata(row.metadata),
  })
}

/**
 * Strict owner codec. Sessions created before this seam intentionally resolve
 * to the legacy writer only when the reserved key is absent.
 */
export function decodeHarnessSessionTranscriptOwner(
  metadata: Record<string, unknown> | null | undefined,
): HarnessSessionTranscriptOwner {
  if (!metadata || !Object.prototype.hasOwnProperty.call(
    metadata,
    HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  )) return 'legacy'

  const encoded = metadata[HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]
  if (!isRecord(encoded)) return invalidOwnerMetadata()
  const keys = Object.keys(encoded)
  if (
    keys.length !== 2
    || !Object.prototype.hasOwnProperty.call(encoded, 'schemaVersion')
    || !Object.prototype.hasOwnProperty.call(encoded, 'owner')
    || encoded.schemaVersion !== HARNESS_SESSION_TRANSCRIPT_OWNER_SCHEMA_VERSION
  ) return invalidOwnerMetadata()
  return requireOwner(encoded.owner)
}

/** Main-only create seed; renderer-supplied copies of the key are stripped first. */
export function withHarnessSessionTranscriptOwnerSeed(
  metadata: Record<string, unknown> | null | undefined,
  seed: HarnessSessionTranscriptOwnerSeed | undefined,
): Record<string, unknown> | null | undefined {
  if (seed === undefined) return metadata
  const owner = requireOwner(seed)
  return {
    ...(metadata ?? {}),
    [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: ownerMetadata(owner),
  }
}

/** An explicit owner seed must be serialized exactly once and fail closed. */
export function stringifyHarnessTranscriptOwnerSeededMetadata(
  metadata: Record<string, unknown> | null | undefined,
  seed: HarnessSessionTranscriptOwnerSeed,
): string {
  const seeded = withHarnessSessionTranscriptOwnerSeed(metadata, seed)
  try {
    const serialized = JSON.stringify(seeded)
    if (typeof serialized !== 'string') {
      throw new Error('metadata_serialized_to_undefined')
    }
    const parsed = JSON.parse(serialized) as unknown
    if (
      !isRecord(parsed)
      || decodeHarnessSessionTranscriptOwner(parsed) !== seed
    ) {
      throw new Error('metadata_serialized_without_owner')
    }
    return serialized
  } catch (cause) {
    throw new Error(
      'harness_session_transcript_owner_metadata_serialize_failed',
      { cause },
    )
  }
}

function assertOwnerMatchesCoreRows(
  database: Database.Database,
  sessionId: string,
  owner: HarnessSessionTranscriptOwner,
): void {
  if (owner !== 'core_v1' && hasCoreOwnedSessionRows(database, sessionId)) {
    throw new HarnessSessionTranscriptOwnerIntegrityError(
      `harness_session_transcript_owner_core_rows_mismatch:${owner}`,
    )
  }
}

export function resolveHarnessSessionTranscriptOwnerInDatabase(
  database: Database.Database,
  sessionId: string,
): HarnessSessionTranscriptOwner {
  if (!database.inTransaction) {
    return database.transaction(() => resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId))()
  }
  const cached = lastDecodedOwner.get(database)
  const read = cached?.read ?? database.prepare(`
    SELECT CAST(metadata AS BLOB) IS @raw AS unchanged,
      CASE WHEN CAST(metadata AS BLOB) IS @raw THEN NULL ELSE metadata END AS metadata
    FROM sessions WHERE id = @id
  `)
  const row = read.get({ raw: cached?.raw ?? null, id: sessionId }) as
    (StoredSessionMetadataRow & { unchanged: number }) | undefined
  if (!row) throw new Error('harness_session_transcript_owner_session_missing')
  const owner = cached && row.unchanged
    ? cached.owner
    : decodeHarnessSessionTranscriptOwner(decodeStoredSessionMetadata(row.metadata))
  if (!cached || !row.unchanged) lastDecodedOwner.set(database, {
    raw: row.metadata === null ? null : Buffer.from(row.metadata, 'utf8'), owner, read,
  })
  assertOwnerMatchesCoreRows(database, sessionId, owner)
  return owner
}

/** Fail-closed assertion used by every legacy transcript writer. */
export function assertHarnessSessionTranscriptOwnerInDatabase(
  database: Database.Database,
  sessionId: string,
  expectedOwner: HarnessSessionTranscriptOwner,
): void {
  const expected = requireOwner(expectedOwner)
  const actual = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (actual !== expected) {
    throw new HarnessSessionTranscriptOwnerIntegrityError(
      `harness_session_transcript_owner_mismatch:${expected}:${actual}`,
    )
  }
}

type PresenceCheck = readonly [tables: readonly string[], select: string]
const committedTableNames = new WeakMap<Database.Database, { version: number; names: Set<string> }>()

function readTableNames(database: Database.Database) {
  return new Set(database.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table'").pluck().all() as string[])
}

// A version seen inside a rolled-back DDL transaction can be reused. Only
// publish table sets observed in an independently committed read snapshot.
export function primeTranscriptOwnerSchema(database: Database.Database): void {
  if (database.inTransaction) return
  const catalog = database.transaction(() => {
    const version = database.pragma('main.schema_version', { simple: true }) as number
    const previous = committedTableNames.get(database)
    return previous?.version === version ? previous : { version, names: readTableNames(database) }
  })()
  committedTableNames.set(database, catalog)
}

function hasTranscriptEvidence(database: Database.Database, sessionId: string, checks: readonly PresenceCheck[]): boolean {
  const query = (present: readonly PresenceCheck[]) => present.length > 0 && Boolean(database.prepare(
    'SELECT ' + present.map(([, select]) => `EXISTS (${select})`).join(' OR '),
  ).pluck().get({ id: sessionId }))
  const known = committedTableNames.get(database)
  const available = (names: Set<string>) => checks.filter(([tables]) => tables.every(table => names.has(table)))
  if (known && known.version === database.pragma('main.schema_version', { simple: true })) return query(available(known.names))
  // Core tables can be installed lazily. Once present, SQLite validates their
  // names directly. A partial/older schema checks every table that does exist.
  try { return query(checks) }
  catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('no such table:')) throw error
    return query(available(readTableNames(database)))
  }
}

const coreEvidence: PresenceCheck[] = [
  HBS_HARNESS_CORE_SESSION_STATE_TABLE, HBS_HARNESS_CORE_TURNS_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE, HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
].map(table => [[table], `SELECT 1 FROM main.${table} WHERE session_id = @id`])

function hasCoreOwnedSessionRows(database: Database.Database, sessionId: string): boolean {
  return hasTranscriptEvidence(database, sessionId, coreEvidence)
}

export function validateStoredTranscriptOwnerForMetadataWrite(
  database: Database.Database, sessionId: string, metadata: Record<string, unknown> | null,
): HarnessSessionTranscriptOwner {
  const owner = decodeHarnessSessionTranscriptOwner(metadata)
  assertOwnerMatchesCoreRows(database, sessionId, owner)
  if (owner === 'unassigned_v1') assertUnassignedProductHistoryEmpty(database, sessionId)
  return owner
}

/**
 * Prepares a direct `sessions.metadata` replacement without allowing its
 * reserved transcript owner to be added, removed, or changed by the caller.
 * Both the stored record and candidate must survive a strict JSON round-trip.
 */
export function prepareHarnessSessionMetadataWriteInDatabase(
  database: Database.Database,
  sessionId: string,
  candidate: Record<string, unknown> | null,
  preserveKeys: readonly string[] = [],
): Readonly<HarnessSessionMetadataWritePreparation> {
  const stored = readStoredSessionMetadataRow(database, sessionId)
  const owner = validateStoredTranscriptOwnerForMetadataWrite(database, sessionId, stored.decoded)
  const hasExplicitOwner = Boolean(stored.decoded) && Object.prototype.hasOwnProperty.call(
    stored.decoded,
    HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
  )

  let next: Record<string, unknown> | null
  try {
    next = candidate === null ? null : { ...candidate }
    for (const key of preserveKeys) {
      if (stored.decoded && Object.hasOwn(stored.decoded, key)) {
        next ??= {}
        next[key] = stored.decoded[key]
      } else if (next) {
        delete next[key]
      }
    }
    if (preserveKeys.length && next && !Object.keys(next).length) next = null
    if (next) delete next[HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]
    if (hasExplicitOwner) {
      next = {
        ...(next ?? {}),
        [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]:
          stored.decoded?.[HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY],
      }
    }

    const metadataJson = next === null ? null : JSON.stringify(next)
    if (metadataJson !== null && typeof metadataJson !== 'string') {
      throw new Error('metadata_serialized_to_undefined')
    }
    const roundTripped = decodeStoredSessionMetadata(metadataJson)
    if (decodeHarnessSessionTranscriptOwner(roundTripped) !== owner) {
      throw new Error('metadata_serialized_without_owner')
    }
    return Object.freeze({
      expectedRawMetadata: stored.raw,
      metadataJson,
      owner,
    })
  } catch (cause) {
    throw new Error(
      'harness_session_transcript_owner_metadata_serialize_failed',
      { cause },
    )
  }
}

/** Explicitly unassigned sessions are valid only before any writer-owned state exists. */
export function assertEmptyUnassignedHarnessSessionTranscriptInDatabase(
  database: Database.Database,
  sessionId: string,
): void {
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'unassigned_v1')
  assertUnassignedProductHistoryEmpty(database, sessionId)
}

function assertUnassignedProductHistoryEmpty(database: Database.Database, sessionId: string): void {
  const count = database.prepare('SELECT message_count FROM sessions WHERE id = ?').pluck().get(sessionId)
  if (count !== 0 || hasTranscriptEvidence(database, sessionId, [
    [['messages'], 'SELECT 1 FROM main.messages WHERE session_id = @id'],
    [['context_compaction_session_history_state'], `SELECT 1 FROM main.context_compaction_session_history_state
      WHERE session_id = @id AND (next_sequence IS NOT 1 OR revision IS NOT 0)`],
    [['session_history_rollouts', 'session_history_entries'], `SELECT 1 FROM main.session_history_rollouts rollout
      JOIN main.session_history_entries entry ON entry.rollout_id = rollout.rollout_id WHERE rollout.session_id = @id`],
    [['session_history_rollouts'], `SELECT 1 FROM main.session_history_rollouts WHERE session_id = @id
      AND history_base_rollout_id IS NOT NULL AND history_base_end_ordinal_exclusive > 0`],
  ])) {
    throw new HarnessSessionTranscriptOwnerIntegrityError(
      'harness_session_unassigned_transcript_not_empty',
    )
  }
}

/**
 * Transaction-only one-way claim. The explicit unassigned marker and every
 * empty-history invariant are compared in the same SQLite transaction as the
 * writer's first canonical mutation.
 */
export function claimHarnessSessionTranscriptOwnerInDatabase(
  database: Database.Database,
  sessionId: string,
  targetOwner: HarnessSessionTranscriptWriter,
): HarnessSessionTranscriptWriter {
  if (!database.inTransaction) {
    throw new Error('harness_session_transcript_owner_claim_requires_transaction')
  }
  if (!isHarnessSessionTranscriptWriter(targetOwner)) return invalidOwnerMetadata()
  const stored = readStoredSessionMetadataRow(database, sessionId)
  const actual = decodeHarnessSessionTranscriptOwner(stored.decoded)
  if (actual !== 'unassigned_v1') {
    throw new Error(
      `harness_session_transcript_owner_claim_unavailable:${targetOwner}:${actual}`,
    )
  }
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
  // A writer can receive the first turn without a preceding UI finalize (e.g.
  // a newly bound side panel). Retire the draft in the same transaction as
  // the claim, so a failed first write also restores the original draft.
  const serialized = stringifyHarnessTranscriptOwnerSeededMetadata(
    stripProvisionalSessionMetadata(stored.decoded),
    targetOwner,
  )
  const updated = database.prepare(`
    UPDATE sessions
    SET metadata = ?
    WHERE id = ? AND metadata IS ?
  `).run(serialized, sessionId, stored.raw)
  if (updated.changes !== 1) {
    throw new Error('harness_session_transcript_owner_claim_conflict')
  }
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, targetOwner)
  return targetOwner
}

/** Generic product deletion may remove legacy or still-empty unassigned sessions only. */
export function assertHarnessSessionTranscriptOwnerAllowsGenericDeletionInDatabase(
  database: Database.Database,
  sessionId: string,
): void {
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (owner === 'legacy') return
  if (owner === 'unassigned_v1') {
    assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
    return
  }
  throw new Error(`harness_session_transcript_owner_mismatch:legacy:${owner}`)
}
