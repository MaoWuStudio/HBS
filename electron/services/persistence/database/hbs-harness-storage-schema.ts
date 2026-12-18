// SPDX-License-Identifier: MPL-2.0
import { ensurePlainTranscriptIndex } from './plain-transcript-read'
import { ensureCoreCheckpointReadProofSchema } from './core-checkpoint-read-proof'
import { HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION } from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'

export const HBS_HARNESS_CORE_SESSION_STATE_TABLE =
  'hbs_harness_core_session_state' as const
export const HBS_HARNESS_CORE_TURNS_TABLE = 'hbs_harness_core_turns' as const
export const HBS_HARNESS_CORE_RUNNING_TURNS_INDEX =
  'idx_hbs_harness_core_turns_status_session' as const
export const HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE =
  'hbs_harness_core_turn_outputs' as const
export const HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE =
  'hbs_harness_core_context_checkpoints' as const

const HBS_HARNESS_CORE_STORAGE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ${HBS_HARNESS_CORE_SESSION_STATE_TABLE} (
    session_id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT ${HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION}
      CHECK (schema_version = ${HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION}),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    model_id TEXT,
    system_prompt TEXT,
    metadata_json TEXT,
    system_prompt_cache_prefix_length INTEGER,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS ${HBS_HARNESS_CORE_TURNS_TABLE} (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal >= 0),
    status TEXT NOT NULL CHECK (
      status IN ('running', 'completed', 'failed', 'cancelled')
    ),
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= started_at),
    input_message_id TEXT NOT NULL,
    runtime_id TEXT,
    model_id TEXT,
    error_json TEXT,
    assistant_message_id TEXT,
    assistant_metadata_json TEXT,
    outcome_json TEXT,
    sampling_checkpoint_json TEXT,
    retry_of TEXT,
    pending_assistant_json TEXT,
    continuation_of TEXT,
    steering_message_ids_json TEXT,
    PRIMARY KEY (session_id, turn_id),
    UNIQUE (session_id, turn_ordinal),
    FOREIGN KEY (session_id)
      REFERENCES ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}(session_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, input_message_id)
      REFERENCES messages(session_id, id) ON DELETE NO ACTION
  );

  CREATE TABLE IF NOT EXISTS ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    output_ordinal INTEGER NOT NULL CHECK (output_ordinal >= 0),
    message_id TEXT NOT NULL,
    PRIMARY KEY (session_id, turn_id, output_ordinal),
    UNIQUE (session_id, message_id),
    FOREIGN KEY (session_id, turn_id)
      REFERENCES ${HBS_HARNESS_CORE_TURNS_TABLE}(session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY (session_id, message_id)
      REFERENCES messages(session_id, id) ON DELETE NO ACTION
  );

  CREATE TABLE IF NOT EXISTS ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} (
    session_id TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    checkpoint_ordinal INTEGER NOT NULL CHECK (checkpoint_ordinal >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    source_message_count INTEGER NOT NULL CHECK (source_message_count >= 0),
    source_message_ids_json TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    estimated_tokens_before INTEGER NOT NULL CHECK (estimated_tokens_before >= 0),
    estimated_tokens_after INTEGER NOT NULL CHECK (estimated_tokens_after >= 0),
    metadata_json TEXT,
    PRIMARY KEY (session_id, checkpoint_id),
    UNIQUE (session_id, checkpoint_ordinal),
    FOREIGN KEY (session_id)
      REFERENCES ${HBS_HARNESS_CORE_SESSION_STATE_TABLE}(session_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS ${HBS_HARNESS_CORE_RUNNING_TURNS_INDEX}
    ON ${HBS_HARNESS_CORE_TURNS_TABLE}(status, session_id);
`

type ColumnSpec = readonly [
  name: string,
  type: 'TEXT' | 'INTEGER',
  notNull: 0 | 1,
  defaultValue: string | null,
  primaryKeyOrdinal: number,
]

interface ForeignKeySpec {
  readonly table: string
  readonly from: readonly string[]
  readonly to: readonly string[]
  readonly onDelete: 'CASCADE' | 'NO ACTION'
}

interface TableSpec {
  readonly name: string
  readonly columns: readonly ColumnSpec[]
  readonly uniqueColumns: readonly (readonly string[])[]
  readonly foreignKeys: readonly ForeignKeySpec[]
  readonly checks: readonly string[]
}

const TABLE_SPECS: readonly TableSpec[] = [{
  name: HBS_HARNESS_CORE_SESSION_STATE_TABLE,
  columns: [
    ['session_id', 'TEXT', 0, null, 1],
    ['schema_version', 'INTEGER', 1, '1', 0],
    ['revision', 'INTEGER', 1, '0', 0],
    ['created_at', 'INTEGER', 1, null, 0],
    ['updated_at', 'INTEGER', 1, null, 0],
    ['model_id', 'TEXT', 0, null, 0],
    ['system_prompt', 'TEXT', 0, null, 0],
    ['metadata_json', 'TEXT', 0, null, 0],
    ['system_prompt_cache_prefix_length', 'INTEGER', 0, null, 0],
  ],
  uniqueColumns: [['session_id']],
  foreignKeys: [{
    table: 'sessions',
    from: ['session_id'],
    to: ['id'],
    onDelete: 'CASCADE',
  }],
  checks: [
    'CHECK (schema_version = 1)',
    'CHECK (revision >= 0)',
    'CHECK (created_at >= 0)',
    'CHECK (updated_at >= created_at)',
  ],
}, {
  name: HBS_HARNESS_CORE_TURNS_TABLE,
  columns: [
    ['session_id', 'TEXT', 1, null, 1],
    ['turn_id', 'TEXT', 1, null, 2],
    ['turn_ordinal', 'INTEGER', 1, null, 0],
    ['status', 'TEXT', 1, null, 0],
    ['started_at', 'INTEGER', 1, null, 0],
    ['completed_at', 'INTEGER', 0, null, 0],
    ['input_message_id', 'TEXT', 1, null, 0],
    ['runtime_id', 'TEXT', 0, null, 0],
    ['model_id', 'TEXT', 0, null, 0],
    ['error_json', 'TEXT', 0, null, 0],
    ['assistant_message_id', 'TEXT', 0, null, 0],
    ['assistant_metadata_json', 'TEXT', 0, null, 0],
    ['outcome_json', 'TEXT', 0, null, 0],
    ['sampling_checkpoint_json', 'TEXT', 0, null, 0],
    ['retry_of', 'TEXT', 0, null, 0],
    ['pending_assistant_json', 'TEXT', 0, null, 0],
    ['continuation_of', 'TEXT', 0, null, 0],
    ['steering_message_ids_json', 'TEXT', 0, null, 0],
  ],
  uniqueColumns: [
    ['session_id', 'turn_id'],
    ['session_id', 'turn_ordinal'],
  ],
  foreignKeys: [{
    table: HBS_HARNESS_CORE_SESSION_STATE_TABLE,
    from: ['session_id'],
    to: ['session_id'],
    onDelete: 'CASCADE',
  }, {
    table: 'messages',
    from: ['session_id', 'input_message_id'],
    to: ['session_id', 'id'],
    onDelete: 'NO ACTION',
  }],
  checks: [
    'CHECK (turn_ordinal >= 0)',
    "CHECK (status IN ('running', 'completed', 'failed', 'cancelled'))",
    'CHECK (started_at >= 0)',
    'CHECK (completed_at IS NULL OR completed_at >= started_at)',
  ],
}, {
  name: HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE,
  columns: [
    ['session_id', 'TEXT', 1, null, 1],
    ['turn_id', 'TEXT', 1, null, 2],
    ['output_ordinal', 'INTEGER', 1, null, 3],
    ['message_id', 'TEXT', 1, null, 0],
  ],
  uniqueColumns: [
    ['session_id', 'turn_id', 'output_ordinal'],
    ['session_id', 'message_id'],
  ],
  foreignKeys: [{
    table: HBS_HARNESS_CORE_TURNS_TABLE,
    from: ['session_id', 'turn_id'],
    to: ['session_id', 'turn_id'],
    onDelete: 'CASCADE',
  }, {
    table: 'messages',
    from: ['session_id', 'message_id'],
    to: ['session_id', 'id'],
    onDelete: 'NO ACTION',
  }],
  checks: ['CHECK (output_ordinal >= 0)'],
}, {
  name: HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE,
  columns: [
    ['session_id', 'TEXT', 1, null, 1],
    ['checkpoint_id', 'TEXT', 1, null, 2],
    ['checkpoint_ordinal', 'INTEGER', 1, null, 0],
    ['created_at', 'INTEGER', 1, null, 0],
    ['source_message_count', 'INTEGER', 1, null, 0],
    ['source_message_ids_json', 'TEXT', 1, null, 0],
    ['summary_json', 'TEXT', 1, null, 0],
    ['estimated_tokens_before', 'INTEGER', 1, null, 0],
    ['estimated_tokens_after', 'INTEGER', 1, null, 0],
    ['metadata_json', 'TEXT', 0, null, 0],
  ],
  uniqueColumns: [
    ['session_id', 'checkpoint_id'],
    ['session_id', 'checkpoint_ordinal'],
  ],
  foreignKeys: [{
    table: HBS_HARNESS_CORE_SESSION_STATE_TABLE,
    from: ['session_id'],
    to: ['session_id'],
    onDelete: 'CASCADE',
  }],
  checks: [
    'CHECK (checkpoint_ordinal >= 0)',
    'CHECK (created_at >= 0)',
    'CHECK (source_message_count >= 0)',
    'CHECK (estimated_tokens_before >= 0)',
    'CHECK (estimated_tokens_after >= 0)',
  ],
}]

interface TableInfoRow {
  readonly cid: number
  readonly name: string
  readonly type: string
  readonly notnull: number
  readonly dflt_value: string | null
  readonly pk: number
}

interface ForeignKeyRow {
  readonly id: number
  readonly seq: number
  readonly table: string
  readonly from: string
  readonly to: string
  readonly on_update: string
  readonly on_delete: string
  readonly match: string
}

interface IndexListRow {
  readonly name: string
  readonly unique: number
}

interface IndexInfoRow {
  readonly seqno: number
  readonly name: string | null
}

function incompatible(tableName: string, component: string): never {
  throw new Error(`hbs_harness_core_storage_schema_incompatible:${tableName}:${component}`)
}

function tableExists(database: Database.Database, tableName: string): boolean {
  return Boolean(database.prepare(`
    SELECT 1 AS present
    FROM sqlite_schema
    WHERE type = 'table' AND name = ?
  `).get(tableName))
}

function normalizeSql(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, '')
}

function sortedSignatures(values: readonly (readonly string[])[]): string[] {
  return values.map((value) => JSON.stringify(value)).sort()
}

function validateColumns(database: Database.Database, spec: TableSpec): void {
  const rows = database.pragma(`table_info(${spec.name})`) as TableInfoRow[]
  if (rows.length !== spec.columns.length) incompatible(spec.name, 'columns')
  for (const [index, expected] of spec.columns.entries()) {
    const actual = rows[index]
    if (!actual
        || actual.cid !== index
        || actual.name !== expected[0]
        || actual.type.toUpperCase() !== expected[1]
        || actual.notnull !== expected[2]
        || actual.dflt_value !== expected[3]
        || actual.pk !== expected[4]) {
      incompatible(spec.name, 'columns')
    }
  }
}

function validateUniqueIndexes(database: Database.Database, spec: TableSpec): void {
  const indexes = database.pragma(`index_list(${spec.name})`) as IndexListRow[]
  const actual = indexes
    .filter((index) => index.unique === 1)
    .map((index) => {
      const escapedName = index.name.replaceAll("'", "''")
      return (database.pragma(`index_info('${escapedName}')`) as IndexInfoRow[])
        .sort((left, right) => left.seqno - right.seqno)
        .map((column) => column.name ?? '<expression>')
    })
  if (JSON.stringify(sortedSignatures(actual))
      !== JSON.stringify(sortedSignatures(spec.uniqueColumns))) {
    incompatible(spec.name, 'unique_indexes')
  }
}

function foreignKeySignatures(rows: readonly ForeignKeyRow[]): string[] {
  const groups = new Map<number, ForeignKeyRow[]>()
  for (const row of rows) {
    const group = groups.get(row.id) ?? []
    group.push(row)
    groups.set(row.id, group)
  }
  return [...groups.values()].map((group) => {
    const ordered = group.sort((left, right) => left.seq - right.seq)
    const first = ordered[0]!
    return JSON.stringify({
      table: first.table,
      from: ordered.map((row) => row.from),
      to: ordered.map((row) => row.to),
      onUpdate: first.on_update,
      onDelete: first.on_delete,
      match: first.match,
    })
  }).sort()
}

function validateForeignKeys(database: Database.Database, spec: TableSpec): void {
  const actual = foreignKeySignatures(
    database.pragma(`foreign_key_list(${spec.name})`) as ForeignKeyRow[],
  )
  const expected = spec.foreignKeys.map((foreignKey) => JSON.stringify({
    table: foreignKey.table,
    from: foreignKey.from,
    to: foreignKey.to,
    onUpdate: 'NO ACTION',
    onDelete: foreignKey.onDelete,
    match: 'NONE',
  })).sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    incompatible(spec.name, 'foreign_keys')
  }
}

function validateChecks(database: Database.Database, spec: TableSpec): void {
  const row = database.prepare(`
    SELECT sql
    FROM sqlite_schema
    WHERE type = 'table' AND name = ?
  `).get(spec.name) as { sql?: unknown } | undefined
  if (typeof row?.sql !== 'string') incompatible(spec.name, 'definition')
  const normalizedDefinition = normalizeSql(row.sql)
  if (spec.checks.some((check) => !normalizedDefinition.includes(normalizeSql(check)))) {
    incompatible(spec.name, 'checks')
  }
}

function validateTable(database: Database.Database, spec: TableSpec): void {
  validateColumns(database, spec)
  validateUniqueIndexes(database, spec)
  validateForeignKeys(database, spec)
  validateChecks(database, spec)
}

// All Core foreign keys include session_id on both sides. Keep the rowid
// resolution inside SQLite (rowids can exceed JS integer precision). A fault
// without an identifiable owner is still a database-wide failure.
export function readCoreForeignKeyFaults(database: Database.Database): ReadonlyMap<string, string> {
  const faults = new Map<string, string>()
  if (!tableExists(database, HBS_HARNESS_CORE_SESSION_STATE_TABLE)) return faults
  for (const { name } of TABLE_SPECS) {
    const rows = database.prepare(`
      SELECT DISTINCT child.session_id AS sessionId
      FROM pragma_foreign_key_check(?, 'main') AS fault
      LEFT JOIN main.${name} AS child ON child.rowid = fault.rowid
    `).iterate(name) as Iterable<{ sessionId: unknown }>
    for (const { sessionId } of rows) {
      if (typeof sessionId !== 'string' || !sessionId.trim()) incompatible(name, 'foreign_key_check')
      if (!faults.has(sessionId)) faults.set(sessionId, name)
    }
  }
  return faults
}

interface SchemaStamp {
  schemaVersion: number
  dataVersion: number
  changes: number
  foreignKeys: number
}

const validated = new WeakMap<Database.Database, SchemaStamp & {
  fkChanges: number
  tempSchema: number
  faults: ReadonlyMap<string, string>
}>()
const stampQueries = new WeakMap<Database.Database, Database.Statement<[], SchemaStamp>>()

export function readCoreDatabaseStamp(database: Database.Database): SchemaStamp {
  let statement = stampQueries.get(database)
  if (!statement) {
    statement = database.prepare<[], SchemaStamp>(`
      SELECT schema_version AS schemaVersion, data_version AS dataVersion,
             foreign_keys AS foreignKeys, total_changes() AS changes
      FROM pragma_schema_version, pragma_data_version, pragma_foreign_keys
    `)
    stampQueries.set(database, statement)
  }
  return statement.get()!
}

// Track rows participating in Core foreign keys. Session metadata and composer
// writes cannot create dangling references. Include parent-key changes made
// while FK enforcement was temporarily disabled on this connection.
const fkTrackers = new WeakMap<Database.Database, { changes: number }>()
function installForeignKeyTracker(database: Database.Database) {
  let tracker = fkTrackers.get(database)
  if (!tracker) {
    const counter = { changes: 0 }
    database.function('_hbs_touch_core_fk', () => ++counter.changes)
    fkTrackers.set(database, counter)
    tracker = counter
  }
  for (const table of [...TABLE_SPECS.map(spec => spec.name), 'sessions', 'messages']) {
    const update = table === 'sessions' ? 'UPDATE OF id' : 'UPDATE'
    for (const event of ['INSERT', update, 'DELETE']) {
      const name = `_hbs_fk_${table}_${event.split(' ')[0]}`
      const sql = `CREATE TRIGGER ${name} AFTER ${event} ON main.${table}
        BEGIN SELECT _hbs_touch_core_fk(); END`
      if (database.prepare("SELECT sql FROM temp.sqlite_schema WHERE name=? AND type='trigger'").pluck().get(name) === sql) continue
      database.exec(`DROP TRIGGER IF EXISTS temp.${name};
        CREATE TEMP TRIGGER ${name} AFTER ${event} ON main.${table}
        BEGIN SELECT _hbs_touch_core_fk(); END`)
    }
  }
  return tracker
}

/** Only the immediately preceding, FK-enforced Core save can vouch for its own row changes. */
export function recordCommittedCoreSave(database: Database.Database): void {
  const stamp = validated.get(database)
  if (!stamp) return
  try {
    stamp.fkChanges = fkTrackers.get(database)!.changes
    // The validated save may have installed the connection's snapshot triggers.
    // Its callback and all its DDL ran synchronously under this owner's control.
    stamp.tempSchema = database.pragma('temp.schema_version', { simple: true }) as number
  } catch {
    // The write already committed. A failed cache refresh requires a fresh check on the next operation.
    validated.delete(database)
  }
}

/** Core is lazy, but its four durable tables are created in one transaction. */
export function assertExistingCoreStorageLayout(database: Database.Database): void {
  if (!TABLE_SPECS.some(spec => tableExists(database, spec.name))) return
  for (const spec of TABLE_SPECS) validateTable(database, spec)
}

function ensureAndValidateSchema(database: Database.Database): void {
  const missing = TABLE_SPECS.filter(spec => !tableExists(database, spec.name))
  for (const spec of TABLE_SPECS) {
    if (!missing.includes(spec)) validateTable(database, spec)
  }
  database.exec(HBS_HARNESS_CORE_STORAGE_SCHEMA_SQL)
  if (tableExists(database, 'session_history_heads')) {
    ensureCoreCheckpointReadProofSchema(database)
    ensurePlainTranscriptIndex(database)
  }
  for (const spec of missing) validateTable(database, spec)
}

/** Check external commits, unaccounted local writes and DDL against the same SQLite snapshot. */
export function inspectCoreForeignKeyFaults(database: Database.Database): ReadonlyMap<string, string> {
  const outermost = !database.inTransaction
  const stamp = database.transaction(() => {
    const current = readCoreDatabaseStamp(database)
    if (!current.foreignKeys) throw new Error('hbs_harness_core_storage_foreign_keys_disabled')
    const previous = validated.get(database)
    const schemaChanged = previous?.schemaVersion !== current.schemaVersion
    const tempSchema = database.pragma('temp.schema_version', { simple: true }) as number
    const guardsChanged = schemaChanged || previous.tempSchema !== tempSchema
    if (!guardsChanged && previous.dataVersion === current.dataVersion && previous.fkChanges === fkTrackers.get(database)?.changes) {
      return previous
    }
    if (schemaChanged) ensureAndValidateSchema(database)
    const faults = readCoreForeignKeyFaults(database)
    const tracker = guardsChanged ? installForeignKeyTracker(database) : fkTrackers.get(database)!
    return { ...(schemaChanged ? readCoreDatabaseStamp(database) : current), faults, fkChanges: tracker.changes,
      tempSchema: database.pragma('temp.schema_version', { simple: true }) as number }
  })()
  if (outermost) validated.set(database, stamp)
  else if (validated.get(database) !== stamp) validated.delete(database)
  return stamp.faults
}

/** Unscoped checks retain the full-store integrity contract. */
export function ensureHbsHarnessCoreStorageSchema(database: Database.Database, ...sessionIds: string[]): void {
  const faults = inspectCoreForeignKeyFaults(database)
  if (!faults.size) return
  if (!sessionIds.length) incompatible(faults.values().next().value!, 'foreign_key_check')
  for (const id of sessionIds) {
    const table = faults.get(id)
    if (table !== undefined) incompatible(table, 'foreign_key_check')
  }
}
