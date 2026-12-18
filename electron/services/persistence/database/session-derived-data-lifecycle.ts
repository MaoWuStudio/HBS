// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { consumePendingUsageBeforePrune } from './session-history-usage-import'

const DELETE_BIND_CHUNK_SIZE = 400

const RUNTIME_COMMAND_DELETE_TRIGGER_NAMES = [
  'runtime_command_execution_control_journal_no_delete',
  'runtime_command_journal_no_delete',
] as const

const SESSION_ID_OWNED_TABLES = [
  'scheduled_tasks',
  'openai_compatible_provider_transcripts',
  'anthropic_messages_provider_transcripts',
  'openai_responses_provider_transcripts',
  'openai_compatible_completed_host_actions',
  'openai_compatible_host_action_reservations_v1',
  'approval_decision_log',
  'codex_guardian_v2_risk_scores',
  'runtime_event_write_denials',
  'runtime_context_audit_execution_history',
  'runtime_todo_ledgers',
  'runtime_trace_snapshot_readbacks',
  'runtime_verification_policies',
  'runtime_workflow_run_ledgers',
  'source_patch_observation_bridge_records',
  'file_lock_waiters',
  'file_locks',
  'agent_communications',
  'agent_file_lock_waiters',
  'agent_file_locks',
  'agent_scratch_notes',
] as const

type DeletedRowsByTable = Readonly<Record<string, number>>

export interface SessionDerivedDataDeletePreparation {
  readonly sessionIds: readonly string[]
  readonly candidateGroupChatIds: readonly string[]
  readonly deletedRowsByTable: DeletedRowsByTable
}

export interface SessionGroupChatDeleteCleanupResult {
  readonly deletedGroupChatCount: number
  readonly clearedCreatorReferenceCount: number
}

type TriggerDefinition = Readonly<{
  name: string
  sql: string
}>

function assertDeleteTransaction(database: Database.Database): void {
  if (!database.inTransaction) {
    throw new Error('Session-derived data cleanup must run inside the session delete transaction.')
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function chunks<T>(values: readonly T[]): T[][] {
  const result: T[][] = []
  for (let index = 0; index < values.length; index += DELETE_BIND_CHUNK_SIZE) {
    result.push(values.slice(index, index + DELETE_BIND_CHUNK_SIZE))
  }
  return result
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function tableColumns(database: Database.Database, tableName: string): Set<string> | null {
  const row = database.prepare(`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName)
  if (!row) return null

  return new Set(
    (database.pragma(`table_info(${quoteIdentifier(tableName)})`) as Array<{ name: string }>)
      .map((column) => column.name),
  )
}

function requireColumns(
  database: Database.Database,
  tableName: string,
  requiredColumns: readonly string[],
): boolean {
  const columns = tableColumns(database, tableName)
  if (!columns) return false
  for (const column of requiredColumns) {
    if (!columns.has(column)) {
      throw new Error(`Session-derived table ${tableName} is missing required column ${column}.`)
    }
  }
  return true
}

function recordDeletedRows(
  deletedRowsByTable: Record<string, number>,
  tableName: string,
  changes: number,
): void {
  deletedRowsByTable[tableName] = (deletedRowsByTable[tableName] ?? 0) + changes
}

function deleteWhereIfColumnsPresent(
  database: Database.Database,
  tableName: string,
  requiredColumns: readonly string[],
  whereClause: string,
  deletedRowsByTable: Record<string, number>,
): void {
  const columns = tableColumns(database, tableName)
  if (!columns) return
  for (const column of requiredColumns) {
    if (!columns.has(column)) {
      throw new Error(`Session-derived table ${tableName} is missing required column ${column}.`)
    }
  }
  const result = database.prepare(`
    DELETE FROM ${quoteIdentifier(tableName)}
    WHERE ${whereClause}
  `).run()
  recordDeletedRows(deletedRowsByTable, tableName, result.changes)
}

function deleteAllRowsIfPresent(
  database: Database.Database,
  tableName: string,
  deletedRowsByTable: Record<string, number>,
): void {
  if (!tableColumns(database, tableName)) return
  const result = database.prepare(`DELETE FROM ${quoteIdentifier(tableName)}`).run()
  recordDeletedRows(deletedRowsByTable, tableName, result.changes)
}

function deleteWhereColumnIn(
  database: Database.Database,
  tableName: string,
  columnName: string,
  values: readonly string[],
  deletedRowsByTable: Record<string, number>,
  fixedWhereClause?: string,
): void {
  if (values.length === 0 || !requireColumns(database, tableName, [columnName])) return

  for (const valueChunk of chunks(values)) {
    const whereClause = fixedWhereClause ? `${fixedWhereClause} AND ` : ''
    const result = database.prepare(`
      DELETE FROM ${quoteIdentifier(tableName)}
      WHERE ${whereClause}${quoteIdentifier(columnName)} IN (${placeholders(valueChunk.length)})
    `).run(...valueChunk)
    recordDeletedRows(deletedRowsByTable, tableName, result.changes)
  }
}

function selectColumnWhereColumnIn(
  database: Database.Database,
  tableName: string,
  selectedColumn: string,
  ownerColumn: string,
  ownerIds: readonly string[],
): string[] {
  if (
    ownerIds.length === 0
    || !requireColumns(database, tableName, [selectedColumn, ownerColumn])
  ) {
    return []
  }

  const values: string[] = []
  for (const ownerIdChunk of chunks(ownerIds)) {
    const rows = database.prepare(`
      SELECT ${quoteIdentifier(selectedColumn)} AS value
      FROM ${quoteIdentifier(tableName)}
      WHERE ${quoteIdentifier(ownerColumn)} IN (${placeholders(ownerIdChunk.length)})
    `).all(...ownerIdChunk) as Array<{ value: string }>
    for (const row of rows) values.push(row.value)
  }
  return values
}

function loadDeleteTriggerDefinitions(database: Database.Database): TriggerDefinition[] {
  const rows = database.prepare(`
    SELECT name, sql
    FROM sqlite_master
    WHERE type = 'trigger'
      AND name IN (${placeholders(RUNTIME_COMMAND_DELETE_TRIGGER_NAMES.length)})
    ORDER BY name
  `).all(...RUNTIME_COMMAND_DELETE_TRIGGER_NAMES) as Array<{
    name: string
    sql: string | null
  }>

  return rows.map((row) => {
    if (!row.sql) {
      throw new Error(`Runtime command delete trigger ${row.name} has no restorable SQL.`)
    }
    return { name: row.name, sql: row.sql }
  })
}

function withRuntimeCommandJournalDeleteAccess(
  database: Database.Database,
  callback: () => void,
): void {
  const triggerDefinitions = loadDeleteTriggerDefinitions(database)
  const droppedTriggers: TriggerDefinition[] = []
  let callbackError: unknown
  try {
    for (const trigger of triggerDefinitions) {
      database.exec(`DROP TRIGGER ${quoteIdentifier(trigger.name)}`)
      droppedTriggers.push(trigger)
    }
    callback()
  } catch (error) {
    callbackError = error
  }

  let restoreError: unknown
  for (const trigger of droppedTriggers) {
    try {
      database.exec(trigger.sql)
    } catch (error) {
      restoreError ??= error
    }
  }

  if (restoreError) {
    throw new Error('Runtime command delete triggers could not be restored.', {
      cause: restoreError,
    })
  }
  if (callbackError) throw callbackError
}

function clearRuntimeCommands(
  database: Database.Database,
  sessionIds: readonly string[],
  deletedRowsByTable: Record<string, number>,
): void {
  const commandIds = unique(selectColumnWhereColumnIn(
    database,
    'runtime_command_aggregates',
    'command_id',
    'session_id',
    sessionIds,
  ))
  if (commandIds.length === 0) return

  withRuntimeCommandJournalDeleteAccess(database, () => {
    for (const tableName of [
      'runtime_command_outbox',
      'runtime_command_execution_control_journal',
      'runtime_command_execution_control',
      'runtime_command_journal',
    ]) {
      deleteWhereColumnIn(
        database,
        tableName,
        'command_id',
        commandIds,
        deletedRowsByTable,
      )
    }
    deleteWhereColumnIn(
      database,
      'runtime_command_aggregates',
      'command_id',
      commandIds,
      deletedRowsByTable,
    )
  })
}

function clearAllSessionRuntimeCommands(
  database: Database.Database,
  deletedRowsByTable: Record<string, number>,
): void {
  const aggregatesPresent = requireColumns(
    database,
    'runtime_command_aggregates',
    ['command_id', 'session_id'],
  )
  // Preserve the explicitly non-session aggregate set. Every child row that
  // is not owned by one of those aggregates is either session-owned or orphaned
  // old runtime state and is safe to remove during the session-history reset.
  withRuntimeCommandJournalDeleteAccess(database, () => {
    for (const tableName of [
      'runtime_command_outbox',
      'runtime_command_execution_control_journal',
      'runtime_command_execution_control',
      'runtime_command_journal',
    ]) {
      if (!requireColumns(database, tableName, ['command_id'])) continue
      if (!aggregatesPresent) {
        deleteAllRowsIfPresent(database, tableName, deletedRowsByTable)
        continue
      }
      const result = database.prepare(`
        DELETE FROM ${quoteIdentifier(tableName)}
        WHERE NOT EXISTS (
          SELECT 1
          FROM runtime_command_aggregates AS aggregate
          WHERE aggregate.command_id = ${quoteIdentifier(tableName)}.command_id
            AND aggregate.session_id IS NULL
        )
      `).run()
      recordDeletedRows(deletedRowsByTable, tableName, result.changes)
    }
    if (aggregatesPresent) {
      const aggregateResult = database.prepare(`
        DELETE FROM runtime_command_aggregates
        WHERE session_id IS NOT NULL
      `).run()
      recordDeletedRows(
        deletedRowsByTable,
        'runtime_command_aggregates',
        aggregateResult.changes,
      )
    }
  })
}

function clearRuntimeEvents(
  database: Database.Database,
  sessionIds: readonly string[],
  deletedRowsByTable: Record<string, number>,
): void {
  const eventIds = unique(selectColumnWhereColumnIn(
    database,
    'runtime_events',
    'id',
    'session_id',
    sessionIds,
  ))
  deleteWhereColumnIn(
    database,
    'runtime_event_refs',
    'event_id',
    eventIds,
    deletedRowsByTable,
  )
  deleteWhereColumnIn(
    database,
    'runtime_events',
    'id',
    eventIds,
    deletedRowsByTable,
  )
}

function clearRuntimeDurableExecutions(
  database: Database.Database,
  sessionIds: readonly string[],
  deletedRowsByTable: Record<string, number>,
): void {
  const invocationIds = unique(selectColumnWhereColumnIn(
    database,
    'runtime_durable_executions',
    'invocation_id',
    'session_id',
    sessionIds,
  ))
  if (invocationIds.length === 0) return

  deleteWhereColumnIn(
    database,
    'runtime_durable_execution_observer_outbox',
    'invocation_id',
    invocationIds,
    deletedRowsByTable,
  )
  deleteWhereColumnIn(
    database,
    'runtime_durable_executions',
    'invocation_id',
    invocationIds,
    deletedRowsByTable,
  )
}

function clearAllSessionRuntimeDurableExecutions(
  database: Database.Database,
  deletedRowsByTable: Record<string, number>,
): void {
  const executionsPresent = requireColumns(
    database,
    'runtime_durable_executions',
    ['invocation_id', 'session_id'],
  )
  if (!executionsPresent) {
    deleteAllRowsIfPresent(
      database,
      'runtime_durable_execution_observer_outbox',
      deletedRowsByTable,
    )
    return
  }

  if (requireColumns(
    database,
    'runtime_durable_execution_observer_outbox',
    ['invocation_id'],
  )) {
    const outboxResult = database.prepare(`
      DELETE FROM runtime_durable_execution_observer_outbox
      WHERE NOT EXISTS (
        SELECT 1
        FROM runtime_durable_executions AS execution
        WHERE execution.invocation_id =
          runtime_durable_execution_observer_outbox.invocation_id
          AND execution.session_id IS NULL
      )
    `).run()
    recordDeletedRows(
      deletedRowsByTable,
      'runtime_durable_execution_observer_outbox',
      outboxResult.changes,
    )
  }

  const executionResult = database.prepare(`
    DELETE FROM runtime_durable_executions
    WHERE session_id IS NOT NULL
  `).run()
  recordDeletedRows(
    deletedRowsByTable,
    'runtime_durable_executions',
    executionResult.changes,
  )
}

function collectGroupChatCandidates(
  database: Database.Database,
  sessionIds: readonly string[],
): string[] {
  return unique([
    ...selectColumnWhereColumnIn(
      database,
      'agent_group_chats',
      'id',
      'created_by_session_id',
      sessionIds,
    ),
    ...selectColumnWhereColumnIn(
      database,
      'agent_group_chat_participants',
      'chat_id',
      'session_id',
      sessionIds,
    ),
    ...selectColumnWhereColumnIn(
      database,
      'agent_group_chat_messages',
      'chat_id',
      'session_id',
      sessionIds,
    ),
  ])
}

/**
 * Clears non-cascading rows owned by the sessions that are about to be deleted.
 * The caller must invoke this inside the same transaction as DELETE FROM sessions.
 */
export function clearSessionDerivedDataBeforeDelete(
  database: Database.Database,
  inputSessionIds: readonly string[],
): SessionDerivedDataDeletePreparation {
  assertDeleteTransaction(database)
  const sessionIds = unique(inputSessionIds)
  const deletedRowsByTable: Record<string, number> = {}
  if (sessionIds.length === 0) {
    return { sessionIds, candidateGroupChatIds: [], deletedRowsByTable }
  }
  for (const id of sessionIds) consumePendingUsageBeforePrune(database, id)

  const candidateGroupChatIds = collectGroupChatCandidates(database, sessionIds)

  clearRuntimeCommands(database, sessionIds, deletedRowsByTable)
  clearRuntimeDurableExecutions(database, sessionIds, deletedRowsByTable)
  clearRuntimeEvents(database, sessionIds, deletedRowsByTable)

  for (const tableName of SESSION_ID_OWNED_TABLES) {
    deleteWhereColumnIn(
      database,
      tableName,
      'session_id',
      sessionIds,
      deletedRowsByTable,
    )
  }

  deleteWhereColumnIn(
    database,
    'approval_policy_rules',
    'scope_ref',
    sessionIds,
    deletedRowsByTable,
    "scope_type = 'session'",
  )
  deleteWhereColumnIn(
    database,
    'resource_usages',
    'owner_id',
    sessionIds,
    deletedRowsByTable,
    "owner_type = 'session'",
  )
  // These rows normally cascade from sessions, but clearing them here also
  // makes the ownership boundary explicit for databases created before those FKs.
  for (const tableName of [
    'agent_group_chat_messages',
    'agent_group_chat_participants',
  ]) {
    deleteWhereColumnIn(
      database,
      tableName,
      'session_id',
      sessionIds,
      deletedRowsByTable,
    )
  }

  return {
    sessionIds,
    candidateGroupChatIds,
    deletedRowsByTable,
  }
}

/**
 * Removes only group chats touched by the deleted sessions and left with no
 * messages or participants. Unrelated empty/global chats are preserved.
 */
export function clearOrphanedSessionGroupChatsAfterDelete(
  database: Database.Database,
  preparation: Pick<
    SessionDerivedDataDeletePreparation,
    'sessionIds' | 'candidateGroupChatIds'
  >,
): SessionGroupChatDeleteCleanupResult {
  assertDeleteTransaction(database)
  const sessionIds = unique(preparation.sessionIds)
  const candidateGroupChatIds = unique(preparation.candidateGroupChatIds)
  if (
    sessionIds.length === 0
    || candidateGroupChatIds.length === 0
    || !requireColumns(database, 'agent_group_chats', ['id', 'created_by_session_id'])
  ) {
    return { deletedGroupChatCount: 0, clearedCreatorReferenceCount: 0 }
  }

  const orphanConditions: string[] = []
  if (requireColumns(database, 'agent_group_chat_participants', ['chat_id'])) {
    orphanConditions.push(`NOT EXISTS (
      SELECT 1 FROM agent_group_chat_participants AS participant
      WHERE participant.chat_id = agent_group_chats.id
    )`)
  }
  if (requireColumns(database, 'agent_group_chat_messages', ['chat_id'])) {
    orphanConditions.push(`NOT EXISTS (
      SELECT 1 FROM agent_group_chat_messages AS message
      WHERE message.chat_id = agent_group_chats.id
    )`)
  }

  let deletedGroupChatCount = 0
  for (const chatIdChunk of chunks(candidateGroupChatIds)) {
    for (const sessionIdChunk of chunks(sessionIds)) {
      const result = database.prepare(`
        DELETE FROM agent_group_chats
        WHERE id IN (${placeholders(chatIdChunk.length)})
          AND (
            created_by_session_id IS NULL
            OR created_by_session_id IN (${placeholders(sessionIdChunk.length)})
          )
          ${orphanConditions.length > 0 ? `AND ${orphanConditions.join(' AND ')}` : ''}
      `).run(...chatIdChunk, ...sessionIdChunk)
      deletedGroupChatCount += result.changes
    }
  }

  let clearedCreatorReferenceCount = 0
  for (const chatIdChunk of chunks(candidateGroupChatIds)) {
    for (const sessionIdChunk of chunks(sessionIds)) {
      const result = database.prepare(`
        UPDATE agent_group_chats
        SET created_by_session_id = NULL
        WHERE id IN (${placeholders(chatIdChunk.length)})
          AND created_by_session_id IN (${placeholders(sessionIdChunk.length)})
      `).run(...chatIdChunk, ...sessionIdChunk)
      clearedCreatorReferenceCount += result.changes
    }
  }

  return { deletedGroupChatCount, clearedCreatorReferenceCount }
}

/**
 * One-shot development reset for a superseded session-history generation.
 * It deliberately removes every session-owned row, including orphaned rows
 * whose owning session no longer exists, while preserving global rows and
 * non-session configuration.
 */
export function clearAllSessionDerivedDataForDevReset(
  database: Database.Database,
): DeletedRowsByTable {
  assertDeleteTransaction(database)
  const deletedRowsByTable: Record<string, number> = {}

  clearAllSessionRuntimeCommands(database, deletedRowsByTable)
  clearAllSessionRuntimeDurableExecutions(database, deletedRowsByTable)

  if (requireColumns(database, 'runtime_events', ['id', 'session_id'])) {
    if (requireColumns(database, 'runtime_event_refs', ['event_id'])) {
      const refResult = database.prepare(`
        DELETE FROM runtime_event_refs
        WHERE NOT EXISTS (
          SELECT 1
          FROM runtime_events AS event
          WHERE event.id = runtime_event_refs.event_id
            AND event.session_id IS NULL
        )
      `).run()
      recordDeletedRows(deletedRowsByTable, 'runtime_event_refs', refResult.changes)
    }
    const eventResult = database.prepare(`
      DELETE FROM runtime_events
      WHERE session_id IS NOT NULL
    `).run()
    recordDeletedRows(deletedRowsByTable, 'runtime_events', eventResult.changes)
  } else {
    deleteAllRowsIfPresent(database, 'runtime_event_refs', deletedRowsByTable)
  }

  for (const tableName of [
    'runtime_event_write_denials',
    'runtime_context_audit_execution_history',
    'source_patch_observation_bridge_records',
    'agent_scratch_notes',
  ]) {
    deleteWhereIfColumnsPresent(
      database,
      tableName,
      ['session_id'],
      'session_id IS NOT NULL',
      deletedRowsByTable,
    )
  }
  deleteWhereIfColumnsPresent(
    database,
    'tool_execution_governance_audits',
    ['session_id_hash'],
    'session_id_hash IS NOT NULL',
    deletedRowsByTable,
  )
  deleteWhereIfColumnsPresent(
    database,
    'approval_policy_rules',
    ['scope_type'],
    "scope_type = 'session'",
    deletedRowsByTable,
  )
  deleteWhereIfColumnsPresent(
    database,
    'resource_usages',
    ['owner_type'],
    "owner_type IN ('chat-message', 'session', 'agent-run')",
    deletedRowsByTable,
  )

  for (const tableName of [
    'openai_compatible_provider_transcripts',
    'anthropic_messages_provider_transcripts',
    'openai_responses_provider_transcripts',
    'openai_compatible_completed_host_actions',
    'openai_compatible_host_action_reservations_v1',
    'approval_decision_log',
    'codex_guardian_v2_risk_scores',
    'file_lock_waiters',
    'file_locks',
    'agent_group_chat_messages',
    'agent_group_chat_participants',
    'agent_group_chats',
    'agent_communications',
    'agent_file_lock_waiters',
    'agent_file_locks',
    'runtime_todo_ledgers',
    'runtime_trace_snapshot_readbacks',
    'runtime_verification_policies',
    'runtime_workflow_run_ledger_authority',
    'runtime_workflow_run_legacy_imports',
    'runtime_workflow_run_ledgers',
  ]) {
    deleteAllRowsIfPresent(database, tableName, deletedRowsByTable)
  }

  return deletedRowsByTable
}
