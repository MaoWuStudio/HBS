// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { build, buildSync } from 'esbuild'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'

import {
  closeDatabase,
  createSession,
  getDb,
  hasInitializedDatabase,
  resolveDatabasePath,
} from './app-database'
import { HbsHarnessStorage } from './hbs-harness-storage'
import {
  ensureHbsHarnessCoreStorageSchema,
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  HBS_HARNESS_CORE_RUNNING_TURNS_INDEX,
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
} from './hbs-harness-storage-schema'
import { notifyWalCommit, scheduleWalCheckpoints } from './wal-checkpoint-maintenance'
import {
  ensureWorkbenchSchema,
  isPreReleaseWorkbenchError,
  needsWorkbenchMigration,
  WorkbenchSchemaError,
} from './workbench-schema'
import { readRendererHistoryInDatabase } from '../renderer-history-read-model'
import { readSessionIndexPage, searchSessionText } from '../session-discovery'

const profile = vi.hoisted(() => ({ root: '' }))

vi.mock('../app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => profile.root,
}))

const PREVIOUS_LAYOUT_SQL = fs.readFileSync(
  path.join(__dirname, 'test-support/session-ledger-v0.sql'),
  'utf8',
)

const CORE_TABLES = [
  HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  HBS_HARNESS_CORE_TURNS_TABLE,
  HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
] as const

function tableExists(database: Database.Database, tableName: string): boolean {
  return Boolean(database.prepare(`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName))
}

function rowCount(
  database: Database.Database,
  tableName: string,
  where = '',
  parameters: unknown[] = [],
): number {
  const row = database.prepare(`
    SELECT COUNT(*) AS count
    FROM ${tableName}
    ${where}
  `).get(...parameters) as { count: number }
  return row.count
}

function verifyDatabase(db: Database.Database): void {
  expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
  expect(db.pragma('foreign_key_check')).toEqual([])
}

describe('workbench database schema initialization', () => {
  let database: Database.Database

  function createLegacyUnmarkedSchema(legacyMarker: number | null): void {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        message_count INTEGER DEFAULT 0,
        metadata TEXT
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        timestamp INTEGER NOT NULL,
        is_complete INTEGER DEFAULT 1,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      INSERT INTO sessions (id, title, created_at, updated_at, message_count)
        VALUES ('legacy-session', 'Legacy', 1, 1, 1);
      INSERT INTO messages (id, session_id, role, content, timestamp, is_complete)
        VALUES ('legacy-message', 'legacy-session', 'user', 'old', 1, 1);
    `)
    if (legacyMarker !== null) {
      database.exec(`
        CREATE TABLE app_schema_generations (
          subsystem TEXT PRIMARY KEY,
          generation INTEGER NOT NULL,
          applied_at INTEGER NOT NULL
        );
      `)
      database.prepare(`
        INSERT INTO app_schema_generations (subsystem, generation, applied_at)
        VALUES ('session_history', ?, 1)
      `).run(legacyMarker)
    }
  }

  beforeEach(() => {
    database = new Database(':memory:')
  })

  afterEach(() => {
    database.close()
  })

  it('bootstraps a brand-new empty database with the release layout', () => {
    ensureWorkbenchSchema(database)
    ensureWorkbenchSchema(database)
    expect(database.prepare('SELECT storage FROM workbench_format').pluck().all()).toEqual(['session-ledger/5'])
    expect(database.prepare('SELECT version, name, checksum FROM workbench_migrations').all()).toEqual([
      { version: 1, name: 'session-ledger-baseline', checksum: '899c534ce9ccd1a41c9357d6668781f83388459b4402b60ac023e8ee9490e044' },
      { version: 2, name: 'session-activity-order', checksum: '3d57b28acc9f70c8ef18f40b3cc2447b4e4fba2bd91edd6204e7f969e525b4f0' },
      { version: 3, name: 'prediction-history', checksum: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      { version: 4, name: 'session-handoffs', checksum: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      { version: 5, name: 'session-recordings', checksum: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    ])
    expect(needsWorkbenchMigration(database)).toBe(false)
    expect(tableExists(database, 'app_schema_generations')).toBe(false)
    expect(tableExists(database, 'sessions')).toBe(true)
    expect(tableExists(database, 'messages')).toBe(true)
    expect(tableExists(database, 'session_history_rollouts')).toBe(true)
  })

  it.each([
    ['unmarked tables', null],
    ['legacy marker 0', 0],
    ['legacy marker 2', 2],
    ['legacy marker 4', 4],
  ])('preserves incompatible legacy database with %s and marks it for automatic backup recovery', (_label, marker) => {
    createLegacyUnmarkedSchema(marker)

    let caught: unknown
    try {
      ensureWorkbenchSchema(database)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(WorkbenchSchemaError)
    expect(isPreReleaseWorkbenchError(caught)).toBe(true)
    expect((caught as Error).message).not.toMatch(/generation\s+\d|cutover/iu)
    expect(rowCount(database, 'sessions')).toBe(1)
    expect(rowCount(database, 'messages')).toBe(1)
  })

  it.each([5, 11, 'normalized'])('archives pre-release stores even after marker normalization (%s)', marker => {
    database.exec(PREVIOUS_LAYOUT_SQL)
    database.exec('DROP TABLE workbench_format; CREATE TABLE app_schema_generations(subsystem TEXT PRIMARY KEY, generation INTEGER)')
    database.prepare('INSERT INTO app_schema_generations VALUES (?, ?)').run(
      marker === 'normalized' ? 'workbench_session_storage' : 'session_history',
      marker === 'normalized' ? 1 : marker,
    )
    try {
      ensureWorkbenchSchema(database)
      throw new Error('unexpected acceptance')
    } catch (error) {
      expect(isPreReleaseWorkbenchError(error)).toBe(true)
    }
    expect(tableExists(database, 'workbench_format')).toBe(false)
    expect(rowCount(database, 'app_schema_generations')).toBe(1)
  })

  it.each([
    "UPDATE workbench_format SET storage = 'unknown'",
    "UPDATE workbench_format SET storage = 'session-ledger'",
    "UPDATE workbench_migrations SET checksum = 'broken'",
    "UPDATE workbench_migrations SET applied_at = 'broken'",
    'DELETE FROM workbench_migrations',
    'DROP TABLE workbench_migrations',
    'DROP TRIGGER session_activity_change',
    'DROP INDEX idx_session_activity_order',
    'DROP TABLE workbench_format; DROP TABLE session_history_heads',
    'DELETE FROM workbench_format',
    'DROP TABLE workbench_format',
    "DROP TABLE workbench_format; CREATE TABLE app_schema_generations AS SELECT 'workbench_session_storage' AS subsystem, 2 AS generation",
  ])('preserves unrecognized, damaged and newer stores for interactive recovery (%s)', sql => {
    ensureWorkbenchSchema(database)
    database.exec(sql)
    const before = database.serialize()
    try {
      ensureWorkbenchSchema(database)
      throw new Error('unexpected acceptance')
    } catch (error) {
      expect(error).toBeInstanceOf(WorkbenchSchemaError)
      expect(isPreReleaseWorkbenchError(error)).toBe(false)
    }
    expect(database.serialize().equals(before)).toBe(true)
  })

  it('rolls back the migration and retries without modifying stored session records', () => {
    database.exec(PREVIOUS_LAYOUT_SQL)
    const before = database.prepare('SELECT * FROM session_history_entries').all()
    database.exec(`CREATE TEMP TRIGGER fault BEFORE UPDATE ON workbench_format
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`)
    expect(needsWorkbenchMigration(database)).toBe(true)
    expect(() => ensureWorkbenchSchema(database)).toThrow('simulated write failure')
    expect(tableExists(database, 'workbench_migrations')).toBe(false)
    expect(needsWorkbenchMigration(database)).toBe(true)
    database.exec('DROP TRIGGER temp.fault')
    ensureWorkbenchSchema(database)
    const applied = database.prepare('SELECT * FROM workbench_migrations').all()
    ensureWorkbenchSchema(database)
    expect(database.prepare('SELECT * FROM workbench_migrations').all()).toEqual(applied)
    expect(database.prepare('SELECT * FROM session_history_entries').all()).toEqual(before)
    expect(database.pragma('foreign_key_check')).toEqual([])
  })

  it('upgrades a V1 ledger without touching prior migration receipts or historical entries', () => {
    database.exec(PREVIOUS_LAYOUT_SQL)
    database.exec(`CREATE TABLE workbench_migrations(version INTEGER PRIMARY KEY CHECK (version > 0),
      name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL);
      INSERT INTO workbench_migrations VALUES (1, 'session-ledger-baseline',
        '899c534ce9ccd1a41c9357d6668781f83388459b4402b60ac023e8ee9490e044', 17);
      UPDATE workbench_format SET storage='session-ledger/1';
      CREATE TEMP TRIGGER fail_upgrade BEFORE UPDATE ON workbench_format BEGIN SELECT RAISE(ABORT, 'fault'); END;`)
    expect(needsWorkbenchMigration(database)).toBe(true)
    const entries = database.prepare('SELECT * FROM session_history_entries').all()
    expect(() => ensureWorkbenchSchema(database)).toThrow('fault')
    expect(tableExists(database, 'session_activity')).toBe(false)
    expect(database.prepare('SELECT storage FROM workbench_format').pluck().get()).toBe('session-ledger/1')
    database.exec('DROP TRIGGER temp.fail_upgrade')
    ensureWorkbenchSchema(database)
    expect(database.prepare('SELECT applied_at FROM workbench_migrations WHERE version=1').pluck().get()).toBe(17)
    expect(database.prepare('SELECT * FROM session_activity').all()).toEqual(database.prepare(
      'SELECT session_id, MAX(timestamp) AS activity_at FROM messages GROUP BY session_id',
    ).all())
    expect(database.prepare('SELECT * FROM session_history_entries').all()).toEqual(entries)
  })

  it('does not certify an incompatible Core layout or auto-archive it as a test store', () => {
    database.exec(PREVIOUS_LAYOUT_SQL)
    database.exec('ALTER TABLE hbs_harness_core_turns ADD COLUMN unknown_note TEXT')
    expect(() => needsWorkbenchMigration(database)).toThrow('hbs_harness_core_turns:columns')
    expect(() => ensureWorkbenchSchema(database)).toThrow('hbs_harness_core_turns:columns')
    expect(tableExists(database, 'workbench_migrations')).toBe(false)
    expect(rowCount(database, 'messages')).toBe(6)
  })

  it.each([
    'CREATE TABLE sessions(a); CREATE TABLE messages(b)',
    'CREATE VIEW other AS SELECT 1',
    'CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE messages(session_id TEXT)',
    PREVIOUS_LAYOUT_SQL + 'DROP TABLE workbench_format; DROP TABLE session_history_heads',
  ])('does not classify ambiguous tables or damaged unversioned ledgers as legacy (%#)', sql => {
    database.exec(sql)
    expect(() => ensureWorkbenchSchema(database)).toThrow(expect.objectContaining({ reason: 'unknown_format' }))
  })

  it('rejects a newer release at preflight and in the write transaction', () => {
    ensureWorkbenchSchema(database)
    database.exec("UPDATE workbench_format SET storage='session-ledger/6'")
    const before = database.serialize()
    for (const check of [needsWorkbenchMigration, ensureWorkbenchSchema]) {
      expect(() => check(database)).toThrow(expect.objectContaining({ reason: 'newer_than_supported' }))
    }
    expect(database.serialize()).toEqual(before)
  })

  it('creates a strict session-scoped messages projection schema and rejects invalid overrides', () => {
    ensureWorkbenchSchema(database)

    const columns = database.pragma('table_info(messages)') as Array<{
      name: string
      notnull: number
      pk: number
    }>
    expect(columns.find((column) => column.name === 'history_sequence')?.notnull).toBe(1)
    expect(columns
      .filter((column) => column.pk > 0)
      .sort((left, right) => left.pk - right.pk)
      .map((column) => column.name)).toEqual(['session_id', 'id'])

    database.exec(`
      INSERT INTO sessions (id, title, created_at, updated_at)
        VALUES ('session-a', 'A', 1, 1), ('session-b', 'B', 1, 1);
      INSERT INTO messages (id, session_id, role, content, timestamp, history_sequence)
        VALUES ('same-id', 'session-a', 'user', 'A', 1, 1),
               ('same-id', 'session-b', 'user', 'B', 1, 1);
    `)
    expect(rowCount(database, 'messages', 'WHERE id = ?', ['same-id'])).toBe(2)

    const rolloutForeignKeys = database.pragma(
      'foreign_key_list(session_history_rollouts)',
    ) as Array<{ from?: unknown; table?: unknown }>
    expect(rolloutForeignKeys.some((foreignKey) => (
      foreignKey.from === 'session_id' && foreignKey.table === 'sessions'
    ))).toBe(false)

    database.exec(`
      DROP TABLE messages;
      CREATE TABLE messages (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        timestamp INTEGER NOT NULL,
        history_sequence INTEGER NOT NULL,
        PRIMARY KEY (session_id, id),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `)
    expect(() => ensureWorkbenchSchema(database)).toThrow(
      'Workbench database messages schema is invalid.',
    )
  })
})

describe('HBS Harness Core storage schema', () => {
  const databases: Database.Database[] = []

  function createCoreBaseDatabase(): Database.Database {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    database.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE messages (
        id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
        PRIMARY KEY (session_id, id),
        UNIQUE (session_id, history_sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `)
    return database
  }

  function insertSessionAndMessages(
    database: Database.Database,
    sessionId: string,
    messageIds: readonly string[],
  ): void {
    database.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId)
    const insertMessage = database.prepare(`
      INSERT INTO messages (id, session_id, history_sequence) VALUES (?, ?, ?)
    `)
    messageIds.forEach((messageId, index) => {
      insertMessage.run(messageId, sessionId, index + 1)
    })
  }

  function insertCoreState(database: Database.Database, sessionId: string): void {
    database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
        session_id, schema_version, revision, created_at, updated_at,
        model_id, system_prompt, metadata_json
      ) VALUES (?, ?, 0, 1, 1, 'model-1', 'system', '{}')
    `).run(sessionId, HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION)
  }

  function replaceMessageDeleteActionWithCascade(
    database: Database.Database,
    tableName: typeof HBS_HARNESS_CORE_TURNS_TABLE | typeof HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  ): void {
    const row = database.prepare(`
      SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?
    `).get(tableName) as { sql: string }
    const incompatibleSql = row.sql.replace('ON DELETE NO ACTION', 'ON DELETE CASCADE')
    expect(incompatibleSql).not.toBe(row.sql)
    database.exec(`DROP TABLE ${tableName}`)
    database.exec(incompatibleSql)
  }

  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  it('adds normalized Core tables idempotently without replacing parent data', () => {
    const database = createCoreBaseDatabase()
    insertSessionAndMessages(database, 'session-1', ['message-1'])

    ensureHbsHarnessCoreStorageSchema(database)
    ensureHbsHarnessCoreStorageSchema(database)

    expect(database.prepare('SELECT id FROM sessions').all()).toEqual([{ id: 'session-1' }])
    expect(database.prepare('SELECT id FROM messages').all()).toEqual([{ id: 'message-1' }])
    for (const tableName of CORE_TABLES) {
      expect(rowCount(database, tableName)).toBe(0)
      const columnNames = (database.pragma(`table_info(${tableName})`) as Array<{
        name: string
      }>).map((column) => column.name)
      expect(columnNames).not.toContain('snapshot_json')
    }
    expect((database.pragma(`index_info(${HBS_HARNESS_CORE_RUNNING_TURNS_INDEX})`) as Array<{
      name: string
    }>).map((column) => column.name)).toEqual(['status', 'session_id'])
  })

  it('rejects an incompatible turn layout without rewriting existing rows or dependent tables', () => {
    const database = createCoreBaseDatabase()
    ensureHbsHarnessCoreStorageSchema(database)
    database.exec(`
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN steering_message_ids_json;
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN continuation_of;
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN pending_assistant_json;
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN retry_of;
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN sampling_checkpoint_json;
      ALTER TABLE ${HBS_HARNESS_CORE_TURNS_TABLE} DROP COLUMN outcome_json;
      CREATE UNIQUE INDEX legacy_core_turn_input ON ${HBS_HARNESS_CORE_TURNS_TABLE}(session_id, input_message_id);
    `)
    const before = database.serialize()
    expect(() => ensureHbsHarnessCoreStorageSchema(database)).toThrow()
    expect(database.serialize().equals(before)).toBe(true)
  })

  it('fails closed before creating tables when SQLite foreign-key enforcement is disabled', () => {
    const database = createCoreBaseDatabase()
    database.pragma('foreign_keys = OFF')

    expect(() => ensureHbsHarnessCoreStorageSchema(database)).toThrow(
      'hbs_harness_core_storage_foreign_keys_disabled',
    )
    for (const tableName of CORE_TABLES) {
      expect(tableExists(database, tableName)).toBe(false)
    }
  })

  it.each([
    HBS_HARNESS_CORE_TURNS_TABLE,
    HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  ] as const)('rejects a pre-existing %s table whose message FK cascades', (tableName) => {
    const database = createCoreBaseDatabase()
    ensureHbsHarnessCoreStorageSchema(database)
    replaceMessageDeleteActionWithCascade(database, tableName)

    expect(() => ensureHbsHarnessCoreStorageSchema(database)).toThrow(
      `hbs_harness_core_storage_schema_incompatible:${tableName}:foreign_keys`,
    )
    const messageForeignKey = (database.pragma(`foreign_key_list(${tableName})`) as Array<{
      table: string
      on_delete: string
    }>).find((foreignKey) => foreignKey.table === 'messages')
    expect(messageForeignKey?.on_delete).toBe('CASCADE')
  })

  it('rejects an existing Core orphan created while foreign-key enforcement was disabled', () => {
    const database = createCoreBaseDatabase()
    ensureHbsHarnessCoreStorageSchema(database)
    database.pragma('foreign_keys = OFF')
    insertCoreState(database, 'orphan-session')
    database.pragma('foreign_keys = ON')

    expect(() => ensureHbsHarnessCoreStorageSchema(database)).toThrow(
      `hbs_harness_core_storage_schema_incompatible:${HBS_HARNESS_CORE_SESSION_STATE_TABLE}:foreign_key_check`,
    )
    expect(database.prepare(`
      SELECT session_id AS sessionId
      FROM ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}
    `).all()).toEqual([{ sessionId: 'orphan-session' }])
  })

  it('enforces session, message, ordering, revision, and status constraints', () => {
    const database = createCoreBaseDatabase()
    ensureHbsHarnessCoreStorageSchema(database)
    insertSessionAndMessages(database, 'session-1', ['input-1', 'input-2', 'output-1'])

    expect(() => insertCoreState(database, 'missing-session')).toThrow()
    expect(() => database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
        session_id, schema_version, revision, created_at, updated_at
      ) VALUES ('session-1', 1, -1, 1, 1)
    `).run()).toThrow()
    insertCoreState(database, 'session-1')

    const insertTurn = database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_TURNS_TABLE} (
        session_id, turn_id, turn_ordinal, status, started_at, completed_at,
        input_message_id, runtime_id, model_id, error_json
      ) VALUES ('session-1', ?, ?, ?, 10, NULL, ?, 'runtime-1', 'model-1', NULL)
    `)
    expect(() => insertTurn.run('invalid', 0, 'waiting', 'input-1')).toThrow()
    expect(() => insertTurn.run('missing-input', 0, 'running', 'missing')).toThrow()
    insertTurn.run('turn-1', 0, 'running', 'input-1')
    expect(() => insertTurn.run('duplicate-ordinal', 0, 'running', 'input-2')).toThrow()

    database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (
        session_id, turn_id, output_ordinal, message_id
      ) VALUES ('session-1', 'turn-1', 0, 'output-1')
    `).run()
    expect(() => database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (
        session_id, turn_id, output_ordinal, message_id
      ) VALUES ('session-1', 'turn-1', 1, 'missing')
    `).run()).toThrow()

    database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} (
        session_id, checkpoint_id, checkpoint_ordinal, created_at,
        source_message_count, source_message_ids_json, summary_json,
        estimated_tokens_before, estimated_tokens_after, metadata_json
      ) VALUES ('session-1', 'checkpoint-1', 0, 20, 2, '["input-1","output-1"]',
        '[{"type":"text","text":"summary"}]', 100, 25, '{}')
    `).run()
    expect(() => database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} (
        session_id, checkpoint_id, checkpoint_ordinal, created_at,
        source_message_count, source_message_ids_json, summary_json,
        estimated_tokens_before, estimated_tokens_after
      ) VALUES ('session-1', 'invalid-checkpoint', 1, 20, 0, '[]', '[]', -1, 0)
    `).run()).toThrow()
  })

  it('rejects unversioned message deletion while cascading full session deletion', () => {
    const database = createCoreBaseDatabase()
    ensureHbsHarnessCoreStorageSchema(database)
    insertSessionAndMessages(database, 'session-1', ['input-1', 'output-1'])
    insertSessionAndMessages(database, 'session-2', ['input-2', 'output-2'])
    insertCoreState(database, 'session-1')
    insertCoreState(database, 'session-2')

    const insertTurn = database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_TURNS_TABLE} (
        session_id, turn_id, turn_ordinal, status, started_at, input_message_id
      ) VALUES (?, ?, 0, 'running', 1, ?)
    `)
    const insertOutput = database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (
        session_id, turn_id, output_ordinal, message_id
      ) VALUES (?, ?, 0, ?)
    `)
    const insertCheckpoint = database.prepare(`
      INSERT INTO ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} (
        session_id, checkpoint_id, checkpoint_ordinal, created_at,
        source_message_count, source_message_ids_json, summary_json,
        estimated_tokens_before, estimated_tokens_after
      ) VALUES (?, ?, 0, 1, 0, '[]', '[]', 0, 0)
    `)
    insertTurn.run('session-1', 'turn-1', 'input-1')
    insertOutput.run('session-1', 'turn-1', 'output-1')
    insertCheckpoint.run('session-1', 'checkpoint-1')
    insertTurn.run('session-2', 'turn-2', 'input-2')
    insertOutput.run('session-2', 'turn-2', 'output-2')
    insertCheckpoint.run('session-2', 'checkpoint-2')

    expect(() => database.prepare(`
      DELETE FROM messages WHERE session_id = 'session-1' AND id = 'input-1'
    `).run()).toThrow()
    expect(() => database.prepare(`
      DELETE FROM messages WHERE session_id = 'session-1' AND id = 'output-1'
    `).run()).toThrow()

    database.prepare("DELETE FROM sessions WHERE id = 'session-2'").run()
    for (const tableName of CORE_TABLES) {
      expect(rowCount(database, tableName)).toBe(1)
    }
  })
})

describe('session database durability', () => {
  beforeEach(() => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    profile.root = fs.mkdtempSync(path.join(parent, 'session-durability-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDatabase()
    await fs.promises.rm(profile.root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })

  // Use the shipping SQLite binding in a disposable writer. The marker is written
  // synchronously so an early module-load error can never count as a crash test.
  function interruptWriter(filename: string, duringMigration: boolean): void {
    const program = buildSync({
      entryPoints: [path.join(__dirname, 'workbench-schema.ts')],
      platform: 'node', format: 'cjs', bundle: true, write: false, packages: 'external', tsconfig: 'tsconfig.json',
      define: { 'import.meta.url': 'undefined' },
      footer: { js: `
        {
          const sql = new (require('better-sqlite3'))(process.argv[2], { fileMustExist: true })
          sql.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=8')
          const stop = () => { require('node:fs').writeSync(1, 'interrupted'); process.kill(process.pid, 'SIGKILL') }
          sql.exec("UPDATE sessions SET title='committed' WHERE id='release-fixture'")
          if (process.argv[3] === 'migration') {
            sql.function('interrupt_migration', stop)
            sql.exec("CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON workbench_format WHEN EXISTS (SELECT 1 FROM sqlite_schema WHERE name='session_activity') BEGIN SELECT interrupt_migration(); END")
            module.exports.ensureWorkbenchSchema(sql)
          } else {
            sql.exec("BEGIN IMMEDIATE; UPDATE sessions SET title='uncommitted'; UPDATE messages SET timestamp=500,content='uncommitted' WHERE id='final'; INSERT INTO session_text_blobs(digest, encoding, raw_byte_length, bytes) VALUES ('interrupted',0,1048576,zeroblob(1048576))")
            stop()
          }
        }
      ` },
    }).outputFiles[0]!
    const child = spawnSync(process.execPath, ['-', filename, duringMigration ? 'migration' : 'write'], {
      input: program.contents, encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    if (child.error) throw child.error
    expect(child.stdout, child.stderr).toContain('interrupted')
    expect(child.status).not.toBe(0)
    expect(fs.statSync(filename + '-wal').size).toBeGreaterThan(0)
  }

  function makeHistory(id: string, rounds: number): HarnessSessionSnapshot {
    const messages: HarnessSessionSnapshot['messages'][number][] = []
    const turns: HarnessSessionSnapshot['turns'][number][] = []
    for (let index = 0; index < rounds; index++) {
      const user = 'user-' + index
      const assistant = 'assistant-' + index
      const time = index * 2 + 1
      messages.push(
        { id: user, role: 'user', createdAt: time, content: [{ type: 'text', text: '问题 ' + index }] },
        { id: assistant, role: 'assistant', createdAt: time + 1, content: [{ type: 'text', text: '回答 ' + index }] },
      )
      turns.push({ id: 'turn-' + index, status: 'completed', startedAt: time, completedAt: time + 1, inputMessageId: user, assistantMessageId: assistant, outputMessageIds: [assistant] })
    }
    return { schemaVersion: 1, id, revision: 0, createdAt: 1, updatedAt: rounds * 2, messages, turns, contextCheckpoints: [] }
  }

  function historicalDigest(db: Database.Database): string {
    const hash = createHash('sha256')
    for (const query of [
      'SELECT id,metadata,message_count FROM sessions ORDER BY id',
      'SELECT * FROM messages ORDER BY session_id,history_sequence',
      'SELECT * FROM session_history_entries ORDER BY rollout_id,entry_ordinal',
      'SELECT * FROM session_history_heads ORDER BY session_id',
      'SELECT * FROM session_security_instances ORDER BY session_id',
    ]) {
      for (const row of db.prepare(query).raw().iterate()) hash.update(JSON.stringify(row)).update('\n')
    }
    return hash.digest('hex')
  }

  it('recovers the last committed WAL state after abrupt termination inside a write', async () => {
    const filename = resolveDatabasePath()
    const seed = new Database(filename)
    try {
      seed.exec(PREVIOUS_LAYOUT_SQL)
      ensureWorkbenchSchema(seed)
    } finally {
      seed.close()
    }
    interruptWriter(filename, false)
    const db = getDb()
    expect(db.pragma('synchronous', { simple: true })).toBe(2)
    expect(db.prepare('SELECT title FROM sessions').pluck().get()).toBe('committed')
    expect(db.prepare("SELECT count(*) FROM session_text_blobs WHERE digest='interrupted'").pluck().get()).toBe(0)
    expect(db.prepare('SELECT activity_at FROM session_activity').pluck().get()).toBe(15)
    expect(db.prepare("SELECT content FROM messages WHERE id='final'").pluck().get()).toBe('done')
    const session = await new HbsHarnessStorage({ resolveDatabase: getDb }).load('release-fixture')
    expect(session?.messages.map(row => row.id)).toEqual(['u1', 'a1', 'u2', 'call', 'result', 'final'])
    verifyDatabase(db)
  })

  it('resumes an interrupted migration of ten thousand conversations and preserves the standalone snapshot', async () => {
    const filename = resolveDatabasePath()
    const seed = new Database(filename)
    let digest: string
    try {
      seed.exec(PREVIOUS_LAYOUT_SQL)
      seed.exec(`BEGIN;
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10000)
        INSERT INTO sessions SELECT printf('bulk-%05d',n), 'conversation ' || n, 1, 11, 2,
          json_object('preserved',n) FROM ids;
        INSERT INTO session_security_instances SELECT id, lower(hex(randomblob(16))) FROM sessions WHERE id LIKE 'bulk-%';
        INSERT INTO context_compaction_session_history_state SELECT id,1,3 FROM sessions WHERE id LIKE 'bulk-%';
        INSERT INTO session_history_rollouts(rollout_id,session_id,operation_kind,created_at)
          SELECT 'history-' || id,id,'initial',1 FROM sessions WHERE id LIKE 'bulk-%';
        INSERT INTO session_history_heads SELECT id,'history-' || id,11 FROM sessions WHERE id LIKE 'bulk-%';
        INSERT INTO messages(id,session_id,role,content,timestamp,history_sequence,metadata)
          SELECT m.id,s.id,m.role,m.content,m.timestamp,m.history_sequence,m.metadata
          FROM messages m CROSS JOIN sessions s WHERE s.id LIKE 'bulk-%'
            AND m.session_id='release-fixture' AND m.history_sequence<=2;
        INSERT INTO session_history_entries
          SELECT 'history-' || s.id,e.entry_ordinal,e.message_id,e.history_sequence,e.item_kind,e.payload_json,e.created_at
          FROM session_history_entries e CROSS JOIN sessions s WHERE s.id LIKE 'bulk-%' AND e.entry_ordinal<2;
        COMMIT;`)
      digest = historicalDigest(seed)
    } finally {
      seed.close()
    }
    interruptWriter(filename, true)
    const interrupted = new Database(filename, { readonly: true })
    try {
      expect(needsWorkbenchMigration(interrupted)).toBe(true)
      expect(interrupted.prepare("SELECT name FROM sqlite_schema WHERE name IN ('workbench_migrations','session_activity')").all()).toEqual([])
    } finally {
      interrupted.close()
    }
    const db = getDb()
    verifyDatabase(db)
    expect(historicalDigest(db)).toBe(digest)
    expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(20006)
    expect(db.prepare('SELECT count(*) FROM session_activity').pluck().get()).toBe(10001)
    const first = readSessionIndexPage(db, {})
    expect(first.sessions[0]).toMatchObject({ id: 'release-fixture', title: 'committed' })
    expect(first.nextCursor).not.toBeNull()
    expect(searchSessionText(db, { query: 'old answer', sessionIds: ['bulk-00001', 'bulk-10000'] }).hits).toHaveLength(2)
    const backups = path.join(path.dirname(filename), 'backups')
    const [folder] = fs.readdirSync(backups)
    const snapshot = new Database(path.join(backups, folder!, 'workbench.db'), { readonly: true })
    try {
      verifyDatabase(snapshot)
      expect(needsWorkbenchMigration(snapshot)).toBe(true)
      expect(historicalDigest(snapshot)).toBe(digest)
      expect(snapshot.prepare("SELECT title FROM sessions WHERE id='release-fixture'").pluck().get()).toBe('committed')
    } finally {
      snapshot.close()
    }
    await closeDatabase()
    expect(needsWorkbenchMigration(getDb())).toBe(false)
    expect(fs.readdirSync(backups)).toEqual([folder])
  })

  it('reloads a long completed transcript, seeks its middle and continues to its final message', async () => {
    const id = 'long-session'
    const rounds = 4096
    const seed = makeHistory(id, rounds)
    createSession({ id, title: id, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save(seed, null)
    await closeDatabase()
    const db = getDb()
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const restored = await storage.load(id)
    expect(restored?.turns.length).toBe(rounds)
    expect(restored?.messages.length).toBe(rounds * 2)
    expect(restored?.messages.at(-1)?.content).toEqual(seed.messages.at(-1)?.content)
    const target = 'assistant-' + rounds / 2
    const middle = readRendererHistoryInDatabase(db, { page: { sessionId: id, aroundMessageId: target, limit: 9 } })
    expect(middle).toMatchObject({
      hasMore: true,
      hasNewer: true,
      messages: expect.arrayContaining([expect.objectContaining({ id: target })]),
    })
    const expected = 'assistant-' + (rounds - 1)
    const request = { query: '回答 ' + (rounds - 1), sessionIds: [id] }
    let result = searchSessionText(db, request)
    while (result.nextCursor) {
      expect(result.hits).toEqual([])
      result = searchSessionText(db, { ...request, cursor: result.nextCursor })
    }
    expect(result.hits).toEqual([{ sessionId: id, messageId: expected, excerpt: request.query }])
    const next = makeHistory(id, rounds + 1)
    await storage.save({ ...next, revision: 1 }, 0)
    await closeDatabase()
    const continued = await new HbsHarnessStorage({ resolveDatabase: getDb }).loadForTurn(id)
    expect(continued?.revision).toBe(1)
    expect(continued?.messages.at(-1)?.id).toBe('assistant-' + rounds)
    verifyDatabase(getDb())
  }, 15_000)

  it('keeps the old database intact when the snapshot cannot be published and then retries', async () => {
    const filename = resolveDatabasePath()
    const seed = new Database(filename)
    try {
      seed.exec(PREVIOUS_LAYOUT_SQL)
    } finally {
      seed.close()
    }
    const original = fs.readFileSync(filename)
    const backups = path.join(path.dirname(filename), 'backups')
    fs.mkdirSync(backups)
    fs.writeFileSync(path.join(backups, 'keep'), 'previous')
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    })
    try {
      expect(() => getDb()).toThrow(expect.objectContaining({ code: 'ENOSPC' }))
    } finally {
      renameSpy.mockRestore()
    }
    expect(hasInitializedDatabase()).toBe(false)
    expect(fs.readdirSync(backups)).toEqual(['keep'])
    expect(fs.readFileSync(filename).equals(original)).toBe(true)
    verifyDatabase(getDb())
    await closeDatabase()
    expect(fs.readFileSync(path.join(backups, 'keep'), 'utf8')).toBe('previous')
    expect(fs.readdirSync(backups)).toHaveLength(2)
  })

  it('rolls back schema changes on SQLITE_FULL and upgrades successfully once space returns', () => {
    const db = new Database(resolveDatabasePath())
    try {
      db.exec(PREVIOUS_LAYOUT_SQL)
      const original = db.pragma('max_page_count', { simple: true })
      db.pragma('max_page_count=' + db.pragma('page_count', { simple: true }))
      expect(() => ensureWorkbenchSchema(db)).toThrow(expect.objectContaining({ code: 'SQLITE_FULL' }))
      expect(db.inTransaction).toBe(false)
      expect(needsWorkbenchMigration(db)).toBe(true)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('workbench_migrations','session_activity')").all()).toEqual([])
      expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(6)
      db.pragma('max_page_count=' + original)
      ensureWorkbenchSchema(db)
      expect(needsWorkbenchMigration(db)).toBe(false)
      verifyDatabase(db)
    } finally {
      db.close()
    }
  })

  it('retries the same revision after a real SQLITE_FULL during a Core save', async () => {
    const id = 'disk-pressure'
    createSession({ id, title: id, createdAt: 1, updatedAt: 1, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    const db = getDb()
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const seed = makeHistory(id, 1)
    await storage.save(seed, null)
    const next = makeHistory(id, 2)
    const change: HarnessSessionSnapshot = {
      ...next,
      revision: 1,
      messages: [
        ...next.messages.slice(0, -1),
        { ...next.messages.at(-1)!, content: [{ type: 'text', text: '测试正文'.repeat(50_000) }] },
      ],
    }
    const maximum = db.pragma('max_page_count', { simple: true })
    db.pragma('max_page_count=' + db.pragma('page_count', { simple: true }))
    await expect(storage.save(change, 0)).rejects.toMatchObject({ code: 'SQLITE_FULL' })
    expect(db.inTransaction).toBe(false)
    expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(2)
    expect(db.prepare('SELECT count(*) FROM session_text_blobs').pluck().get()).toBe(0)
    expect(db.prepare('SELECT activity_at FROM session_activity').pluck().get()).toBe(2)
    expect((await storage.load(id))?.revision).toBe(0)
    verifyDatabase(db)
    db.pragma('max_page_count=' + maximum)
    await storage.save(change, 0)
    await closeDatabase()
    const saved = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(id)
    expect(saved?.revision).toBe(1)
    expect(saved?.messages.at(-1)?.content).toEqual(change.messages.at(-1)?.content)
    verifyDatabase(getDb())
  })
})

describe('WAL checkpoint maintenance', () => {
  it.each(['close', 'worker exit'])('coalesces WAL pressure after commit and preserves a pinned reader through %s', async mode => {
    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const dir = await mkdtemp(path.join(parent, 'wal-pressure-'))
    const db = new Database(path.join(dir, 'pressure.db'))
    let reader: Database.Database | undefined
    let stop: ReturnType<typeof scheduleWalCheckpoints> | undefined
    const post = vi.spyOn(Worker.prototype, 'postMessage')
    const requests = () => post.mock.calls.filter(([message]) => message === 'checkpoint').length
    try {
      db.pragma('journal_mode = WAL')
      db.exec('CREATE TABLE entries(data BLOB)')
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.pragma('wal_autocheckpoint = 8')
      stop = scheduleWalCheckpoints(db)
      db.exec('INSERT INTO entries VALUES (zeroblob(16))')
      notifyWalCommit(db)
      expect(requests()).toBe(0)

      reader = new Database(db.name, { readonly: true })
      reader.exec('BEGIN')
      const count = reader.prepare('SELECT count(*) FROM entries').pluck()
      expect(count.get()).toBe(1)
      db.exec('BEGIN IMMEDIATE; INSERT INTO entries VALUES (zeroblob(131072))')
      notifyWalCommit(db)
      expect(requests()).toBe(0)
      db.exec('COMMIT')
      notifyWalCommit(db)
      db.exec('INSERT INTO entries VALUES (zeroblob(131072))')
      notifyWalCommit(db)
      expect(requests()).toBe(1)
      const worker = post.mock.contexts[post.mock.calls.findIndex(([message]) => message === 'checkpoint')]
      if (!(worker instanceof Worker)) throw new Error('No checkpoint worker')
      await new Promise<void>(resolve => worker.once('message', () => resolve()))
      expect(count.get()).toBe(1)
      reader.exec('COMMIT')
      expect(count.get()).toBe(3)

      db.exec('INSERT INTO entries VALUES (zeroblob(131072))')
      notifyWalCommit(db)
      expect(requests()).toBe(2)
      await new Promise<void>(resolve => worker.once('message', () => resolve()))
      const state = db.pragma('wal_checkpoint(NOOP)') as { log: number; checkpointed: number }[]
      expect(state[0].checkpointed).toBe(state[0].log)
      expect(db.pragma('quick_check', { simple: true })).toBe('ok')
      if (mode === 'worker exit') {
        await worker.terminate()
        expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(8)
      } else {
        await stop()
      }
      expect(worker.threadId).toBe(-1)
      db.exec('INSERT INTO entries VALUES (zeroblob(131072))')
      notifyWalCommit(db)
      expect(requests()).toBe(2)
      expect(count.get()).toBe(5)
    } finally {
      post.mockRestore()
      reader?.close()
      await stop?.()
      if (db.open) db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 10 })
    }
  })

  it.each(['source', 'compiled'])('checkpoints accumulated WAL frames after the snapshot is released, then joins the %s worker', async mode => {
    const parent = path.resolve('.tmp/test-artifacts')
    await mkdir(parent, { recursive: true })
    const dir = await mkdtemp(path.join(parent, 'wal-maintenance-'))
    let stop: ReturnType<typeof scheduleWalCheckpoints> | undefined
    let db: Database.Database | undefined
    let reader: Database.Database | undefined
    try {
      let schedule = scheduleWalCheckpoints
      if (mode === 'compiled') {
        await build({
          entryPoints: ['wal-checkpoint-worker', 'wal-checkpoint-maintenance'].map(name =>
            path.resolve('electron/services/persistence/database', name + '.ts')),
          outdir: dir,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
        })
        schedule = (createRequire(import.meta.url)(path.join(dir, 'wal-checkpoint-maintenance.js')) as
          { scheduleWalCheckpoints: typeof scheduleWalCheckpoints }).scheduleWalCheckpoints
      }
      db = new Database(path.join(dir, 'fixture.db'))
      db.pragma('journal_mode=WAL')
      stop = schedule(db)
      expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0)
      db.exec('CREATE TABLE items(data BLOB); INSERT INTO items VALUES (zeroblob(16));')
      reader = new Database(db.name, { readonly: true })
      reader.exec('BEGIN')
      expect(reader.prepare('SELECT count(*) FROM items').pluck().get()).toBe(1)
      db.exec('INSERT INTO items VALUES (zeroblob(8388608))')
      const progress = () => db!.pragma('wal_checkpoint(NOOP)') as { log: number; checkpointed: number }[]
      expect(progress()[0]!.checkpointed).toBeLessThan(progress()[0]!.log)
      reader.exec('COMMIT')
      await vi.waitFor(() => {
        const [state] = progress()
        expect(state!.checkpointed).toBe(state!.log)
      }, { interval: 25, timeout: 10000 })
      expect(reader.prepare('SELECT sum(length(data)) FROM items').pluck().get()).toBe(8388624)
      expect(stop()).toBeInstanceOf(Promise)
      await stop()
      reader.close()
      db.close()
      await rename(db.name, db.name + '.moved')
    } finally {
      await stop?.()
      if (reader?.open) reader.close()
      if (db?.open) db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 10 })
    }
  }, 15000)
})
