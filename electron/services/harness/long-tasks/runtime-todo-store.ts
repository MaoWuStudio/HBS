// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { getDb, getSessionMetadata } from '../../persistence/database/app-database'
import { broadcastRendererSessionIndexUpdate } from '../../persistence/session-index-broadcast'
import {
  applyRuntimeTodoUpdate,
  normalizeRuntimeTodoList,
  RUNTIME_TODO_METADATA_KEY,
  RUNTIME_TODO_SCHEMA_VERSION,
  summarizeRuntimeTodoList,
  type RuntimeTodoList,
  type RuntimeTodoUpdateInput,
} from '@shared/runtime/runtimeTodos'
import { promoteRuntimeTodoEvidence } from './runtime-evidence-promotion'

type RuntimeTodoLedgerRow = {
  session_id: string
  updated_at: number
  todo_json: string
}

function readSessionId(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function timestampMsFromTodoList(todoList: RuntimeTodoList) {
  const timestamp = Date.parse(todoList.updatedAt)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}

class RuntimeTodoStorageError extends Error {
  constructor(readonly code: 'runtime_todo_storage_invalid' | 'runtime_todo_storage_unsupported') {
    super(`Stored todo data is ${code === 'runtime_todo_storage_invalid' ? 'invalid' : 'unsupported'}. The original data was retained.`)
  }
}

const listFields = new Set(['schemaVersion', 'listId', 'sessionId', 'title', 'source', 'createdAt', 'updatedAt', 'activeItemId', 'items', 'todos'])
const itemFields = new Set(['id', 'title', 'content', 'todo', 'step', 'activeForm', 'status', 'createdAt', 'updatedAt', 'notes', 'source', 'planStepId', 'workflowRunId', 'completedAt', 'evidenceRefs', 'lastToolName', 'lastToolStatus'])
const evidenceFields = new Set(['kind', 'id', 'label', 'path', 'status', 'at'])
const todoStatuses = new Set(['pending', 'in_progress', 'completed', 'failed', 'blocked', 'skipped'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertStoredFields(value: Record<string, unknown>, fields: ReadonlySet<string>, structuredFields: readonly string[] = []): void {
  for (const [key, field] of Object.entries(value)) {
    if (!fields.has(key)) throw new RuntimeTodoStorageError('runtime_todo_storage_unsupported')
    if (field !== undefined && !structuredFields.includes(key) && typeof field !== 'string') {
      throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
    }
  }
}

function parseStoredTodoList(value: unknown, sessionId: string, legacy = false): RuntimeTodoList {
  if (!isRecord(value)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
  if (value.schemaVersion !== RUNTIME_TODO_SCHEMA_VERSION && (!legacy || value.schemaVersion !== undefined)) {
    throw new RuntimeTodoStorageError('runtime_todo_storage_unsupported')
  }
  assertStoredFields(value, listFields, ['schemaVersion', 'items', 'todos'])
  if (value.todos !== undefined && !Array.isArray(value.todos)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
  const items = value.items ?? (legacy ? value.todos : undefined)
  if (!Array.isArray(items)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
  for (const item of items) {
    if (!isRecord(item)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
    assertStoredFields(item, itemFields, ['evidenceRefs'])
    if (typeof item.status === 'string' && !todoStatuses.has(item.status)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
    if (item.evidenceRefs !== undefined) {
      if (!Array.isArray(item.evidenceRefs)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
      for (const ref of item.evidenceRefs) {
        if (!isRecord(ref)) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
        assertStoredFields(ref, evidenceFields)
      }
    }
  }
  const normalized = normalizeRuntimeTodoList(value, { sessionId })
  if (!normalized || normalized.items.length !== items.length) throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
  return normalized
}

function parseTodoJson(value: string, sessionId: string): RuntimeTodoList {
  let parsed: unknown
  try {
    parsed = JSON.parse(value) as unknown
  } catch {
    throw new RuntimeTodoStorageError('runtime_todo_storage_invalid')
  }
  return parseStoredTodoList(parsed, sessionId)
}

function readLegacyMetadataTodoList(sessionId: string): RuntimeTodoList | null {
  const metadata = getSessionMetadata(sessionId)
  const value = isRecord(metadata) ? metadata[RUNTIME_TODO_METADATA_KEY] : undefined
  return value === undefined || value === null ? null : parseStoredTodoList(value, sessionId, true)
}

function writeTodoRow(database: Database.Database, sessionId: string, todoList: RuntimeTodoList, updatedAt?: number) {
  const existing = database.prepare('SELECT todo_json FROM runtime_todo_ledgers WHERE session_id = ?').get(sessionId) as { todo_json: string } | undefined
  if (existing) parseTodoJson(existing.todo_json, sessionId)
  const normalized = parseStoredTodoList(todoList, sessionId)
  database
    .prepare(`
      INSERT INTO runtime_todo_ledgers
        (session_id, updated_at, todo_json)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        todo_json = excluded.todo_json
    `)
    .run(sessionId, updatedAt ?? timestampMsFromTodoList(normalized), JSON.stringify(normalized))
  return true
}

export function ensureRuntimeTodoLedgerSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_todo_ledgers (
      session_id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      todo_json TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_todo_ledgers_updated
      ON runtime_todo_ledgers(updated_at DESC);
  `)
}

export function createRuntimeTodoLedgerStore(database: Database.Database) {
  ensureRuntimeTodoLedgerSchema(database)

  function read(sessionId: string | null | undefined): RuntimeTodoList | null {
    const normalizedSessionId = readSessionId(sessionId)
    if (!normalizedSessionId) {
      return null
    }
    const row = database
      .prepare(`
        SELECT session_id, updated_at, todo_json
        FROM runtime_todo_ledgers
        WHERE session_id = ?
        LIMIT 1
      `)
      .get(normalizedSessionId) as RuntimeTodoLedgerRow | undefined
    if (row) return parseTodoJson(row.todo_json, normalizedSessionId)

    const legacy = readLegacyMetadataTodoList(normalizedSessionId)
    if (!legacy) {
      return null
    }
    writeTodoRow(database, normalizedSessionId, legacy, timestampMsFromTodoList(legacy))
    return legacy
  }

  function persist(input: {
    sessionId: string | null | undefined
    todoList: RuntimeTodoList | null | undefined
    updatedAt?: number
  }) {
    const normalizedSessionId = readSessionId(input.sessionId)
    if (!normalizedSessionId || !input.todoList) {
      return false
    }
    return writeTodoRow(database, normalizedSessionId, input.todoList, input.updatedAt)
  }

  return {
    read,
    persist,
  }
}

let singleton: ReturnType<typeof createRuntimeTodoLedgerStore> | null = null

function getRuntimeTodoLedgerStore() {
  if (!singleton) {
    singleton = createRuntimeTodoLedgerStore(getDb())
  }
  return singleton
}

function persistRuntimeTodoList(sessionId: string, todoList: RuntimeTodoList, reason: string) {
  getRuntimeTodoLedgerStore().persist({
    sessionId,
    todoList,
    updatedAt: Date.now(),
  })
  broadcastRendererSessionIndexUpdate({
    source: 'RuntimeTodo',
    reason,
    changedSessionIds: [sessionId],
  })
}

export function readRuntimeTodoList(sessionId: string): RuntimeTodoList | null {
  const normalizedSessionId = readSessionId(sessionId)
  if (!normalizedSessionId) {
    return null
  }
  try {
    return getRuntimeTodoLedgerStore().read(normalizedSessionId)
  } catch (error) {
    // Auxiliary projections may omit an unavailable checklist; ordinary chat
    // remains usable. Mutations below always use the strict storage read.
    if (error instanceof RuntimeTodoStorageError) return null
    throw error
  }
}

export function updateRuntimeTodos(input: RuntimeTodoUpdateInput & {
  sessionId?: unknown
}) {
  const sessionId = readSessionId(input.sessionId)
  if (!sessionId) {
    return { ok: false, error: 'sessionId_required' }
  }
  let current: RuntimeTodoList | null
  try {
    current = getRuntimeTodoLedgerStore().read(sessionId)
  } catch (error) {
    if (error instanceof RuntimeTodoStorageError) return { ok: false, error: error.code, message: error.message }
    throw error
  }
  let todoList: RuntimeTodoList
  try {
    todoList = applyRuntimeTodoUpdate(current, input, { sessionId })
  } catch (error) {
    return { ok: false, error: 'runtime_todo_update_invalid', message: error instanceof Error ? error.message : String(error) }
  }
  try {
    persistRuntimeTodoList(sessionId, todoList, 'runtime_todo_update')
  } catch (error) {
    if (error instanceof RuntimeTodoStorageError) return { ok: false, error: error.code, message: error.message }
    throw error
  }
  promoteRuntimeTodoEvidence({ sessionId, todoList })
  return {
    ok: true,
    todoList,
    summary: summarizeRuntimeTodoList(todoList),
  }
}
