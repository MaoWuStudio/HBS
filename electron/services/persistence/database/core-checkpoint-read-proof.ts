// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import {
  isModelVisibleMessage,
  iterateJson,
  readHarnessNestedToolSource,
  type HarnessMessage,
  type HarnessNestedToolSource,
  type HarnessSessionSnapshot,
  type HarnessToolCall,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'

import { requireContextCompactionSessionHistoryState } from './context-compaction-schema'
import { getSessionHistoryLineageHead, readSessionHistoryEntryPositions, type SessionHistoryPosition } from './session-history-lineage'

const proofs = 'hbs_core_checkpoint_read_proofs'
const payloads = 'hbs_core_checkpoint_read_proof_payloads'
const proofSessionId = 'CAST(session_id AS TEXT)'
const sessionTables = [
  ['messages', 'session_id'],
  ['session_history_heads', 'session_id'],
  ['context_compaction_session_history_state', 'session_id'],
  ['hbs_harness_core_session_state', 'session_id'],
  ['hbs_harness_core_turns', 'session_id'],
  ['hbs_harness_core_turn_outputs', 'session_id'],
  ['hbs_harness_core_context_checkpoints', 'session_id'],
  ['message_image_refs', 'owner'],
  ['message_text_refs', 'owner'],
] as const
const triggers = new Map<string, string>()
const watchedTables = new Set<string>([proofs, payloads])

function invalidate(table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', scope: string): void {
  watchedTables.add(table)
  const name = `hbs_checkpoint_proof_${table}_${event.toLowerCase()}`
  const visible = `valid = 1 AND (${scope})`
  triggers.set(name, `CREATE TRIGGER ${name} BEFORE ${event} ON ${table}
    WHEN EXISTS (SELECT 1 FROM ${proofs} WHERE ${visible}) BEGIN
    UPDATE ${proofs} SET valid = 0 WHERE ${visible}; END`)
}

for (const [table, column] of sessionTables) {
  invalidate(table, 'INSERT', `${proofSessionId} = NEW.${column}`)
  invalidate(table, 'UPDATE', `${proofSessionId} IN (OLD.${column}, NEW.${column})`)
  invalidate(table, 'DELETE', `${proofSessionId} = OLD.${column}`)
}
invalidate('sessions', 'INSERT', `${proofSessionId} = NEW.id`)
// The product session keeps settings and activity separately from the Core
// transcript. Only its ownership/profile boundary and visible-count invariant
// contribute to the proof. A malformed metadata write always revokes it.
export const CORE_SESSION_CHANGED_SQL = `OLD.id IS NOT NEW.id OR OLD.message_count IS NOT NEW.message_count OR CASE
    WHEN OLD.metadata IS NEW.metadata THEN 0
    WHEN json_valid(OLD.metadata) <> 1 OR json_valid(NEW.metadata) <> 1 THEN 1
    WHEN json_type(OLD.metadata) <> 'object' OR json_type(NEW.metadata) <> 'object' THEN 1
    ELSE json_extract(OLD.metadata, '$.harnessSessionTranscriptOwnerV1')
        IS NOT json_extract(NEW.metadata, '$.harnessSessionTranscriptOwnerV1')
      OR json_extract(OLD.metadata, '$.hbsHarnessCoreSessionProfileV1')
        IS NOT json_extract(NEW.metadata, '$.hbsHarnessCoreSessionProfileV1')
      OR EXISTS (SELECT 1 FROM json_each(OLD.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
      OR EXISTS (SELECT 1 FROM json_each(NEW.metadata)
        WHERE key IN ('harnessSessionTranscriptOwnerV1', 'hbsHarnessCoreSessionProfileV1')
        GROUP BY key HAVING count(*) > 1)
  END`
invalidate('sessions', 'UPDATE', `${proofSessionId} IN (OLD.id, NEW.id) AND (
  ${CORE_SESSION_CHANGED_SQL}
)`)
invalidate('sessions', 'DELETE', `${proofSessionId} = OLD.id`)

// Forks can hold fixed references across session owners. A historical write
// can affect any descendant. Appending past a frozen prefix affects its owner.
invalidate('session_history_entries', 'INSERT', `${proofSessionId} = (
  SELECT session_id FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id
) OR EXISTS (SELECT 1 FROM session_history_entries
  WHERE rollout_id = NEW.rollout_id AND entry_ordinal >= NEW.entry_ordinal)`)
invalidate('session_history_entries', 'UPDATE', '1')
invalidate('session_history_entries', 'DELETE', '1')
invalidate('session_history_rollouts', 'INSERT', 'EXISTS (SELECT 1 FROM session_history_rollouts WHERE rollout_id = NEW.rollout_id)')
invalidate('session_history_rollouts', 'UPDATE', '1')
invalidate('session_history_rollouts', 'DELETE', '1')
// The just-appended image belongs to its owner. Existing descendants are
// affected only if their frozen base includes that specific entry ordinal.
invalidate('history_image_refs', 'INSERT', `${proofSessionId} IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
)`)
for (const event of ['UPDATE', 'DELETE'] as const) {
  invalidate('history_image_refs', event, '1')
}
invalidate('session_image_blobs', 'INSERT', `EXISTS (SELECT 1 FROM session_image_blobs
  WHERE digest = NEW.digest AND bytes IS NOT NEW.bytes)`)
invalidate('session_image_blobs', 'UPDATE', '1')
invalidate('session_image_blobs', 'DELETE', '1')
invalidate('history_text_refs', 'INSERT', `${proofSessionId} IN (
  WITH RECURSIVE dependents(rollout_id) AS (
    SELECT NEW.owner
    UNION
    SELECT child.rollout_id FROM session_history_rollouts child
    JOIN dependents parent ON child.history_base_rollout_id = parent.rollout_id
    WHERE parent.rollout_id <> NEW.owner OR child.history_base_end_ordinal_exclusive > NEW.slot_key
  ) SELECT session_id FROM session_history_rollouts WHERE rollout_id IN (SELECT rollout_id FROM dependents)
)`)
for (const event of ['UPDATE', 'DELETE'] as const) {
  invalidate('history_text_refs', event, '1')
}
invalidate('session_text_blobs', 'INSERT', `EXISTS (SELECT 1 FROM session_text_blobs
  WHERE digest = NEW.digest AND (encoding IS NOT NEW.encoding OR raw_byte_length IS NOT NEW.raw_byte_length OR bytes IS NOT NEW.bytes))`)
invalidate('session_text_blobs', 'UPDATE', '1')
invalidate('session_text_blobs', 'DELETE', '1')
for (const event of ['INSERT', 'UPDATE', 'DELETE'] as const) {
  const scope = event === 'INSERT' ? 'session_id = NEW.session_id'
    : event === 'DELETE' ? 'session_id = OLD.session_id' : 'session_id IN (OLD.session_id, NEW.session_id)'
  invalidate(payloads, event, scope)
}

/** Layout maintenance can reinstall these exact application-owned triggers at the atomic table swap. */
export function ownsCheckpointImageTrigger(name: string, sql: string): boolean {
  return name.startsWith('hbs_checkpoint_proof_session_image_blobs_') && triggers.get(name) === sql
}

function installedTriggers(database: Database.Database): Map<string, string> {
  const rows = database.prepare(`SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'
    AND name IN (${Array.from(triggers, () => '?').join(', ')})`).all(...triggers.keys()) as { name: string; sql: string }[]
  return new Map(rows.map(row => [row.name, row.sql]))
}

/** Derived witnesses only. Installing this table never rewrites a transcript. */
export function ensureCoreCheckpointReadProofSchema(database: Database.Database): void {
  if (database.readonly) return
  const tables = database.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table'").pluck().all()
  if ([...watchedTables].some(table => table !== proofs && table !== payloads && !tables.includes(table))) return
  database.exec(`CREATE TABLE IF NOT EXISTS ${payloads} (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    checkpoint_id TEXT NOT NULL, source_message_count INTEGER NOT NULL, prefix_json TEXT NOT NULL
  )`)
  database.exec(`CREATE TABLE IF NOT EXISTS ${proofs} (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    valid INTEGER NOT NULL,
    schema_cookie INTEGER NOT NULL,
    core_revision INTEGER NOT NULL,
    history_revision INTEGER NOT NULL,
    next_sequence INTEGER NOT NULL,
    visible_message_count INTEGER NOT NULL,
    rollout_id TEXT NOT NULL,
    end_ordinal_exclusive INTEGER NOT NULL,
    checkpoint_id TEXT NOT NULL,
    source_message_count INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_hbs_checkpoint_valid_session
    ON ${proofs}(${proofSessionId}) WHERE valid = 1;`)
  const installed = installedTriggers(database)
  if ([...triggers].every(([name, sql]) => installed.get(name) === sql)) return
  // Historic proof cannot be trusted across an interval without all guards.
  database.exec(`UPDATE ${proofs} SET valid = 0 WHERE valid = 1`)
  for (const [name, sql] of triggers) {
    if (installed.get(name) === sql) continue
    database.exec(`DROP TRIGGER IF EXISTS main.${name}`)
    database.exec(sql)
  }
}

const checkedSchema = new WeakMap<Database.Database, Readonly<{ main: number; temp: number; allowed: boolean }>>()

function proofSchemaCookie(database: Database.Database): number | undefined {
  if (!database.inTransaction || database.pragma('foreign_keys', { simple: true }) !== 1) return
  const main = database.pragma('main.schema_version', { simple: true }) as number
  const temp = database.pragma('temp.schema_version', { simple: true }) as number
  const cached = checkedSchema.get(database)
  if (cached?.main === main && cached.temp === temp) return cached.allowed ? main : undefined

  const exists = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(proofs)
  const shadow = database.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view')
    AND name IN (${Array.from(watchedTables, () => '?').join(', ')}) LIMIT 1`).get(...watchedTables)
  const installed = exists && !shadow ? installedTriggers(database) : undefined
  const allowed = Boolean(installed && [...triggers].every(([name, sql]) => installed.get(name) === sql))
  checkedSchema.set(database, { main, temp, allowed })
  return allowed ? main : undefined
}

export interface CoreCheckpointMessageShape extends Pick<HarnessMessage, 'id' | 'role' | 'createdAt' | 'delivery' | 'modelVisibility' | 'toolResult'> {
  readonly historySequence: number
  readonly keys: readonly (keyof HarnessMessage)[]
  readonly modelVisible: boolean
  readonly digest: string
  readonly toolCalls?: readonly Pick<HarnessToolCall, 'id' | 'name' | 'async'>[]
  readonly nestedSource?: HarnessNestedToolSource
  readonly branchProjection?: CoreCheckpointBranchProjectionWitness
}

export interface CoreCheckpointBranchProjectionWitness {
  readonly rolloutId: string
  readonly entryOrdinal: number
  readonly digest: string
  readonly preview: string
  readonly packedDigest?: string
  readonly eligible: boolean
  readonly hasToolCalls: boolean
}

export interface CoreCheckpointReadProofStamp {
  readonly coreRevision: number
  readonly historyRevision: number
  readonly nextSequence: number
  readonly visibleMessageCount: number
  readonly checkpointId: string
  readonly sourceMessageCount: number
  readonly position: SessionHistoryPosition
}

export interface CoreCheckpointReadProof extends CoreCheckpointReadProofStamp {
  readonly prefixJson: string
  readonly prefix: readonly CoreCheckpointMessageShape[]
}

interface ProofRow extends Omit<CoreCheckpointReadProofStamp, 'position'> {
  readonly rolloutId: string
  readonly endOrdinalExclusive: number
  readonly prefixJson?: string
}

function readProofRow(database: Database.Database, sessionId: string, revision: number, includePrefix: boolean): ProofRow | undefined {
  const cookie = proofSchemaCookie(database)
  if (cookie === undefined) return
  return database.prepare(`SELECT
    core_revision AS coreRevision, history_revision AS historyRevision, next_sequence AS nextSequence,
    visible_message_count AS visibleMessageCount, checkpoint_id AS checkpointId,
    source_message_count AS sourceMessageCount, rollout_id AS rolloutId,
    end_ordinal_exclusive AS endOrdinalExclusive ${includePrefix ? ', prefix_json AS prefixJson' : ''}
    FROM ${proofs} ${includePrefix ? `JOIN ${payloads} USING (session_id, checkpoint_id, source_message_count)` : ''}
    WHERE session_id = ? AND core_revision = ? AND schema_cookie = ? AND valid = 1
  `).get(sessionId, revision, cookie) as ProofRow | undefined
}

function stamp(row: ProofRow): CoreCheckpointReadProofStamp {
  return {
    coreRevision: row.coreRevision,
    historyRevision: row.historyRevision,
    nextSequence: row.nextSequence,
    visibleMessageCount: row.visibleMessageCount,
    checkpointId: row.checkpointId,
    sourceMessageCount: row.sourceMessageCount,
    position: { rolloutId: row.rolloutId, endOrdinalExclusive: row.endOrdinalExclusive },
  }
}

export function readCoreCheckpointReadProofStamp(database: Database.Database, sessionId: string, revision: number): CoreCheckpointReadProofStamp | undefined {
  const row = readProofRow(database, sessionId, revision, false)
  return row && stamp(row)
}

export function digestCoreCheckpointMessage(message: HarnessMessage): string {
  const hash = createHash('sha256')
  for (const chunk of iterateJson(message as unknown as JsonValue, true)) hash.update(chunk)
  return hash.digest('hex')
}

export function createCoreCheckpointMessageShape(input: HarnessMessage, index: number, branchProjection?: CoreCheckpointBranchProjectionWitness): CoreCheckpointMessageShape {
  // A previously unsealed deferred row must resolve through its exact
  // archived position before it can establish a new proof.
  const message = Object.getOwnPropertyDescriptor(input, 'content')?.get ? { ...input } : input
  return {
    ...describeVerifiedCoreMessage(message),
    historySequence: index + 1, digest: digestCoreCheckpointMessage(message),
    ...(branchProjection === undefined ? {} : { branchProjection }),
  }
}

export function describeVerifiedCoreMessage(message: HarnessMessage) {
  const nestedSource = readHarnessNestedToolSource(message)
  return {
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    keys: Object.keys(message) as (keyof HarnessMessage)[],
    modelVisible: isModelVisibleMessage(message),
    ...(message.delivery === undefined ? {} : { delivery: message.delivery }),
    ...(message.modelVisibility === undefined ? {} : { modelVisibility: message.modelVisibility }),
    ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls.map(({ id, name, async }) => ({ id, name, ...(async === undefined ? {} : { async }) })) }),
    ...(message.toolResult === undefined ? {} : { toolResult: message.toolResult }),
    ...(nestedSource === undefined ? {} : { nestedSource }),
  }
}

function decodePrefix(value: unknown, count: number): readonly CoreCheckpointMessageShape[] | undefined {
  if (typeof value !== 'string' || !Number.isSafeInteger(count) || count <= 0) return
  let prefix: unknown
  try { prefix = JSON.parse(value) as unknown } catch { return }
  if (!Array.isArray(prefix) || prefix.length !== count || !prefix.every((entry, index) => (
    entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim() && entry.historySequence === index + 1
    && ['system', 'user', 'assistant', 'tool'].includes(entry.role) && Number.isSafeInteger(entry.createdAt)
    && typeof entry.modelVisible === 'boolean' && typeof entry.digest === 'string' && /^(?:packed:)?[a-f0-9]{64}$/u.test(entry.digest)
    && Array.isArray(entry.keys) && entry.keys.every((key: unknown) => typeof key === 'string')
  ))) return
  return prefix as CoreCheckpointMessageShape[]
}

export function readCoreCheckpointReadProof(database: Database.Database, sessionId: string, revision: number): CoreCheckpointReadProof | undefined {
  const row = readProofRow(database, sessionId, revision, true)
  if (!row) return
  const prefix = decodePrefix(row.prefixJson, row.sourceMessageCount)
  if (!prefix) return
  const history = requireContextCompactionSessionHistoryState(database, sessionId)
  const position = getSessionHistoryLineageHead(database, sessionId)
  if (history.revision !== row.historyRevision || history.nextSequence !== row.nextSequence
      || position.rolloutId !== row.rolloutId || position.endOrdinalExclusive !== row.endOrdinalExclusive) return
  return { ...stamp(row), prefix, prefixJson: row.prefixJson! }
}

/** Advance an already checked, unchanged prefix after an authoritative suffix commit. */
export function advanceCoreCheckpointReadProof(
  database: Database.Database,
  sessionId: string,
  revision: number,
  previous: CoreCheckpointReadProofStamp,
): boolean {
  const cookie = proofSchemaCookie(database)
  if (cookie === undefined || revision !== previous.coreRevision + 1) return false
  const history = requireContextCompactionSessionHistoryState(database, sessionId)
  const position = getSessionHistoryLineageHead(database, sessionId)
  if (position.rolloutId !== previous.position.rolloutId || history.nextSequence < previous.nextSequence) return false
  const visible = database.prepare('SELECT message_count FROM sessions WHERE id = ?').pluck().get(sessionId)
  if (typeof visible !== 'number' || !Number.isSafeInteger(visible)) return false
  const updated = database.prepare(`UPDATE ${proofs} SET valid=1, core_revision=@revision,
    history_revision=@historyRevision, next_sequence=@nextSequence, visible_message_count=@visible,
    end_ordinal_exclusive=@endOrdinalExclusive WHERE session_id=@sessionId AND core_revision=@previousRevision
    AND schema_cookie=@cookie AND checkpoint_id=@checkpointId AND source_message_count=@sourceMessageCount
  `).run({ sessionId, revision, historyRevision: history.revision, nextSequence: history.nextSequence, visible,
    endOrdinalExclusive: position.endOrdinalExclusive, previousRevision: previous.coreRevision, cookie,
    checkpointId: previous.checkpointId, sourceMessageCount: previous.sourceMessageCount })
  return updated.changes === 1
}

/** Publish only from the transaction that wrote a complete, validated Core snapshot. */
export function recordCoreCheckpointReadProof(
  database: Database.Database,
  snapshot: HarnessSessionSnapshot,
  previous: CoreCheckpointReadProofStamp | undefined,
  buildShapes: (firstIndex: number, endIndex: number) => readonly CoreCheckpointMessageShape[],
  rewritePrefix?: { proof: CoreCheckpointReadProof; firstChangedSequence: number },
): void {
  const checkpoint = snapshot.contextCheckpoints.reduce<HarnessSessionSnapshot['contextCheckpoints'][number] | undefined>(
    (selected, current) => !selected || current.sourceMessageCount >= selected.sourceMessageCount ? current : selected,
    undefined,
  )
  if (!checkpoint || checkpoint.sourceProjection || checkpoint.sourceMessageCount <= 0) return
  if (previous?.checkpointId === checkpoint.id && previous.sourceMessageCount === checkpoint.sourceMessageCount
      && advanceCoreCheckpointReadProof(database, snapshot.id, snapshot.revision, previous)) return
  const cookie = proofSchemaCookie(database)
  if (cookie === undefined) return
  const history = requireContextCompactionSessionHistoryState(database, snapshot.id)
  if (history.nextSequence !== snapshot.messages.length + 1) return
  const position = getSessionHistoryLineageHead(database, snapshot.id)
  const visible = database.prepare('SELECT message_count FROM sessions WHERE id = ?').pluck().get(snapshot.id)
  if (typeof visible !== 'number' || !Number.isSafeInteger(visible)) return
  const values = {
    sessionId: snapshot.id, coreRevision: snapshot.revision, historyRevision: history.revision, nextSequence: history.nextSequence,
    visibleMessageCount: visible, rolloutId: position.rolloutId, endOrdinalExclusive: position.endOrdinalExclusive,
    checkpointId: checkpoint.id, sourceMessageCount: checkpoint.sourceMessageCount, cookie,
  }
  let retainedPrefix: readonly CoreCheckpointMessageShape[] | undefined
  if (rewritePrefix) {
    const { proof, firstChangedSequence } = rewritePrefix
    const retained = proof.prefix.slice(0, checkpoint.sourceMessageCount)
    if (snapshot.revision === proof.coreRevision + 1 && retained.length === checkpoint.sourceMessageCount
        && firstChangedSequence > retained.length && retained.every((entry, index) => entry.id === snapshot.messages[index]?.id)) {
      // Late tool updates can rebind an otherwise identical message to a new
      // rollout entry. Only carry branch witnesses whose physical anchors survived.
      const bindings = readSessionHistoryEntryPositions(database, snapshot.id, position)
      if (retained.every(entry => {
        const witness = entry.branchProjection
        const binding = bindings.get(entry.historySequence)
        return binding?.messageId === entry.id && (!witness || (binding.position.rolloutId === witness.rolloutId
          && binding.position.endOrdinalExclusive === witness.entryOrdinal + 1))
      })) {
        retainedPrefix = retained
        if (checkpoint.id === proof.checkpointId && checkpoint.sourceMessageCount === proof.sourceMessageCount) {
          const updated = database.prepare(`UPDATE ${proofs} SET valid=1, core_revision=@coreRevision,
            history_revision=@historyRevision, next_sequence=@nextSequence, visible_message_count=@visibleMessageCount,
            rollout_id=@rolloutId, end_ordinal_exclusive=@endOrdinalExclusive
            WHERE session_id=@sessionId AND core_revision=@priorRevision AND schema_cookie=@cookie
              AND checkpoint_id=@checkpointId AND source_message_count=@sourceMessageCount AND EXISTS (
                SELECT 1 FROM ${payloads} WHERE session_id=@sessionId AND checkpoint_id=@checkpointId
                  AND source_message_count=@sourceMessageCount AND prefix_json=@prefixJson)
          `).run({ ...values, priorRevision: proof.coreRevision, prefixJson: proof.prefixJson })
          if (updated.changes === 1) return
        }
      }
    }
  }
  const prefix = snapshot.messages.slice(0, checkpoint.sourceMessageCount)
  const rows = database.prepare(`SELECT id, history_sequence AS sequence FROM messages WHERE session_id = ?
    AND history_sequence <= ? ORDER BY history_sequence`).all(snapshot.id, checkpoint.sourceMessageCount) as { id: string; sequence: number }[]
  if (rows.length !== prefix.length || rows.some((row, index) => row.sequence !== index + 1 || row.id !== prefix[index]?.id)) return
  const priorPrefix = retainedPrefix ?? (previous?.coreRevision === snapshot.revision - 1 && previous.position.rolloutId === position.rolloutId
      && previous.sourceMessageCount <= prefix.length
    ? decodePrefix(database.prepare(`SELECT prefix_json FROM ${proofs} JOIN ${payloads} USING (session_id, checkpoint_id, source_message_count) WHERE session_id = ?
      AND core_revision = ? AND checkpoint_id = ? AND schema_cookie = ?
    `).pluck().get(snapshot.id, previous.coreRevision, previous.checkpointId, cookie), previous.sourceMessageCount)
    : undefined)
  const reused = priorPrefix?.every((shape, index) => shape.id === prefix[index]?.id) ? priorPrefix : []
  const newShapes = buildShapes(reused.length, prefix.length)
  database.prepare(`INSERT INTO ${payloads} VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET checkpoint_id=excluded.checkpoint_id,
      source_message_count=excluded.source_message_count, prefix_json=excluded.prefix_json
    WHERE checkpoint_id IS NOT excluded.checkpoint_id OR source_message_count IS NOT excluded.source_message_count
      OR prefix_json IS NOT excluded.prefix_json
  `).run(snapshot.id, checkpoint.id, checkpoint.sourceMessageCount, JSON.stringify([...reused, ...newShapes]))
  database.prepare(`INSERT INTO ${proofs} VALUES (@sessionId,1,@cookie,@coreRevision,@historyRevision,@nextSequence,
    @visibleMessageCount,@rolloutId,@endOrdinalExclusive,@checkpointId,@sourceMessageCount)
    ON CONFLICT(session_id) DO UPDATE SET valid=1, schema_cookie=excluded.schema_cookie,
      core_revision=excluded.core_revision, history_revision=excluded.history_revision, next_sequence=excluded.next_sequence,
      visible_message_count=excluded.visible_message_count, rollout_id=excluded.rollout_id,
      end_ordinal_exclusive=excluded.end_ordinal_exclusive, checkpoint_id=excluded.checkpoint_id,
      source_message_count=excluded.source_message_count
  `).run(values)
}

/** Rebind the exact representation already copied by an authoritative whole-head fork. */
export function cloneCoreCheckpointReadProofForVerifiedFork(
  database: Database.Database,
  sourceId: string,
  targetId: string,
  sourceRevision: number,
): boolean {
  const cookie = proofSchemaCookie(database)
  if (cookie === undefined || sourceId === targetId) return false
  const source = readCoreCheckpointReadProofStamp(database, sourceId, sourceRevision)
  if (!source) return false
  const history = requireContextCompactionSessionHistoryState(database, targetId)
  if (history.nextSequence !== source.nextSequence) return false
  const target = database.prepare(`SELECT session.message_count AS visibleCount,
    EXISTS (SELECT 1 FROM hbs_harness_core_context_checkpoints cp WHERE cp.session_id = session.id
      AND cp.checkpoint_id = @checkpointId AND cp.source_message_count = @sourceCount) AS checkpointCopied,
    NOT EXISTS (SELECT 1 FROM messages child LEFT JOIN messages parent
      ON parent.session_id = @sourceId AND parent.history_sequence = child.history_sequence AND parent.id = child.id
      WHERE child.session_id = session.id AND parent.id IS NULL) AS sameMessages
    FROM sessions session JOIN hbs_harness_core_session_state core ON core.session_id = session.id
    WHERE session.id = @targetId AND core.revision = 0
  `).get({ sourceId, targetId, checkpointId: source.checkpointId, sourceCount: source.sourceMessageCount }) as
    { visibleCount: number; checkpointCopied: number; sameMessages: number } | undefined
  if (!target?.checkpointCopied || !target.sameMessages || target.visibleCount !== source.visibleMessageCount) return false
  const position = getSessionHistoryLineageHead(database, targetId)
  const copied = database.prepare(`INSERT INTO ${payloads}
    SELECT ?, checkpoint_id, source_message_count, prefix_json FROM ${payloads}
    WHERE session_id = ? AND checkpoint_id = ? AND source_message_count = ?`)
    .run(targetId, sourceId, source.checkpointId, source.sourceMessageCount)
  if (copied.changes !== 1) return false
  const cloned = database.prepare(`INSERT INTO ${proofs}
    SELECT @targetId, 1, @cookie, 0, @historyRevision, @nextSequence, visible_message_count, @rolloutId,
      @endOrdinalExclusive, checkpoint_id, source_message_count
      FROM ${proofs} WHERE session_id = @sourceId AND core_revision = @sourceRevision AND valid = 1
      AND schema_cookie = @cookie
  `).run({ sourceId, targetId, sourceRevision, cookie, historyRevision: history.revision, nextSequence: history.nextSequence,
    rolloutId: position.rolloutId, endOrdinalExclusive: position.endOrdinalExclusive })
  return cloned.changes === 1
}
