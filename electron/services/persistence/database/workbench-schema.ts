// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { PREDICTION_HISTORY_SCHEMA_SQL } from './prediction-history-schema'
import { HANDOFF_SCHEMA_SQL } from './handoff-schema'
import type Database from 'better-sqlite3'
import { assertExistingCoreStorageLayout } from './hbs-harness-storage-schema'

import {
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
  ensureContextCompactionSessionSchema,
} from './context-compaction-schema'
import {
  SESSION_HISTORY_ENTRIES_TABLE,
  SESSION_HISTORY_HEADS_TABLE,
  SESSION_HISTORY_ROLLOUTS_TABLE,
  ensureSessionHistoryLineageSchema,
} from './session-history-lineage-schema'

export type WorkbenchSchemaErrorReason =
  | 'incompatible_legacy'
  | 'unknown_format'
  | 'newer_than_supported'

export class WorkbenchSchemaError extends Error {
  readonly code = 'DATABASE_SCHEMA_INCOMPATIBLE' as const
  readonly reason: WorkbenchSchemaErrorReason

  constructor(message: string, reason: WorkbenchSchemaErrorReason) {
    super(message)
    this.name = 'WorkbenchSchemaError'
    this.reason = reason
  }
}

export function isPreReleaseWorkbenchError(error: unknown): boolean {
  return error instanceof WorkbenchSchemaError
    && error.reason === 'incompatible_legacy'
}

function tableExists(database: Database.Database, tableName: string): boolean {
  return Boolean(database.prepare(`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName))
}

function hasDatabaseSchemaFootprint(database: Database.Database): boolean {
  return Boolean(database.prepare(`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE name NOT GLOB 'sqlite_*'
    LIMIT 1
  `).get())
}

function createCurrentSessionCoreTables(database: Database.Database): void {
  database.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER DEFAULT 0,
      metadata TEXT
    );

    CREATE TABLE session_security_instances (
      session_id TEXT PRIMARY KEY,
      instance_id TEXT UNIQUE NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE messages (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      backend_type TEXT,
      model_id TEXT,
      model_label TEXT,
      provider_label TEXT,
      thinking TEXT,
      timestamp INTEGER NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      is_complete INTEGER DEFAULT 1,
      agent_name TEXT,
      segments TEXT,
      tool_calls TEXT,
      attachments TEXT,
      metadata TEXT,
      PRIMARY KEY (session_id, id),
      UNIQUE (session_id, history_sequence),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_messages_session_ts
      ON messages(session_id, timestamp);
  `)
}

function assertCurrentSessionCoreTables(database: Database.Database): void {
  for (const tableName of [
    'sessions',
    'session_security_instances',
    'messages',
    CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
    CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
    MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
    SESSION_HISTORY_ROLLOUTS_TABLE,
    SESSION_HISTORY_ENTRIES_TABLE,
    SESSION_HISTORY_HEADS_TABLE,
  ]) {
    if (!tableExists(database, tableName)) {
      throw new Error(`Workbench database table "${tableName}" is missing.`)
    }
  }
  const messageColumns = database.pragma('table_info(messages)') as Array<{
    readonly name?: unknown
    readonly notnull?: unknown
    readonly pk?: unknown
  }>
  const historySequence = messageColumns.find((column) => column.name === 'history_sequence')
  const primaryKey = messageColumns
    .filter((column) => Number(column.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((column) => column.name)
  const hasHistorySequenceIdentity = (
    database.pragma('index_list(messages)') as Array<{
      readonly name?: unknown
      readonly unique?: unknown
    }>
  ).some((index) => {
    if (
      index.unique !== 1
      || typeof index.name !== 'string'
      || !/^[A-Za-z0-9_]+$/u.test(index.name)
    ) return false
    const columns = database.pragma(`index_info(${index.name})`) as Array<{
      readonly name?: unknown
      readonly seqno?: unknown
    }>
    const names = columns
      .sort((left, right) => Number(left.seqno) - Number(right.seqno))
      .map((column) => column.name)
    return names.length === 2
      && names[0] === 'session_id'
      && names[1] === 'history_sequence'
  })
  if (
    historySequence?.notnull !== 1
    || primaryKey.length !== 2
    || primaryKey[0] !== 'session_id'
    || primaryKey[1] !== 'id'
    || !hasHistorySequenceIdentity
  ) {
    throw new Error('Workbench database messages schema is invalid.')
  }
  // These columns are shared by both legacy and Core message projections.
  // Resolve them at prepare time without scanning a user's sessions.
  database.prepare(`SELECT id, title, created_at, updated_at, message_count, metadata FROM sessions LIMIT 0`)
  database.prepare(`SELECT role, content, backend_type, model_id, model_label, provider_label,
    thinking, timestamp, is_complete, agent_name, segments, tool_calls, attachments, metadata FROM messages LIMIT 0`)
  const rolloutForeignKeys = database.pragma(
    `foreign_key_list(${SESSION_HISTORY_ROLLOUTS_TABLE})`,
  ) as Array<{ from?: unknown; table?: unknown }>
  if (rolloutForeignKeys.some((foreignKey) => (
    foreignKey.from === 'session_id' && foreignKey.table === 'sessions'
  ))) {
    throw new Error('Workbench database rollout ownership still cascades from sessions.')
  }
}

function hasUnmarkedLegacyLayout(database: Database.Database): boolean {
  if (['session_security_instances', SESSION_HISTORY_HEADS_TABLE, SESSION_HISTORY_ENTRIES_TABLE,
    SESSION_HISTORY_ROLLOUTS_TABLE, 'hbs_harness_core_session_state'].some(name => tableExists(database, name))) return false
  const columns = (name: string) => new Map(database.prepare<[string], { name: string; pk: number }>(
    'SELECT name, pk FROM pragma_table_info(?)',
  ).all(name).map(row => [row.name, row.pk]))
  const sessions = columns('sessions')
  const messages = columns('messages')
  return sessions.get('id') === 1 && messages.get('id') === 1 && !messages.has('history_sequence')
    && ['title', 'created_at', 'updated_at', 'message_count', 'metadata'].every(name => sessions.get(name) === 0)
    && ['session_id', 'role', 'content', 'timestamp', 'is_complete'].every(name => messages.get(name) === 0)
    && Boolean(database.prepare(`SELECT 1 FROM pragma_foreign_key_list('messages')
      WHERE "from" = 'session_id' AND "table" = 'sessions' AND "to" = 'id' AND on_delete = 'CASCADE'`).get())
}

function rejectExistingStore(database: Database.Database): never {
  if (tableExists(database, 'workbench_migrations')) {
    throw new WorkbenchSchemaError('Missing workbench format marker.', 'unknown_format')
  }
  if (tableExists(database, 'app_schema_generations')) {
    const markers = database.prepare(
      'SELECT subsystem, generation FROM app_schema_generations',
    ).all() as { subsystem: unknown; generation: unknown }[]
    const known = markers.length === 1 && markers[0]
    if (known && known.subsystem === 'workbench_session_storage'
      && typeof known.generation === 'number' && known.generation > 1) {
      throw new WorkbenchSchemaError('This database requires a newer application.', 'newer_than_supported')
    }
    if (known && tableExists(database, 'sessions') && tableExists(database, 'messages') && (
      (known.subsystem === 'workbench_session_storage' && known.generation === 1)
      || (known.subsystem === 'session_history' && Number.isSafeInteger(known.generation)
        && Number(known.generation) >= 0 && Number(known.generation) <= 11)
    )) {
      throw new WorkbenchSchemaError('Pre-release workbench database.', 'incompatible_legacy')
    }
  } else if (hasUnmarkedLegacyLayout(database)) {
    throw new WorkbenchSchemaError('Unmarked pre-release workbench database.', 'incompatible_legacy')
  }
  throw new WorkbenchSchemaError('Unrecognized workbench database format.', 'unknown_format')
}

// Append only. V0 is the last unversioned session-ledger layout. Even new
// databases follow the same upgrade path. Never use the application version
// or SQLite's schema_version (a DDL change counter) as the on-disk protocol.
const migrations = [
  {
    version: 1,
    name: 'session-ledger-baseline',
    sql: `
      CREATE TABLE workbench_migrations (
        version INTEGER PRIMARY KEY CHECK (version > 0),
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'session-activity-order',
    sql: `
      CREATE TABLE session_activity (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        activity_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      INSERT INTO session_activity
        SELECT id, COALESCE((SELECT MAX(timestamp) FROM messages WHERE session_id = sessions.id), updated_at)
        FROM sessions;
      CREATE INDEX idx_session_activity_order ON session_activity(activity_at, session_id);

      CREATE TRIGGER session_activity_create AFTER INSERT ON sessions BEGIN
        INSERT INTO session_activity VALUES (NEW.id,
          COALESCE((SELECT MAX(timestamp) FROM messages WHERE session_id = NEW.id), NEW.updated_at));
      END;
      CREATE TRIGGER session_activity_touch AFTER UPDATE OF updated_at ON sessions
      WHEN NEW.updated_at <> OLD.updated_at AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id = NEW.id)
      BEGIN
        UPDATE session_activity SET activity_at = NEW.updated_at WHERE session_id = NEW.id;
      END;
      CREATE TRIGGER session_activity_append AFTER INSERT ON messages BEGIN
        UPDATE session_activity SET activity_at = (SELECT MAX(timestamp) FROM messages WHERE session_id = NEW.session_id)
        WHERE session_id = NEW.session_id;
      END;
      CREATE TRIGGER session_activity_remove AFTER DELETE ON messages BEGIN
        UPDATE session_activity SET activity_at = COALESCE(
          (SELECT MAX(timestamp) FROM messages WHERE session_id = OLD.session_id),
          (SELECT updated_at FROM sessions WHERE id = OLD.session_id))
        WHERE session_id = OLD.session_id AND activity_at = OLD.timestamp AND EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id);
      END;
      CREATE TRIGGER session_activity_change AFTER UPDATE OF timestamp, session_id ON messages
      WHEN OLD.timestamp <> NEW.timestamp OR OLD.session_id <> NEW.session_id
      BEGIN
        UPDATE session_activity SET activity_at = COALESCE(
          (SELECT MAX(timestamp) FROM messages WHERE messages.session_id = session_activity.session_id),
          (SELECT updated_at FROM sessions WHERE id = session_activity.session_id))
        WHERE session_id IN (OLD.session_id, NEW.session_id);
      END;
    `,
  },
  { version: 3, name: 'prediction-history', sql: PREDICTION_HISTORY_SCHEMA_SQL },
  { version: 4, name: 'session-handoffs', sql: HANDOFF_SCHEMA_SQL },
  {
    version: 5,
    name: 'session-recordings',
    sql: `
      CREATE TABLE IF NOT EXISTS session_recordings (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL,
        stored_file TEXT NOT NULL,
        PRIMARY KEY (session_id, attachment_id)
      );
    `,
  },
].map(({ version, name, sql }, index) => {
  if (version !== index + 1) throw new Error('Invalid workbench migration order.')
  const checksum = createHash('sha256').update(sql.replace(/\r\n?/gu, '\n')).digest('hex')
  return { version, name, sql, checksum }
})

function format(version: number): string {
  return version === 0 ? 'session-ledger' : `session-ledger/${version}`
}

function readVersion(database: Database.Database): number | null {
  if (!tableExists(database, 'workbench_format')) {
    if (hasDatabaseSchemaFootprint(database)) rejectExistingStore(database)
    return null
  }
  const formats = database.prepare('SELECT storage FROM workbench_format').pluck().all()
  const marker = formats[0]
  if (formats.length !== 1 || typeof marker !== 'string' || tableExists(database, 'app_schema_generations')) {
    throw new WorkbenchSchemaError('Invalid workbench format marker.', 'unknown_format')
  }
  if (marker === format(0) && !tableExists(database, 'workbench_migrations')) return 0
  const match = /^session-ledger\/([1-9]\d*)$/u.exec(marker)
  if (!match) throw new WorkbenchSchemaError('Unrecognized workbench database format.', 'unknown_format')
  const version = Number(match[1])
  if (version > migrations.length) {
    throw new WorkbenchSchemaError('This database requires a newer application.', 'newer_than_supported')
  }
  if (!tableExists(database, 'workbench_migrations')) {
    throw new WorkbenchSchemaError('Missing workbench migration history.', 'unknown_format')
  }
  const rows = database.prepare('SELECT version, name, checksum, applied_at FROM workbench_migrations ORDER BY version').all() as
    { version: unknown; name: unknown; checksum: unknown; applied_at: unknown }[]
  if (rows.length !== version || rows.some((row, index) => {
    const expected = migrations[index]!
    return row.version !== expected.version || row.name !== expected.name || row.checksum !== expected.checksum
      || !Number.isSafeInteger(row.applied_at) || Number(row.applied_at) < 0
  })) throw new WorkbenchSchemaError('Invalid workbench migration history.', 'unknown_format')
  if (version >= 2) {
    const objects = database.prepare(`SELECT count(*) FROM sqlite_schema WHERE
      (type='table' AND name='session_activity') OR (type='index' AND name='idx_session_activity_order')
      OR (type='trigger' AND name IN ('session_activity_create', 'session_activity_touch',
        'session_activity_append', 'session_activity_remove', 'session_activity_change'))`).pluck().get()
    if (objects !== 7) {
      // Dropping a damaged base table also drops all of its triggers.
      assertCurrentSessionCoreTables(database)
      throw new WorkbenchSchemaError('Incomplete session activity index.', 'unknown_format')
    }
  }
  const required = [...(version >= 3 ? ['prediction_batches', 'prediction_candidates'] : []),
    ...(version >= 4 ? ['chat_handoff_operations', 'chat_handoff_revisions'] : []),
    ...(version >= 5 ? ['session_recordings'] : [])]
  if (required.some(name => !tableExists(database, name))) {
    throw new WorkbenchSchemaError('Incomplete prediction or handoff tables.', 'unknown_format')
  }
  return version
}

/** Check the marker before the host changes journal mode or starts maintenance. */
export function needsWorkbenchMigration(database: Database.Database): boolean {
  return database.transaction(() => {
    const version = readVersion(database)
    // Reject structurally damaged input before taking another full snapshot
    // on every startup. Row-level diagnostics stay outside this preflight.
    if (version !== null && version < migrations.length) {
      assertCurrentSessionCoreTables(database)
      assertExistingCoreStorageLayout(database)
    }
    return version !== null && version < migrations.length
  })()
}

/** Offline checks must never bootstrap an empty file or update the source. */
export function inspectWorkbenchVersion(database: Database.Database): number {
  const version = readVersion(database)
  if (version === null) throw new WorkbenchSchemaError('Empty workbench database.', 'unknown_format')
  assertCurrentSessionCoreTables(database)
  assertExistingCoreStorageLayout(database)
  return version
}

export function ensureWorkbenchSchema(database: Database.Database): void {
  database.transaction(() => {
    const version = readVersion(database)
    if (version === null) {
      createCurrentSessionCoreTables(database)
      ensureContextCompactionSessionSchema(database)
      ensureSessionHistoryLineageSchema(database)
      assertSessionHistoryStorageIntegrity(database)
      database.exec(`
        CREATE TABLE workbench_format(storage TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
        INSERT INTO workbench_format VALUES ('session-ledger');
      `)
    }
    for (const migration of migrations.slice(version ?? 0)) {
      database.exec(migration.sql)
      database.prepare('INSERT INTO workbench_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
        .run(migration.version, migration.name, migration.checksum, Date.now())
      const updated = database.prepare('UPDATE workbench_format SET storage = ? WHERE storage = ?')
        .run(format(migration.version), format(migration.version - 1))
      if (updated.changes !== 1) throw new Error('Workbench format changed during migration.')
    }
    assertCurrentSessionCoreTables(database)
    assertExistingCoreStorageLayout(database)
    if (version !== migrations.length && readVersion(database) !== migrations.length) {
      throw new Error('Workbench migration did not reach the expected version.')
    }
  }).immediate()
}

export function assertSessionHistoryStorageIntegrity(database: Database.Database): void {
  const invalid = database.prepare(`
    SELECT
      sessions.id AS sessionId,
      CASE
        WHEN history_state.session_id IS NULL THEN 'history_state_missing'
        WHEN heads.session_id IS NULL THEN 'history_head_missing'
        WHEN rollouts.rollout_id IS NULL THEN 'history_rollout_missing'
        WHEN rollouts.session_id <> sessions.id THEN 'history_rollout_owner_mismatch'
        ELSE 'unknown'
      END AS issue
    FROM sessions
    LEFT JOIN ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} AS history_state
      ON history_state.session_id = sessions.id
    LEFT JOIN ${SESSION_HISTORY_HEADS_TABLE} AS heads
      ON heads.session_id = sessions.id
    LEFT JOIN ${SESSION_HISTORY_ROLLOUTS_TABLE} AS rollouts
      ON rollouts.rollout_id = heads.current_rollout_id
    WHERE history_state.session_id IS NULL
      OR heads.session_id IS NULL
      OR rollouts.rollout_id IS NULL
      OR rollouts.session_id <> sessions.id
    ORDER BY sessions.id ASC
    LIMIT 1
  `).get() as { sessionId: string; issue: string } | undefined
  if (invalid) {
    throw new Error(
      `Session history integrity error for "${invalid.sessionId}": ${invalid.issue}.`,
    )
  }
}
