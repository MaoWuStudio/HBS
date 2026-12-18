// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES,
  RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES,
  RUNTIME_COMMAND_MAX_TIMEOUT_MS,
} from '@shared/commands/runtimeCommandLimits'
import { createRuntimeCommandLifecycleDraftRecord } from '@shared/runtime/events/runtimeCommandLifecycleProjection'
import { parseCommandExecutionSandboxAttemptTruth } from '@shared/commands/commandExecutionSandboxAttempt'
import {
  RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
  RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE,
  RUNTIME_COMMAND_OUTBOX_BLOCKED_DIAGNOSTICS,
  RuntimeCommandFactError,
  canonicalRuntimeCommandSafeJson,
  deriveRuntimeCommandWindowsSandboxOrphanAttemptTruth,
  hasRuntimeCommandLifecycleTruthSemantics,
  hasRuntimeCommandSandboxAttemptLifecycleConsistency,
  reduceRuntimeCommandAggregate,
  runtimeCommandEventId,
  runtimeCommandLedgerDraftId,
  runtimeCommandOutboxId,
  type RuntimeCommandAggregate,
  type RuntimeCommandCapabilityName,
  type RuntimeCommandFactAppendResult,
  type RuntimeCommandHostDirectResultPayload,
  type RuntimeCommandJournalEvent,
  type RuntimeCommandLifecycleEventType,
  type RuntimeCommandOutboxRow,
  type RuntimeCommandProcessRunnerKind,
  type RuntimeCommandSafeExecutionProfile,
  type RuntimeCommandTransitionPayload,
} from '@shared/commands/runtimeCommandFactSpine'
import {
  createRuntimeCommandExecutionControlStore,
  ensureRuntimeCommandExecutionControlSchema,
  prepareRuntimeCommandExecutionControl,
  type RuntimeCommandExecutionControlAppendInput,
  type RuntimeCommandExecutionControlAppendResult,
  type RuntimeCommandExecutionControlPrepareInput,
} from '../../sandbox/native/runtime-command-execution-control-store'
import { isRuntimeCommandNetworkPolicyBinding } from '../../sandbox/command/runtime-command-network-policy'
import {
  isRuntimeCommandFactNonnegativeBoundedInteger as isNonnegativeBoundedInteger,
  isRuntimeCommandFactPositiveBoundedInteger as isPositiveBoundedInteger,
  isRuntimeCommandFactRecord as isRecord,
  isSafeRuntimeCommandFactIdentifier as isSafeIdentifier,
  isSafeRuntimeCommandFactReasonCode as isSafeReasonCode,
  normalizeRuntimeCommandFactStoreError as normalizeStoreError,
  normalizeRuntimeCommandFactTimestamp as normalizeTimestamp,
  parseRuntimeCommandStoredJson as parseStoredJson,
  runtimeCommandFactSha256 as sha256,
  validateRuntimeCommandFactIdentifier as validateIdentifier,
  validateRuntimeCommandFactLimit as validateLimit,
  validateRuntimeCommandFactPositiveInteger as validatePositiveInteger,
  validateRuntimeCommandFactSha256 as validateSha256,
  type RuntimeCommandAggregateRow as AggregateRow,
  type RuntimeCommandJournalRow as JournalRow,
  type RuntimeCommandOutboxStorageRow as OutboxRow,
} from './runtime-command-fact-store-codec'

export interface RuntimeCommandPrepareInput {
  commandId: string
  capabilityId: string
  capabilityName: RuntimeCommandCapabilityName
  runnerKind: RuntimeCommandProcessRunnerKind
  sessionId?: string
  workspaceHash: string
  intentHash: string
  executionProfileHash: string
  safeExecutionProfile: RuntimeCommandSafeExecutionProfile
  observedAt: string
  executionControl?: RuntimeCommandExecutionControlPrepareInput
}

export interface RuntimeCommandLifecycleAppendInput {
  commandId: string
  expectedVersion: number
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>
  payload: RuntimeCommandTransitionPayload
  observedAt: string
}

export interface RuntimeCommandHostDirectCommitInput {
  commandId: string
  expectedFactVersion: number
  executionId: string
  expectedControlVersion: number
  payload: RuntimeCommandHostDirectResultPayload
  observedAt: string
}

export interface RuntimeCommandHostDirectCommitResult {
  fact: RuntimeCommandFactAppendResult
  control: RuntimeCommandExecutionControlAppendResult
  exactRetry: boolean
}

export interface RuntimeCommandFactStore {
  ensureSchema(): void
  prepareCommand(input: RuntimeCommandPrepareInput): RuntimeCommandFactAppendResult
  appendLifecycle(input: RuntimeCommandLifecycleAppendInput): RuntimeCommandFactAppendResult
  commitHostDirectResult?(
    input: RuntimeCommandHostDirectCommitInput,
  ): RuntimeCommandHostDirectCommitResult
  getAggregate(commandId: string): RuntimeCommandAggregate | undefined
  listJournal(commandId: string): RuntimeCommandJournalEvent[]
  listNonterminalCommandIds(limit: number, after?: string): string[]
  listNonterminalAggregates(limit: number, excludeCommandIds?: readonly string[]): RuntimeCommandAggregate[]
  listRecentSessionAggregates?(sessionId: string, limit: number): RuntimeCommandAggregate[]
  listPendingOutbox(limit: number): RuntimeCommandOutboxRow[]
  listBlockedOutbox(limit: number): RuntimeCommandOutboxRow[]
  recordOutboxTransientFailure(outboxId: string, errorCode: string, attemptedAt: string): void
  markOutboxBlocked(outboxId: string, errorCode: string, attemptedAt: string): void
  markOutboxProjected(outboxId: string, projectedAt: string): void
}

const CAPABILITY_RUNNERS: Readonly<Record<RuntimeCommandCapabilityName, RuntimeCommandProcessRunnerKind>> = {
  run_command: 'general_run_command',
  run_workspace_command: 'registered_workspace_command',
}

const SAFE_EXECUTION_PROFILE_KEYS = new Set([
  'schemaVersion',
  'outputContractVersion',
  'runnerKind',
  'shellMode',
  'cwdPolicy',
  'envPolicy',
  'sandboxMode',
  'timeoutMs',
  'maxOutputPreviewBytes',
  'maxOutputBytes',
  'foregroundTimeoutMs',
  'stallWatchdogMs',
  'secretRefCount',
  'secretPolicyHash',
  'secretBackgroundHandoff',
  'runtimeManagedEnvironmentEntryCount',
  'runtimeManagedEnvironmentEntryKeySetHash',
  'networkPolicy',
  'networkPolicyHash',
  'networkIsolation',
  'invocationCoreHash',
])

const OUTBOX_TRANSIENT_ERROR_CODES = new Set([
  'runtime_command_outbox_projection_failed',
])

const OUTBOX_BLOCKED_DIAGNOSTICS: ReadonlySet<string> = new Set(
  RUNTIME_COMMAND_OUTBOX_BLOCKED_DIAGNOSTICS,
)

type SafeProfilePolicy = Pick<
  RuntimeCommandSafeExecutionProfile,
  'shellMode' | 'cwdPolicy' | 'envPolicy' | 'sandboxMode'
>

const SAFE_PROFILE_POLICIES = {
  general_run_command: [
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_codex_shell_environment_policy',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_codex_shell_environment_policy',
      sandboxMode: 'codex_compatible_sandbox_policy',
    },
  ],
  registered_workspace_command: [
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'workspace_root_fixed',
      envPolicy: 'workspace_registration_env',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'workspace_root_fixed',
      envPolicy: 'isolated_minimal_env',
      sandboxMode: 'hbs_host_sandbox',
    },
  ],
} as const satisfies Readonly<Record<
  RuntimeCommandProcessRunnerKind,
  readonly SafeProfilePolicy[]
>>

/**
 * Read-only compatibility for facts prepared before Host-owned invocation
 * resolution. These labels are intentionally excluded from SAFE_PROFILE_POLICIES
 * so a new prepare can never reassert shell:true or inherited Host locale env.
 */
const LEGACY_STORED_SAFE_PROFILE_POLICIES: Readonly<Partial<Record<
  RuntimeCommandProcessRunnerKind,
  readonly SafeProfilePolicy[]
>>> = {
  general_run_command: [
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_bound_sanitized_environment_baseline',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_restricted_private_environment_baseline',
      sandboxMode: 'codex_compatible_sandbox_policy',
    },
    // Replay-only facts written before Codex-compatible policy intent received
    // its own truthful safe-profile label.
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_restricted_private_environment_baseline',
      sandboxMode: 'hbs_host_sandbox',
    },
    // Replay-only Stage 1 profiles from before child PATH stopped inheriting
    // filtered Host PATH entries. New prepares must use the Host-resolved
    // tool-family profile in SAFE_PROFILE_POLICIES.
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_resolved_minimal_env',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_resolved_minimal_env',
      sandboxMode: 'windows_os_sandbox',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_resolved_tool_family_minimal_env',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'host_authorized_cwd',
      envPolicy: 'host_resolved_tool_family_minimal_env',
      sandboxMode: 'windows_os_sandbox',
    },
    {
      shellMode: 'host_shell_true',
      cwdPolicy: 'workspace_root_fixed',
      envPolicy: 'host_locale_guard',
      sandboxMode: 'none_unsandboxed_host',
    },
    {
      shellMode: 'exec_file_shell_false',
      cwdPolicy: 'workspace_root_fixed',
      envPolicy: 'isolated_minimal_env',
      sandboxMode: 'windows_os_sandbox',
    },
  ],
}

type SchemaColumn = {
  name: string
  type: string
  notnull: 0 | 1
  pk: number
}

const EXPECTED_SCHEMA_COLUMNS: Readonly<Record<string, readonly SchemaColumn[]>> = {
  runtime_command_aggregates: [
    { name: 'command_id', type: 'TEXT', notnull: 0, pk: 1 },
    { name: 'schema_version', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'version', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'state', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'capability_id', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'capability_name', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'runner_kind', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'session_id', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'workspace_hash', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'intent_hash', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'execution_profile_hash', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'safe_execution_profile_json', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'target_process_spawn_state', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'final_state_known', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'terminal_reason_code', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'exit_code', type: 'INTEGER', notnull: 0, pk: 0 },
    { name: 'signal', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'sandbox_attempt_json', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'evidence_ref', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'log_ref', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'prepared_at', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'updated_at', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'terminal_at', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'last_event_id', type: 'TEXT', notnull: 1, pk: 0 },
  ],
  runtime_command_journal: [
    { name: 'event_id', type: 'TEXT', notnull: 0, pk: 1 },
    { name: 'command_id', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'sequence', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'event_type', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'payload_json', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'payload_sha256', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'observed_at', type: 'TEXT', notnull: 1, pk: 0 },
  ],
  runtime_command_outbox: [
    { name: 'outbox_id', type: 'TEXT', notnull: 0, pk: 1 },
    { name: 'command_id', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'sequence', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'journal_event_id', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'ledger_draft_id', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'ledger_dedupe_key', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'draft_record_json', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'draft_record_sha256', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'state', type: 'TEXT', notnull: 1, pk: 0 },
    { name: 'attempt_count', type: 'INTEGER', notnull: 1, pk: 0 },
    { name: 'last_error', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'last_attempt_at', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'projected_at', type: 'TEXT', notnull: 0, pk: 0 },
    { name: 'created_at', type: 'TEXT', notnull: 1, pk: 0 },
  ],
}

const EXPECTED_TABLE_CONSTRAINT_FRAGMENTS = new Map<string, readonly string[]>([
  ['runtime_command_aggregates', [
    'schema_version INTEGER NOT NULL CHECK (schema_version = 1)',
    'version INTEGER NOT NULL CHECK (version > 0)',
    `state TEXT NOT NULL CHECK (state IN (
      'prepared', 'spawn_observed', 'backgrounded',
      'termination_requested', 'settled', 'orphaned_unconfirmed'
    ))`,
    `capability_name TEXT NOT NULL CHECK (capability_name IN (
      'run_command', 'run_read_only_command',
      'run_verification_command', 'run_workspace_command'
    ))`,
    `runner_kind TEXT NOT NULL CHECK (runner_kind IN (
      'general_run_command', 'read_only_command',
      'verification_command', 'registered_workspace_command'
    ))`,
    `target_process_spawn_state TEXT NOT NULL CHECK (
      target_process_spawn_state IN ('not_started', 'started', 'unknown')
    )`,
    'final_state_known INTEGER NOT NULL CHECK (final_state_known IN (0, 1))',
  ]],
  ['runtime_command_journal', [
    'sequence INTEGER NOT NULL CHECK (sequence > 0)',
    `event_type TEXT NOT NULL CHECK (event_type IN (
      'prepared', 'spawn_observed', 'backgrounded',
      'termination_requested', 'settled', 'orphaned_unconfirmed'
    ))`,
  ]],
  ['runtime_command_outbox', [
    'sequence INTEGER NOT NULL CHECK (sequence > 0)',
    `state TEXT NOT NULL CHECK (state IN ('pending', 'projected', 'blocked'))`,
    'attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)',
  ]],
])

const EXPECTED_UNIQUE_CONSTRAINTS = new Map<string, readonly string[]>([
  ['runtime_command_journal', ['command_id,sequence']],
  ['runtime_command_outbox', ['command_id,sequence']],
])

const LEGACY_OUTBOX_INDEX_SQL = `
  CREATE INDEX runtime_command_outbox_state_idx
  ON runtime_command_outbox(state, created_at, command_id, sequence)
`

const EXPECTED_INDEX_SQL = new Map([
  ['runtime_command_aggregates_nonterminal_idx', `
    CREATE INDEX runtime_command_aggregates_nonterminal_idx
    ON runtime_command_aggregates(state, updated_at, command_id)
    WHERE state NOT IN ('settled', 'orphaned_unconfirmed')
  `],
  ['runtime_command_outbox_state_idx', `
    CREATE INDEX runtime_command_outbox_state_idx
    ON runtime_command_outbox(
      state, (last_attempt_at IS NOT NULL), last_attempt_at,
      created_at, command_id, sequence
    )
  `],
])

const EXPECTED_TRIGGER_SQL = new Map([
  ['runtime_command_journal_no_update', `
    CREATE TRIGGER runtime_command_journal_no_update
    BEFORE UPDATE ON runtime_command_journal
    BEGIN
      SELECT RAISE(ABORT, 'runtime_command_journal_append_only');
    END
  `],
  ['runtime_command_journal_no_delete', `
    CREATE TRIGGER runtime_command_journal_no_delete
    BEFORE DELETE ON runtime_command_journal
    BEGIN
      SELECT RAISE(ABORT, 'runtime_command_journal_append_only');
    END
  `],
])

export function ensureRuntimeCommandFactSchema(database: Database.Database): void {
  const migrate = database.transaction(() => {
    migrateLegacyOutboxIndex(database)
    database.exec(`
      CREATE TABLE IF NOT EXISTS runtime_command_aggregates (
        command_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        version INTEGER NOT NULL CHECK (version > 0),
        state TEXT NOT NULL CHECK (state IN (
          'prepared', 'spawn_observed', 'backgrounded',
          'termination_requested', 'settled', 'orphaned_unconfirmed'
        )),
        capability_id TEXT NOT NULL,
        capability_name TEXT NOT NULL CHECK (capability_name IN (
          'run_command', 'run_read_only_command',
          'run_verification_command', 'run_workspace_command'
        )),
        runner_kind TEXT NOT NULL CHECK (runner_kind IN (
          'general_run_command', 'read_only_command',
          'verification_command', 'registered_workspace_command'
        )),
        session_id TEXT,
        workspace_hash TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        execution_profile_hash TEXT NOT NULL,
        safe_execution_profile_json TEXT NOT NULL,
        target_process_spawn_state TEXT NOT NULL CHECK (
          target_process_spawn_state IN ('not_started', 'started', 'unknown')
        ),
        final_state_known INTEGER NOT NULL CHECK (final_state_known IN (0, 1)),
        terminal_reason_code TEXT,
        exit_code INTEGER,
        signal TEXT,
        sandbox_attempt_json TEXT,
        evidence_ref TEXT,
        log_ref TEXT,
        prepared_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        terminal_at TEXT,
        last_event_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runtime_command_journal (
        event_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        event_type TEXT NOT NULL CHECK (event_type IN (
          'prepared', 'spawn_observed', 'backgrounded',
          'termination_requested', 'settled', 'orphaned_unconfirmed'
        )),
        payload_json TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        UNIQUE (command_id, sequence),
        FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id)
      );

      CREATE TABLE IF NOT EXISTS runtime_command_outbox (
        outbox_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        journal_event_id TEXT NOT NULL,
        ledger_draft_id TEXT NOT NULL,
        ledger_dedupe_key TEXT NOT NULL,
        draft_record_json TEXT NOT NULL,
        draft_record_sha256 TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'projected', 'blocked')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        last_error TEXT,
        last_attempt_at TEXT,
        projected_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (command_id, sequence),
        FOREIGN KEY (command_id) REFERENCES runtime_command_aggregates(command_id),
        FOREIGN KEY (journal_event_id) REFERENCES runtime_command_journal(event_id),
        FOREIGN KEY (command_id, sequence)
          REFERENCES runtime_command_journal(command_id, sequence)
      );

      CREATE INDEX IF NOT EXISTS runtime_command_aggregates_nonterminal_idx
        ON runtime_command_aggregates(state, updated_at, command_id)
        WHERE state NOT IN ('settled', 'orphaned_unconfirmed');

      CREATE INDEX IF NOT EXISTS runtime_command_outbox_state_idx
        ON runtime_command_outbox(
          state, (last_attempt_at IS NOT NULL), last_attempt_at,
          created_at, command_id, sequence
        );

      CREATE TRIGGER IF NOT EXISTS runtime_command_journal_no_update
      BEFORE UPDATE ON runtime_command_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_journal_append_only');
      END;

      CREATE TRIGGER IF NOT EXISTS runtime_command_journal_no_delete
      BEFORE DELETE ON runtime_command_journal
      BEGIN
        SELECT RAISE(ABORT, 'runtime_command_journal_append_only');
      END;
    `)
    verifyRuntimeCommandFactSchema(database)
  })

  try {
    migrate.immediate()
  } catch {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
}

function migrateLegacyOutboxIndex(database: Database.Database): void {
  const existing = database.prepare(`
    SELECT sql FROM sqlite_master
    WHERE type = 'index' AND name = 'runtime_command_outbox_state_idx'
  `).get() as { sql: string | null } | undefined
  if (
    existing?.sql
    && normalizeSchemaSql(existing.sql) === normalizeSchemaSql(LEGACY_OUTBOX_INDEX_SQL)
  ) {
    database.exec('DROP INDEX runtime_command_outbox_state_idx')
  }
}

function verifyRuntimeCommandFactSchema(database: Database.Database): void {
  for (const [tableName, expected] of Object.entries(EXPECTED_SCHEMA_COLUMNS)) {
    const actual = (database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
      name: string
      type: string
      notnull: 0 | 1
      pk: number
    }>).map(({ name, type, notnull, pk }) => ({
      name,
      type: type.toUpperCase(),
      notnull,
      pk,
    }))
    if (canonicalRuntimeCommandSafeJson(actual) !== canonicalRuntimeCommandSafeJson(expected)) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
  }

  verifyTableConstraints(database)
  verifyUniqueConstraints(database)

  const expectedForeignKeys = new Map<string, readonly string[]>([
    ['runtime_command_journal', [
      'runtime_command_aggregates|command_id>command_id|NO ACTION|NO ACTION|NONE',
    ]],
    ['runtime_command_outbox', [
      'runtime_command_aggregates|command_id>command_id|NO ACTION|NO ACTION|NONE',
      'runtime_command_journal|command_id>command_id,sequence>sequence|NO ACTION|NO ACTION|NONE',
      'runtime_command_journal|journal_event_id>event_id|NO ACTION|NO ACTION|NONE',
    ]],
  ])
  for (const [tableName, expected] of expectedForeignKeys) {
    const actual = foreignKeySignatures(database, tableName)
    if (canonicalRuntimeCommandSafeJson(actual) !== canonicalRuntimeCommandSafeJson([...expected].sort())) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
  }

  verifySchemaObjects(database, 'index', EXPECTED_INDEX_SQL)
  verifySchemaObjects(database, 'trigger', EXPECTED_TRIGGER_SQL)
}

function verifyTableConstraints(database: Database.Database): void {
  for (const [tableName, expectedFragments] of EXPECTED_TABLE_CONSTRAINT_FRAGMENTS) {
    const table = database.prepare(`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?
    `).get(tableName) as { sql: string | null } | undefined
    if (!table?.sql) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    const normalizedTableSql = normalizeSchemaSql(table.sql)
    if (expectedFragments.some((fragment) => (
      !normalizedTableSql.includes(normalizeSchemaSql(fragment))
    ))) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
  }
}

function verifyUniqueConstraints(database: Database.Database): void {
  type IndexListRow = {
    name: string
    unique: 0 | 1
    origin: 'c' | 'u' | 'pk'
    partial: 0 | 1
  }
  for (const [tableName, expected] of EXPECTED_UNIQUE_CONSTRAINTS) {
    const indexes = database.prepare(`PRAGMA index_list(${tableName})`).all() as IndexListRow[]
    const actual = indexes
      .filter((index) => index.unique === 1 && index.origin === 'u' && index.partial === 0)
      .map((index) => {
        const columns = database.prepare(`
          SELECT name FROM pragma_index_info(?) ORDER BY seqno ASC
        `).all(index.name) as Array<{ name: string | null }>
        if (columns.some((column) => !column.name)) {
          throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
        }
        return columns.map((column) => column.name).join(',')
      })
      .sort()
    if (canonicalRuntimeCommandSafeJson(actual) !== canonicalRuntimeCommandSafeJson([...expected].sort())) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
  }
}

function foreignKeySignatures(database: Database.Database, tableName: string): string[] {
  type ForeignKeyRow = {
    id: number
    seq: number
    table: string
    from: string
    to: string
    on_update: string
    on_delete: string
    match: string
  }
  const rows = database.prepare(`PRAGMA foreign_key_list(${tableName})`).all() as ForeignKeyRow[]
  const grouped = new Map<number, ForeignKeyRow[]>()
  for (const row of rows) {
    const group = grouped.get(row.id) ?? []
    group.push(row)
    grouped.set(row.id, group)
  }
  return [...grouped.values()].map((group) => {
    const ordered = [...group].sort((left, right) => left.seq - right.seq)
    const first = ordered[0]
    const columns = ordered.map((row) => `${row.from}>${row.to}`).join(',')
    return `${first.table}|${columns}|${first.on_update}|${first.on_delete}|${first.match}`
  }).sort()
}

function verifySchemaObjects(
  database: Database.Database,
  type: 'index' | 'trigger',
  expectedObjects: ReadonlyMap<string, string>,
): void {
  for (const [name, expectedSql] of expectedObjects) {
    const object = database.prepare(`
      SELECT tbl_name, sql FROM sqlite_master WHERE type = ? AND name = ?
    `).get(type, name) as { tbl_name: string; sql: string | null } | undefined
    const expectedTable = name === 'runtime_command_aggregates_nonterminal_idx'
      ? 'runtime_command_aggregates'
      : name === 'runtime_command_outbox_state_idx'
        ? 'runtime_command_outbox'
        : 'runtime_command_journal'
    if (
      object?.tbl_name !== expectedTable
      || !object.sql
      || normalizeSchemaSql(object.sql) !== normalizeSchemaSql(expectedSql)
    ) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
  }
}

function normalizeSchemaSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().replace(/;$/, '').toLowerCase()
}

export function createRuntimeCommandFactStore(
  database: Database.Database,
): RuntimeCommandFactStore {
  ensureRuntimeCommandFactSchema(database)
  ensureRuntimeCommandExecutionControlSchema(database)
  const executionControlStore = createRuntimeCommandExecutionControlStore(database)

  const prepareTransaction = database.transaction((input: RuntimeCommandPrepareInput) => {
    const prepared = createPreparedFact(input)
    const existing = selectJournal(database, input.commandId, 1)
    if (existing) {
      return exactRetryOrDivergence(database, prepared.journal, existing)
    }
    if (selectAggregate(database, input.commandId)) {
      throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
    }

    insertAggregate(database, prepared.aggregate)
    insertJournal(database, prepared.journal)
    insertOutbox(database, prepared.outbox)
    if (input.executionControl) {
      prepareRuntimeCommandExecutionControl(database, input.commandId, input.executionControl)
    }
    return prepared
  })

  const appendLifecycleRecord = (
    input: RuntimeCommandLifecycleAppendInput,
  ): RuntimeCommandFactAppendResult => {
    const commandId = validateIdentifier(input.commandId)
    const expectedVersion = validatePositiveInteger(input.expectedVersion)
    const sequence = expectedVersion + 1
    const observedAt = normalizeTimestamp(input.observedAt)
    const eventId = runtimeCommandEventId(commandId, sequence)
    const current = selectAggregate(database, commandId)
    if (!current) {
      throw new RuntimeCommandFactError('runtime_command_fact_not_found')
    }

    const payload = validateTransitionPayload(input.payload, current)
    if (current.version !== expectedVersion) {
      const existing = selectJournal(database, commandId, sequence)
      if (existing && current.version >= sequence) {
        const requested = createRetryJournal(database, existing, input.eventType, payload)
        return exactRetryOrDivergence(database, requested, existing)
      }
      throw new RuntimeCommandFactError('runtime_command_fact_version_conflict')
    }
    const effectiveSandboxAttempt = payload.sandboxAttempt ?? current.sandboxAttempt
    assertSandboxAttemptLifecycleConsistency(input.eventType, payload, effectiveSandboxAttempt)
    if (
      effectiveSandboxAttempt?.attemptKind === 'host_full_access_execution'
      && effectiveSandboxAttempt.backendKind === 'host_broker_unsandboxed'
      && !executionControlStore.getByCommandId(commandId)
    ) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }

    if (current.state === 'orphaned_unconfirmed' && input.eventType === 'settled') {
      assertLateOrphanSettlementTruth(database, current, payload)
    }

    const prospective = reduceRuntimeCommandAggregate(
      current,
      input.eventType,
      payload,
      eventId,
      observedAt,
    )

    const fact = createAppendFact(prospective, input.eventType, payload, observedAt)
    const existing = selectJournal(database, commandId, sequence)
    if (existing) {
      return exactRetryOrDivergence(database, fact.journal, existing)
    }

    insertJournal(database, fact.journal)
    const update = database.prepare(`
      UPDATE runtime_command_aggregates SET
        version = @version,
        state = @state,
        target_process_spawn_state = @target_process_spawn_state,
        final_state_known = @final_state_known,
        terminal_reason_code = @terminal_reason_code,
        exit_code = @exit_code,
        signal = @signal,
        sandbox_attempt_json = @sandbox_attempt_json,
        evidence_ref = @evidence_ref,
        log_ref = @log_ref,
        updated_at = @updated_at,
        terminal_at = @terminal_at,
        last_event_id = @last_event_id
      WHERE command_id = @command_id AND version = @expected_version
    `).run(aggregateWriteParams(fact.aggregate, expectedVersion))
    if (update.changes !== 1) {
      throw new RuntimeCommandFactError('runtime_command_fact_version_conflict')
    }
    insertOutbox(database, fact.outbox)
    return fact
  }
  const appendTransaction = database.transaction(appendLifecycleRecord)

  const hostDirectTransaction = database.transaction((input: RuntimeCommandHostDirectCommitInput) => {
    if (
      (
        input.payload.targetProcessSpawnState === 'not_started'
          ? input.payload.finalStateKnown !== true
          : input.payload.targetProcessSpawnState === 'unknown'
            ? input.payload.finalStateKnown !== false
            : false
      )
      || (
        input.payload.targetProcessSpawnState === 'not_started'
        && input.payload.terminationReasonCode !== undefined
      )
    ) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    const observedAt = normalizeTimestamp(input.observedAt)
    const preparedControl = executionControlStore.getByExecutionId(input.executionId)
    if (!preparedControl || preparedControl.commandId !== input.commandId) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    let controlVersion = input.expectedControlVersion
    let factVersion = input.expectedFactVersion
    let control!: RuntimeCommandExecutionControlAppendResult
    let fact!: RuntimeCommandFactAppendResult
    let exactRetry = true
    const appendControl = (
      eventType: RuntimeCommandExecutionControlAppendInput['eventType'],
      payload: RuntimeCommandExecutionControlAppendInput['payload'],
    ) => {
      control = executionControlStore.append({
        executionId: input.executionId,
        expectedVersion: controlVersion,
        eventType,
        payload,
        observedAt,
      })
      controlVersion += 1
      exactRetry &&= control.exactRetry
    }
    const appendFact = (
      eventType: RuntimeCommandLifecycleAppendInput['eventType'],
      payload: RuntimeCommandLifecycleAppendInput['payload'],
    ) => {
      fact = appendLifecycleRecord({
        commandId: input.commandId,
        expectedVersion: factVersion,
        eventType,
        payload,
        observedAt,
      })
      factVersion += 1
      exactRetry &&= fact.exactRetry
    }
    if (input.payload.targetProcessSpawnState === 'started') {
      appendControl('target_spawn_observed', {
        targetProcessSpawnState: 'started',
      })
      appendFact('spawn_observed', {
        targetProcessSpawnState: 'started',
        finalStateKnown: false,
        ...(input.payload.evidenceRef ? { evidenceRef: input.payload.evidenceRef } : {}),
      })
    }
    if (input.payload.terminationReasonCode) {
      appendControl('termination_requested', {
        targetProcessSpawnState: input.payload.targetProcessSpawnState === 'started'
          ? 'started'
          : 'unknown',
        reasonCode: input.payload.terminationReasonCode,
      })
      if (input.payload.targetProcessSpawnState === 'started') {
        appendFact('termination_requested', {
          targetProcessSpawnState: 'started',
          finalStateKnown: false,
          reasonCode: input.payload.terminationReasonCode,
          ...(input.payload.evidenceRef ? { evidenceRef: input.payload.evidenceRef } : {}),
        })
      }
    }
    if (!input.payload.finalStateKnown) {
      const orphanSandboxAttempt = deriveHostDirectOrphanSandboxAttempt(
        input.payload.sandboxAttempt,
      )
      appendControl('marked_unknown', {
        targetProcessSpawnState: 'unknown',
        finalStateKnown: false,
        ...(input.payload.reasonCode ? { reasonCode: input.payload.reasonCode } : {}),
      })
      appendFact('orphaned_unconfirmed', {
        targetProcessSpawnState: 'unknown',
        finalStateKnown: false,
        reasonCode: 'runtime_command_orphaned_unconfirmed',
        ...(orphanSandboxAttempt ? { sandboxAttempt: orphanSandboxAttempt } : {}),
        ...(input.payload.evidenceRef ? { evidenceRef: input.payload.evidenceRef } : {}),
        ...(input.payload.logRef ? { logRef: input.payload.logRef } : {}),
      })
      return {
        fact,
        control,
        exactRetry,
      }
    }
    const settlementPayload: RuntimeCommandTransitionPayload = {
      targetProcessSpawnState: input.payload.targetProcessSpawnState,
      finalStateKnown: true,
      ...(input.payload.reasonCode ? { reasonCode: input.payload.reasonCode } : {}),
      ...(input.payload.exitCode !== undefined ? { exitCode: input.payload.exitCode } : {}),
      ...(input.payload.signal !== undefined ? { signal: input.payload.signal } : {}),
      ...(input.payload.sandboxAttempt ? { sandboxAttempt: input.payload.sandboxAttempt } : {}),
      ...(input.payload.evidenceRef ? { evidenceRef: input.payload.evidenceRef } : {}),
      ...(input.payload.logRef ? { logRef: input.payload.logRef } : {}),
    }
    appendControl('settled', {
      targetProcessSpawnState: input.payload.targetProcessSpawnState,
      finalStateKnown: true,
      ...(input.payload.reasonCode ? { reasonCode: input.payload.reasonCode } : {}),
      ...(input.payload.exitCode !== undefined ? { exitCode: input.payload.exitCode } : {}),
      ...(input.payload.signal !== undefined ? { signal: input.payload.signal } : {}),
    })
    appendFact('settled', settlementPayload)
    return {
      fact,
      control,
      exactRetry,
    }
  })

  return {
    ensureSchema() {
      ensureRuntimeCommandFactSchema(database)
      ensureRuntimeCommandExecutionControlSchema(database)
    },

    prepareCommand(input) {
      try {
        return prepareTransaction.immediate(input)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    appendLifecycle(input) {
      try {
        return appendTransaction.immediate(input)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    commitHostDirectResult(input) {
      try {
        return hostDirectTransaction.immediate(input)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    getAggregate(commandId) {
      try {
        return selectAggregate(database, validateIdentifier(commandId))
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    listJournal(commandId) {
      try {
        return (database.prepare(`
          SELECT * FROM runtime_command_journal
          WHERE command_id = ? ORDER BY sequence ASC
        `).all(validateIdentifier(commandId)) as JournalRow[]).map(mapJournalRow)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    listNonterminalCommandIds(limit, after = '') {
      return database.prepare(`
        SELECT command_id FROM runtime_command_aggregates
        WHERE state IN ('prepared', 'spawn_observed', 'backgrounded', 'termination_requested')
          AND command_id > ?
        ORDER BY command_id LIMIT ?
      `).pluck().all(after, validateLimit(limit)) as string[]
    },

    listNonterminalAggregates(limit, excludeCommandIds = []) {
      try {
        const exclusions = excludeCommandIds.map(validateIdentifier)
        const exclusionSql = exclusions.length > 0
          ? `AND command_id NOT IN (${exclusions.map(() => '?').join(', ')})`
          : ''
        return (database.prepare(`
          SELECT * FROM runtime_command_aggregates
          WHERE state IN ('prepared', 'spawn_observed', 'backgrounded', 'termination_requested')
          ${exclusionSql}
          ORDER BY updated_at ASC, command_id ASC LIMIT ?
        `).all(...exclusions, validateLimit(limit)) as AggregateRow[]).map(mapAggregateRow)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    listRecentSessionAggregates(sessionId, limit) {
      try {
        return (database.prepare(`
          SELECT * FROM runtime_command_aggregates
          WHERE session_id = ?
          ORDER BY updated_at DESC, command_id DESC LIMIT ?
        `).all(validateIdentifier(sessionId), validateLimit(limit)) as AggregateRow[])
          .map(mapAggregateRow)
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },

    listPendingOutbox(limit) {
      return listOutboxByState(database, 'pending', limit)
    },

    listBlockedOutbox(limit) {
      return listOutboxByState(database, 'blocked', limit)
    },

    recordOutboxTransientFailure(outboxId, errorCode, attemptedAt) {
      updateOutboxState(database, {
        outboxId,
        fromState: 'pending',
        state: 'pending',
        errorCode,
        attemptedAt,
      })
    },

    markOutboxBlocked(outboxId, errorCode, attemptedAt) {
      updateOutboxState(database, {
        outboxId,
        fromState: 'pending',
        state: 'blocked',
        errorCode,
        attemptedAt,
      })
    },

    markOutboxProjected(outboxId, projectedAt) {
      try {
        const safeOutboxId = validateIdentifier(outboxId)
        const safeProjectedAt = normalizeTimestamp(projectedAt)
        const result = database.prepare(`
          UPDATE runtime_command_outbox SET
            state = 'projected',
            attempt_count = attempt_count + 1,
            last_error = NULL,
            last_attempt_at = ?,
            projected_at = ?
          WHERE outbox_id = ? AND state = 'pending'
        `).run(safeProjectedAt, safeProjectedAt, safeOutboxId)
        if (result.changes !== 1 && !selectOutbox(database, safeOutboxId, 'projected')) {
          throw new RuntimeCommandFactError('runtime_command_fact_not_found')
        }
      } catch (error) {
        throw normalizeStoreError(error)
      }
    },
  }
}

function createRetryJournal(
  database: Database.Database,
  existing: RuntimeCommandJournalEvent,
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>,
  payload: RuntimeCommandTransitionPayload,
): RuntimeCommandJournalEvent {
  if (sha256(existing.payloadJson) !== existing.payloadSha256) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  assertRetryPayloadSemantics(eventType, payload)
  const previous = selectJournal(database, existing.commandId, existing.sequence - 1)
  if (!previous || sha256(previous.payloadJson) !== previous.payloadSha256) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const previousPayload = parseStoredJson<Record<string, unknown>>(previous.payloadJson)
  if (!isRecord(previousPayload)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }

  const targetProcessSpawnState = eventType === 'orphaned_unconfirmed'
    ? 'unknown'
    : eventType === 'settled'
      ? previousPayload.targetProcessSpawnState === 'started'
        ? 'started'
        : payload.targetProcessSpawnState
      : 'started'
  const requestedPayload: Record<string, unknown> = {
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    commandId: existing.commandId,
    sequence: existing.sequence,
    eventType,
    aggregateState: eventType,
    targetProcessSpawnState,
    finalStateKnown: eventType === 'settled',
  }

  if (eventType === 'termination_requested' && payload.reasonCode !== undefined) {
    requestedPayload.reasonCode = payload.reasonCode
  } else if (eventType === 'settled') {
    const settledReason = payload.reasonCode ?? (
      previous.eventType === 'orphaned_unconfirmed'
        ? undefined
        : previousPayload.reasonCode
    )
    if (settledReason !== undefined) requestedPayload.reasonCode = settledReason
    if (Object.prototype.hasOwnProperty.call(payload, 'exitCode')) {
      requestedPayload.exitCode = payload.exitCode
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'signal')) {
      requestedPayload.signal = payload.signal
    }
  } else if (eventType === 'orphaned_unconfirmed') {
    requestedPayload.reasonCode = 'runtime_command_orphaned_unconfirmed'
  }

  const sandboxAttempt = payload.sandboxAttempt ?? previousPayload.sandboxAttempt
  if (sandboxAttempt !== undefined) requestedPayload.sandboxAttempt = sandboxAttempt
  if (payload.evidenceRef !== undefined) requestedPayload.evidenceRef = payload.evidenceRef
  if (payload.logRef !== undefined) requestedPayload.logRef = payload.logRef

  const payloadJson = canonicalRuntimeCommandSafeJson(requestedPayload)
  return {
    ...existing,
    eventType,
    payloadJson,
    payloadSha256: sha256(payloadJson),
  }
}

function assertLateOrphanSettlementTruth(
  database: Database.Database,
  aggregate: RuntimeCommandAggregate,
  payload: RuntimeCommandTransitionPayload,
): void {
  if (
    aggregate.version <= 1
    || aggregate.targetProcessSpawnState !== 'unknown'
    || aggregate.finalStateKnown
    || aggregate.terminalReasonCode !== RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE
    || aggregate.lastEventId !== runtimeCommandEventId(aggregate.commandId, aggregate.version)
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }

  const orphan = selectJournal(database, aggregate.commandId, aggregate.version)
  const previous = selectJournal(database, aggregate.commandId, aggregate.version - 1)
  if (!orphan || !previous) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  if (
    sha256(orphan.payloadJson) !== orphan.payloadSha256
    || sha256(previous.payloadJson) !== previous.payloadSha256
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }

  const orphanPayload = parseStoredJson<Record<string, unknown>>(orphan.payloadJson)
  const previousPayload = parseStoredJson<Record<string, unknown>>(previous.payloadJson)
  if (!isRecord(orphanPayload) || !isRecord(previousPayload)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  if (
    orphan.commandId !== aggregate.commandId
    || orphan.sequence !== aggregate.version
    || orphan.eventId !== aggregate.lastEventId
    || orphan.eventType !== 'orphaned_unconfirmed'
    || orphanPayload.schemaVersion !== RUNTIME_COMMAND_FACT_SCHEMA_VERSION
    || orphanPayload.commandId !== aggregate.commandId
    || orphanPayload.sequence !== aggregate.version
    || orphanPayload.eventType !== 'orphaned_unconfirmed'
    || orphanPayload.aggregateState !== 'orphaned_unconfirmed'
    || orphanPayload.targetProcessSpawnState !== 'unknown'
    || orphanPayload.finalStateKnown !== false
    || orphanPayload.reasonCode !== RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE
    || previous.commandId !== aggregate.commandId
    || previous.sequence !== aggregate.version - 1
    || previous.eventId !== runtimeCommandEventId(aggregate.commandId, aggregate.version - 1)
    || previousPayload.schemaVersion !== RUNTIME_COMMAND_FACT_SCHEMA_VERSION
    || previousPayload.commandId !== aggregate.commandId
    || previousPayload.sequence !== aggregate.version - 1
    || previousPayload.eventType !== previous.eventType
    || previousPayload.aggregateState !== previous.eventType
    || previousPayload.finalStateKnown !== false
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }

  const expectedTargetProcessSpawnState = previous.eventType === 'prepared'
    ? 'not_started'
    : previous.eventType === 'spawn_observed'
      || previous.eventType === 'backgrounded'
      || previous.eventType === 'termination_requested'
      ? 'started'
      : undefined
  if (
    expectedTargetProcessSpawnState === undefined
    || previousPayload.targetProcessSpawnState !== expectedTargetProcessSpawnState
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  if (
    payload.targetProcessSpawnState !== expectedTargetProcessSpawnState
    || payload.finalStateKnown !== true
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }
}

function assertRetryPayloadSemantics(
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>,
  payload: RuntimeCommandTransitionPayload,
): void {
  if (
    (eventType === 'spawn_observed' || eventType === 'backgrounded')
    && (
      payload.reasonCode !== undefined
      || payload.exitCode !== undefined
      || payload.signal !== undefined
    )
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }
  if (
    eventType === 'termination_requested'
    && (payload.exitCode !== undefined || payload.signal !== undefined)
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }
}

function createPreparedFact(input: RuntimeCommandPrepareInput): RuntimeCommandFactAppendResult {
  const commandId = validateIdentifier(input.commandId)
  const capabilityId = validateIdentifier(input.capabilityId)
  const capabilityName = validateCapabilityRunner(input.capabilityName, input.runnerKind)
  const runnerKind = input.runnerKind
  const sessionId = input.sessionId === undefined ? undefined : validateIdentifier(input.sessionId)
  const workspaceHash = validateSha256(input.workspaceHash)
  const intentHash = validateSha256(input.intentHash)
  const executionProfileHash = validateSha256(input.executionProfileHash)
  const safeExecutionProfile = validateSafeExecutionProfile(input.safeExecutionProfile, runnerKind)
  const observedAt = normalizeTimestamp(input.observedAt)
  const eventId = runtimeCommandEventId(commandId, 1)
  const aggregate: RuntimeCommandAggregate = {
    commandId,
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    version: 1,
    state: 'prepared',
    capabilityId,
    capabilityName,
    runnerKind,
    ...(sessionId ? { sessionId } : {}),
    workspaceHash,
    intentHash,
    executionProfileHash,
    safeExecutionProfile,
    targetProcessSpawnState: 'not_started',
    finalStateKnown: false,
    preparedAt: observedAt,
    updatedAt: observedAt,
    lastEventId: eventId,
  }
  const payloadJson = canonicalRuntimeCommandSafeJson({
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    commandId,
    sequence: 1,
    eventType: 'prepared',
    aggregateState: 'prepared',
    capabilityId,
    capabilityName,
    runnerKind,
    ...(sessionId ? { sessionId } : {}),
    workspaceHash,
    intentHash,
    executionProfileHash,
    safeExecutionProfile,
    targetProcessSpawnState: 'not_started',
    finalStateKnown: false,
  })
  const journal: RuntimeCommandJournalEvent = {
    eventId,
    commandId,
    sequence: 1,
    eventType: 'prepared',
    payloadJson,
    payloadSha256: sha256(payloadJson),
    observedAt,
  }
  return {
    aggregate,
    journal,
    outbox: createOutbox(aggregate, journal),
    exactRetry: false,
  }
}

function createAppendFact(
  aggregate: RuntimeCommandAggregate,
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>,
  rawPayload: RuntimeCommandTransitionPayload,
  observedAt: string,
): RuntimeCommandFactAppendResult {
  const payload = validateTransitionPayload(rawPayload, aggregate)
  const payloadJson = canonicalRuntimeCommandSafeJson({
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    commandId: aggregate.commandId,
    sequence: aggregate.version,
    eventType,
    aggregateState: aggregate.state,
    targetProcessSpawnState: aggregate.targetProcessSpawnState,
    finalStateKnown: aggregate.finalStateKnown,
    ...(aggregate.terminalReasonCode ? { reasonCode: aggregate.terminalReasonCode } : {}),
    ...(aggregate.exitCode !== undefined ? { exitCode: aggregate.exitCode } : {}),
    ...(aggregate.signal !== undefined ? { signal: aggregate.signal } : {}),
    ...(aggregate.sandboxAttempt ? { sandboxAttempt: aggregate.sandboxAttempt } : {}),
    ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
    ...(payload.logRef ? { logRef: payload.logRef } : {}),
  })
  const journal: RuntimeCommandJournalEvent = {
    eventId: aggregate.lastEventId,
    commandId: aggregate.commandId,
    sequence: aggregate.version,
    eventType,
    payloadJson,
    payloadSha256: sha256(payloadJson),
    observedAt,
  }
  return {
    aggregate,
    journal,
    outbox: createOutbox(aggregate, journal),
    exactRetry: false,
  }
}

function createOutbox(
  aggregate: RuntimeCommandAggregate,
  journal: RuntimeCommandJournalEvent,
): RuntimeCommandOutboxRow {
  const outboxId = runtimeCommandOutboxId(aggregate.commandId, journal.sequence)
  const draftRecord = createRuntimeCommandLifecycleDraftRecord({ aggregate, journal, outboxId })
  const draftRecordJson = canonicalRuntimeCommandSafeJson(draftRecord)
  const ledgerDraftId = runtimeCommandLedgerDraftId(aggregate.commandId, journal.sequence)
  return {
    outboxId,
    commandId: aggregate.commandId,
    sequence: journal.sequence,
    journalEventId: journal.eventId,
    ledgerDraftId,
    ledgerDedupeKey: ledgerDraftId,
    draftRecordJson,
    draftRecordSha256: sha256(draftRecordJson),
    state: 'pending',
    attemptCount: 0,
    createdAt: journal.observedAt,
  }
}

function exactRetryOrDivergence(
  database: Database.Database,
  requested: RuntimeCommandJournalEvent,
  existing: RuntimeCommandJournalEvent,
): RuntimeCommandFactAppendResult {
  if (
    existing.eventId !== requested.eventId
    || existing.commandId !== requested.commandId
    || existing.sequence !== requested.sequence
    || existing.eventType !== requested.eventType
    || existing.payloadSha256 !== requested.payloadSha256
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_replay_diverged')
  }
  const outbox = selectOutboxBySequence(database, existing.commandId, existing.sequence)
  if (!outbox) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const persistedAggregate = selectAggregate(database, existing.commandId)
  if (!persistedAggregate) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return {
    aggregate: persistedAggregate,
    journal: existing,
    outbox,
    exactRetry: true,
  }
}

function validateSafeExecutionProfile(
  value: RuntimeCommandSafeExecutionProfile,
  runnerKind: RuntimeCommandProcessRunnerKind,
): RuntimeCommandSafeExecutionProfile {
  return validateSafeExecutionProfileAgainstPolicies(
    value,
    runnerKind,
    SAFE_PROFILE_POLICIES[runnerKind],
    [],
    false,
  )
}

function validateStoredSafeExecutionProfile(
  value: RuntimeCommandSafeExecutionProfile,
  runnerKind: RuntimeCommandProcessRunnerKind,
): RuntimeCommandSafeExecutionProfile {
  return validateSafeExecutionProfileAgainstPolicies(
    value,
    runnerKind,
    SAFE_PROFILE_POLICIES[runnerKind],
    LEGACY_STORED_SAFE_PROFILE_POLICIES[runnerKind] ?? [],
    true,
  )
}

function validateSafeExecutionProfileAgainstPolicies(
  value: RuntimeCommandSafeExecutionProfile,
  runnerKind: RuntimeCommandProcessRunnerKind,
  currentPolicies: readonly SafeProfilePolicy[],
  legacyStoredPolicies: readonly SafeProfilePolicy[],
  allowLegacyStoredBindings: boolean,
): RuntimeCommandSafeExecutionProfile {
  if (!isRecord(value) || Object.keys(value).some((key) => !SAFE_EXECUTION_PROFILE_KEYS.has(key))) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const hasNetworkPolicy = value.networkPolicy !== undefined || value.networkPolicyHash !== undefined
  const networkPolicyBinding = hasNetworkPolicy && isRuntimeCommandNetworkPolicyBinding({
    networkPolicy: value.networkPolicy,
    networkPolicyHash: value.networkPolicyHash,
  })
  const matchesPolicy = (policy: SafeProfilePolicy) => (
    value.shellMode === policy.shellMode
    && value.cwdPolicy === policy.cwdPolicy
    && value.envPolicy === policy.envPolicy
    && value.sandboxMode === policy.sandboxMode
  )
  const currentPolicy = currentPolicies.some(matchesPolicy)
  const legacyStoredPolicy = !currentPolicy && legacyStoredPolicies.some(matchesPolicy)
  const timingValid = currentPolicy
    ? hasCurrentRuntimeCommandTiming(value)
    : legacyStoredPolicy && hasLegacyStoredRuntimeCommandTiming(value)
  const hasExplicitCurrentOutputContract = value.outputContractVersion === 1
  const hasTransitionalExactOutputContract = allowLegacyStoredBindings
    && value.outputContractVersion === undefined
    && value.maxOutputPreviewBytes !== undefined
    && value.maxOutputBytes === RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES
  const usesCurrentOutputContract = hasExplicitCurrentOutputContract
    || hasTransitionalExactOutputContract
  const usesLegacyOutputContract = allowLegacyStoredBindings
    && value.outputContractVersion === undefined
    && value.maxOutputPreviewBytes === undefined
    && value.runtimeManagedEnvironmentEntryCount === undefined
    && value.runtimeManagedEnvironmentEntryKeySetHash === undefined
  if (
    value.schemaVersion !== RUNTIME_COMMAND_FACT_SCHEMA_VERSION
    || value.runnerKind !== runnerKind
    || (!currentPolicy && !legacyStoredPolicy)
    || !timingValid
    || (value.maxOutputPreviewBytes !== undefined && (
      !Number.isSafeInteger(value.maxOutputPreviewBytes)
      || value.maxOutputPreviewBytes < 1
      || value.maxOutputPreviewBytes > RUNTIME_COMMAND_MAX_OUTPUT_PREVIEW_BYTES
    ))
    || (!usesCurrentOutputContract && !usesLegacyOutputContract)
    || (usesCurrentOutputContract && (
      value.maxOutputPreviewBytes === undefined
      || value.maxOutputBytes !== RUNTIME_COMMAND_HARD_PRODUCED_OUTPUT_BYTES
    ))
    || (usesLegacyOutputContract && !isPositiveBoundedInteger(value.maxOutputBytes))
    || (value.secretRefCount !== undefined && (
      !Number.isSafeInteger(value.secretRefCount)
      || value.secretRefCount < 1
      || value.secretRefCount > 32
    ))
    || (value.secretPolicyHash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(value.secretPolicyHash))
    || (value.secretBackgroundHandoff !== undefined && value.secretBackgroundHandoff !== 'forbidden')
    || (value.runtimeManagedEnvironmentEntryCount !== undefined && (
      !Number.isSafeInteger(value.runtimeManagedEnvironmentEntryCount)
      || value.runtimeManagedEnvironmentEntryCount < 0
      || value.runtimeManagedEnvironmentEntryCount > 64
    ))
    || (value.runtimeManagedEnvironmentEntryKeySetHash !== undefined
      && !/^sha256:[a-f0-9]{64}$/.test(value.runtimeManagedEnvironmentEntryKeySetHash))
    || ((value.runtimeManagedEnvironmentEntryCount === undefined)
      !== (value.runtimeManagedEnvironmentEntryKeySetHash === undefined))
    || (usesCurrentOutputContract
      && (runnerKind === 'general_run_command'
        || value.sandboxMode === 'hbs_host_sandbox'
        || value.sandboxMode === 'windows_os_sandbox')
      && value.runtimeManagedEnvironmentEntryCount === undefined)
    || (hasNetworkPolicy && !networkPolicyBinding)
    || (networkPolicyBinding && value.networkIsolation !== undefined)
    || (value.networkIsolation !== undefined && value.networkIsolation !== 'unavailable')
    || (value.invocationCoreHash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(value.invocationCoreHash))
    || (value.invocationCoreHash !== undefined && runnerKind !== 'general_run_command')
    || ((value.secretRefCount === undefined) !== (value.secretPolicyHash === undefined))
    || (value.secretRefCount !== undefined && (
      value.secretBackgroundHandoff !== 'forbidden'
      || (!networkPolicyBinding && value.networkIsolation !== 'unavailable')
    ))
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const canonical = canonicalRuntimeCommandSafeJson(value)
  return JSON.parse(canonical) as RuntimeCommandSafeExecutionProfile
}

function hasCurrentRuntimeCommandTiming(value: RuntimeCommandSafeExecutionProfile): boolean {
  return isPositiveIntegerAtMost(value.timeoutMs, RUNTIME_COMMAND_MAX_TIMEOUT_MS)
    && (value.foregroundTimeoutMs === undefined
      || isPositiveIntegerAtMost(value.foregroundTimeoutMs, value.timeoutMs))
    && (value.stallWatchdogMs === undefined
      || isPositiveIntegerAtMost(value.stallWatchdogMs, value.timeoutMs))
}

/**
 * Historical policy labels remain readable so an existing ledger can be
 * audited. Their old timing range is never admitted by prepareCommand and the
 * legacy label prevents the record from being mistaken for current policy.
 */
function hasLegacyStoredRuntimeCommandTiming(value: RuntimeCommandSafeExecutionProfile): boolean {
  return isNonnegativeBoundedInteger(value.timeoutMs)
    && (value.foregroundTimeoutMs === undefined
      || isNonnegativeBoundedInteger(value.foregroundTimeoutMs))
    && (value.stallWatchdogMs === undefined
      || isNonnegativeBoundedInteger(value.stallWatchdogMs))
}

function isPositiveIntegerAtMost(value: unknown, maximum: number): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= maximum
}

function validateTransitionPayload(
  value: RuntimeCommandTransitionPayload,
  aggregate: Pick<RuntimeCommandAggregate, 'capabilityName' | 'runnerKind' | 'safeExecutionProfile'>,
): RuntimeCommandTransitionPayload {
  if (!isRecord(value)) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const allowed = new Set([
    'targetProcessSpawnState', 'finalStateKnown', 'reasonCode', 'exitCode',
    'signal', 'sandboxAttempt', 'evidenceRef', 'logRef',
  ])
  if (
    Object.keys(value).some((key) => !allowed.has(key))
    || !['not_started', 'started', 'unknown'].includes(value.targetProcessSpawnState)
    || typeof value.finalStateKnown !== 'boolean'
    || (value.reasonCode !== undefined && !isSafeReasonCode(value.reasonCode))
    || (value.exitCode !== undefined && value.exitCode !== null && !Number.isInteger(value.exitCode))
    || (value.signal !== undefined && value.signal !== null && !isSafeIdentifier(value.signal))
    || (value.evidenceRef !== undefined && !isSafeIdentifier(value.evidenceRef))
    || (value.logRef !== undefined && !isSafeIdentifier(value.logRef))
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const sandboxAttempt = value.sandboxAttempt === undefined
    ? undefined
    : parseCommandExecutionSandboxAttemptTruth(value.sandboxAttempt)
  if (
    (value.sandboxAttempt !== undefined && !sandboxAttempt)
    || (sandboxAttempt && (
      sandboxAttempt.capabilityName !== aggregate.capabilityName
      || sandboxAttempt.runnerKind !== aggregate.runnerKind
      || (sandboxAttempt.attemptKind === 'default_host_shell'
        || sandboxAttempt.attemptKind === 'host_full_access_execution'
        ? aggregate.safeExecutionProfile.sandboxMode !== 'none_unsandboxed_host'
        : aggregate.safeExecutionProfile.sandboxMode !== 'windows_os_sandbox')
      || ('targetProcessSpawnState' in sandboxAttempt
        && sandboxAttempt.targetProcessSpawnState !== value.targetProcessSpawnState)
    ))
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  const canonical = canonicalRuntimeCommandSafeJson({
    ...value,
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
  })
  return JSON.parse(canonical) as RuntimeCommandTransitionPayload
}

function deriveHostDirectOrphanSandboxAttempt(
  value: RuntimeCommandTransitionPayload['sandboxAttempt'],
): RuntimeCommandTransitionPayload['sandboxAttempt'] {
  if (value === undefined) return undefined
  const parsed = parseCommandExecutionSandboxAttemptTruth(value)
  if (!parsed) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  if (parsed.attemptKind !== 'windows_command_runner_sandbox') return parsed
  const orphanAttempt = deriveRuntimeCommandWindowsSandboxOrphanAttemptTruth(parsed)
  if (!orphanAttempt) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }
  return orphanAttempt
}

function assertSandboxAttemptLifecycleConsistency(
  eventType: Exclude<RuntimeCommandLifecycleEventType, 'prepared'>,
  payload: RuntimeCommandTransitionPayload,
  sandboxAttempt: RuntimeCommandTransitionPayload['sandboxAttempt'],
): void {
  if (!hasRuntimeCommandSandboxAttemptLifecycleConsistency({
    eventType,
    targetProcessSpawnState: payload.targetProcessSpawnState,
    finalStateKnown: payload.finalStateKnown,
    sandboxAttempt,
    ...(eventType === 'orphaned_unconfirmed'
      ? { reasonCode: RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE }
      : payload.reasonCode ? { reasonCode: payload.reasonCode } : {}),
    ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
  })) {
    throw new RuntimeCommandFactError('runtime_command_fact_invalid_transition')
  }
}

function validateCapabilityRunner(
  capabilityName: RuntimeCommandCapabilityName,
  runnerKind: RuntimeCommandProcessRunnerKind,
): RuntimeCommandCapabilityName {
  if (CAPABILITY_RUNNERS[capabilityName] !== runnerKind) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return capabilityName
}

function insertAggregate(database: Database.Database, aggregate: RuntimeCommandAggregate): void {
  database.prepare(`
    INSERT INTO runtime_command_aggregates (
      command_id, schema_version, version, state, capability_id, capability_name,
      runner_kind, session_id, workspace_hash, intent_hash, execution_profile_hash,
      safe_execution_profile_json, target_process_spawn_state, final_state_known,
      terminal_reason_code, exit_code, signal, sandbox_attempt_json, evidence_ref,
      log_ref, prepared_at, updated_at, terminal_at, last_event_id
    ) VALUES (
      @command_id, @schema_version, @version, @state, @capability_id, @capability_name,
      @runner_kind, @session_id, @workspace_hash, @intent_hash, @execution_profile_hash,
      @safe_execution_profile_json, @target_process_spawn_state, @final_state_known,
      @terminal_reason_code, @exit_code, @signal, @sandbox_attempt_json, @evidence_ref,
      @log_ref, @prepared_at, @updated_at, @terminal_at, @last_event_id
    )
  `).run(aggregateWriteParams(aggregate))
}

function aggregateWriteParams(aggregate: RuntimeCommandAggregate, expectedVersion?: number) {
  return {
    command_id: aggregate.commandId,
    schema_version: aggregate.schemaVersion,
    version: aggregate.version,
    state: aggregate.state,
    capability_id: aggregate.capabilityId,
    capability_name: aggregate.capabilityName,
    runner_kind: aggregate.runnerKind,
    session_id: aggregate.sessionId ?? null,
    workspace_hash: aggregate.workspaceHash,
    intent_hash: aggregate.intentHash,
    execution_profile_hash: aggregate.executionProfileHash,
    safe_execution_profile_json: canonicalRuntimeCommandSafeJson(aggregate.safeExecutionProfile),
    target_process_spawn_state: aggregate.targetProcessSpawnState,
    final_state_known: aggregate.finalStateKnown ? 1 : 0,
    terminal_reason_code: aggregate.terminalReasonCode ?? null,
    exit_code: aggregate.exitCode ?? null,
    signal: aggregate.signal ?? null,
    sandbox_attempt_json: aggregate.sandboxAttempt
      ? canonicalRuntimeCommandSafeJson(aggregate.sandboxAttempt)
      : null,
    evidence_ref: aggregate.evidenceRef ?? null,
    log_ref: aggregate.logRef ?? null,
    prepared_at: aggregate.preparedAt,
    updated_at: aggregate.updatedAt,
    terminal_at: aggregate.terminalAt ?? null,
    last_event_id: aggregate.lastEventId,
    expected_version: expectedVersion,
  }
}

function insertJournal(database: Database.Database, journal: RuntimeCommandJournalEvent): void {
  database.prepare(`
    INSERT INTO runtime_command_journal (
      event_id, command_id, sequence, event_type, payload_json, payload_sha256, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    journal.eventId,
    journal.commandId,
    journal.sequence,
    journal.eventType,
    journal.payloadJson,
    journal.payloadSha256,
    journal.observedAt,
  )
}

function insertOutbox(database: Database.Database, outbox: RuntimeCommandOutboxRow): void {
  database.prepare(`
    INSERT INTO runtime_command_outbox (
      outbox_id, command_id, sequence, journal_event_id, ledger_draft_id,
      ledger_dedupe_key, draft_record_json, draft_record_sha256, state,
      attempt_count, last_error, last_attempt_at, projected_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    outbox.outboxId,
    outbox.commandId,
    outbox.sequence,
    outbox.journalEventId,
    outbox.ledgerDraftId,
    outbox.ledgerDedupeKey,
    outbox.draftRecordJson,
    outbox.draftRecordSha256,
    outbox.state,
    outbox.attemptCount,
    outbox.lastError ?? null,
    outbox.lastAttemptAt ?? null,
    outbox.projectedAt ?? null,
    outbox.createdAt,
  )
}

function selectAggregate(
  database: Database.Database,
  commandId: string,
): RuntimeCommandAggregate | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_aggregates WHERE command_id = ?
  `).get(commandId) as AggregateRow | undefined
  return row ? mapAggregateRow(row) : undefined
}

function selectJournal(
  database: Database.Database,
  commandId: string,
  sequence: number,
): RuntimeCommandJournalEvent | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_journal WHERE command_id = ? AND sequence = ?
  `).get(commandId, sequence) as JournalRow | undefined
  return row ? mapJournalRow(row) : undefined
}

function selectOutboxBySequence(
  database: Database.Database,
  commandId: string,
  sequence: number,
): RuntimeCommandOutboxRow | undefined {
  const row = database.prepare(`
    SELECT * FROM runtime_command_outbox WHERE command_id = ? AND sequence = ?
  `).get(commandId, sequence) as OutboxRow | undefined
  return row ? mapOutboxRow(row) : undefined
}

function selectOutbox(
  database: Database.Database,
  outboxId: string,
  state?: RuntimeCommandOutboxRow['state'],
): RuntimeCommandOutboxRow | undefined {
  const row = state
    ? database.prepare(`
        SELECT * FROM runtime_command_outbox WHERE outbox_id = ? AND state = ?
      `).get(outboxId, state) as OutboxRow | undefined
    : database.prepare(`
        SELECT * FROM runtime_command_outbox WHERE outbox_id = ?
      `).get(outboxId) as OutboxRow | undefined
  return row ? mapOutboxRow(row) : undefined
}

function listOutboxByState(
  database: Database.Database,
  state: 'pending' | 'blocked',
  limit: number,
): RuntimeCommandOutboxRow[] {
  try {
    const safeLimit = validateLimit(limit)
    if (state === 'pending') {
      return (database.prepare(`
        SELECT current.*, (
          SELECT COUNT(*) FROM runtime_command_outbox AS prior
          WHERE prior.command_id = current.command_id AND prior.sequence < current.sequence
        ) <> current.sequence - 1 AS missing_prefix
        FROM runtime_command_outbox AS current
        WHERE current.state = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM runtime_command_outbox AS prior
            WHERE prior.command_id = current.command_id
              AND prior.sequence < current.sequence
              AND prior.state <> 'projected'
          )
        ORDER BY
          (current.last_attempt_at IS NOT NULL) ASC,
          current.last_attempt_at ASC,
          current.created_at ASC,
          current.command_id ASC,
          current.sequence ASC
        LIMIT ?
      `).all(safeLimit) as OutboxRow[]).map(mapOutboxRow)
    }
    return (database.prepare(`
      SELECT * FROM runtime_command_outbox
      WHERE state = 'blocked'
      ORDER BY created_at ASC, command_id ASC, sequence ASC LIMIT ?
    `).all(safeLimit) as OutboxRow[]).map(mapOutboxRow)
  } catch (error) {
    throw normalizeStoreError(error)
  }
}

function updateOutboxState(
  database: Database.Database,
  input: {
    outboxId: string
    fromState: 'pending'
    state: 'pending' | 'blocked'
    errorCode: string
    attemptedAt: string
  },
): void {
  try {
    const outboxId = validateIdentifier(input.outboxId)
    const attemptedAt = normalizeTimestamp(input.attemptedAt)
    const allowedErrors = input.state === 'blocked'
      ? OUTBOX_BLOCKED_DIAGNOSTICS
      : OUTBOX_TRANSIENT_ERROR_CODES
    if (!allowedErrors.has(input.errorCode)) {
      throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
    }
    const result = database.prepare(`
      UPDATE runtime_command_outbox SET
        state = ?,
        attempt_count = attempt_count + 1,
        last_error = ?,
        last_attempt_at = ?
      WHERE outbox_id = ? AND state = ?
    `).run(input.state, input.errorCode, attemptedAt, outboxId, input.fromState)
    if (result.changes !== 1) {
      const existing = selectOutbox(database, outboxId, input.state)
      if (!existing) throw new RuntimeCommandFactError('runtime_command_fact_not_found')
    }
  } catch (error) {
    throw normalizeStoreError(error)
  }
}

function mapAggregateRow(row: AggregateRow): RuntimeCommandAggregate {
  const safeExecutionProfile = validateStoredSafeExecutionProfile(
    parseStoredJson<RuntimeCommandSafeExecutionProfile>(row.safe_execution_profile_json),
    row.runner_kind,
  )
  const rawSandboxAttempt = row.sandbox_attempt_json
    ? parseStoredJson<unknown>(row.sandbox_attempt_json)
    : undefined
  const sandboxAttempt = rawSandboxAttempt === undefined
    ? undefined
    : parseCommandExecutionSandboxAttemptTruth(rawSandboxAttempt)
  const finalStateKnown = row.final_state_known === 1
  const lifecycleTruthValid = hasRuntimeCommandLifecycleTruthSemantics(
    row.state,
    row.target_process_spawn_state,
    finalStateKnown,
  )
  const sandboxLifecycleTruthValid = !sandboxAttempt
    || (row.state !== 'prepared' && hasRuntimeCommandSandboxAttemptLifecycleConsistency({
      eventType: row.state,
      targetProcessSpawnState: row.target_process_spawn_state,
      finalStateKnown,
      sandboxAttempt,
      ...(row.state === 'orphaned_unconfirmed'
        ? { reasonCode: RUNTIME_COMMAND_ORPHANED_UNCONFIRMED_REASON_CODE }
        : row.terminal_reason_code ? { reasonCode: row.terminal_reason_code } : {}),
      ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    }))
  if (
    !lifecycleTruthValid
    || !sandboxLifecycleTruthValid
    || (rawSandboxAttempt !== undefined
      && (
      !sandboxAttempt
      || sandboxAttempt.capabilityName !== row.capability_name
      || sandboxAttempt.runnerKind !== row.runner_kind
      || (sandboxAttempt.attemptKind === 'default_host_shell'
        || sandboxAttempt.attemptKind === 'host_full_access_execution'
        ? safeExecutionProfile.sandboxMode !== 'none_unsandboxed_host'
        : safeExecutionProfile.sandboxMode !== 'windows_os_sandbox')
      || ('targetProcessSpawnState' in sandboxAttempt
        && sandboxAttempt.targetProcessSpawnState !== row.target_process_spawn_state)
      ))
  ) {
    throw new RuntimeCommandFactError('runtime_command_fact_persistence_failed')
  }
  return {
    commandId: row.command_id,
    schemaVersion: RUNTIME_COMMAND_FACT_SCHEMA_VERSION,
    version: row.version,
    state: row.state,
    capabilityId: row.capability_id,
    capabilityName: row.capability_name,
    runnerKind: row.runner_kind,
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    workspaceHash: row.workspace_hash,
    intentHash: row.intent_hash,
    executionProfileHash: row.execution_profile_hash,
    safeExecutionProfile,
    targetProcessSpawnState: row.target_process_spawn_state,
    finalStateKnown,
    ...(row.terminal_reason_code ? { terminalReasonCode: row.terminal_reason_code } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.signal !== null ? { signal: row.signal } : {}),
    ...(sandboxAttempt ? { sandboxAttempt } : {}),
    ...(row.evidence_ref ? { evidenceRef: row.evidence_ref } : {}),
    ...(row.log_ref ? { logRef: row.log_ref } : {}),
    preparedAt: row.prepared_at,
    updatedAt: row.updated_at,
    ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
    lastEventId: row.last_event_id,
  }
}

function mapJournalRow(row: JournalRow): RuntimeCommandJournalEvent {
  return {
    eventId: row.event_id,
    commandId: row.command_id,
    sequence: row.sequence,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    payloadSha256: row.payload_sha256,
    observedAt: row.observed_at,
  }
}

function mapOutboxRow(row: OutboxRow & { missing_prefix?: number }): RuntimeCommandOutboxRow {
  return {
    ...(row.missing_prefix ? { missingPrefix: true } : {}),
    outboxId: row.outbox_id,
    commandId: row.command_id,
    sequence: row.sequence,
    journalEventId: row.journal_event_id,
    ledgerDraftId: row.ledger_draft_id,
    ledgerDedupeKey: row.ledger_dedupe_key,
    draftRecordJson: row.draft_record_json,
    draftRecordSha256: row.draft_record_sha256,
    state: row.state,
    attemptCount: row.attempt_count,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_attempt_at ? { lastAttemptAt: row.last_attempt_at } : {}),
    ...(row.projected_at ? { projectedAt: row.projected_at } : {}),
    createdAt: row.created_at,
  }
}
