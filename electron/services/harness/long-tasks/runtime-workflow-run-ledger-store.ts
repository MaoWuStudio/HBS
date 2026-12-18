// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'

import type Database from 'better-sqlite3'
import { getDb, getSessionMetadata } from '../../persistence/database/app-database'
import {
  WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
  WORKFLOW_RUN_LEDGER_METADATA_KEY,
  normalizeWorkflowRunLedgerSnapshot,
  updateWorkflowRunLedger,
  upsertWorkflowRunLedgerRecord,
  type WorkflowRunLedger,
  type WorkflowRunLedgerMutation,
  type WorkflowRunLedgerRecord,
} from '@shared/workflows/workflowRunLedger'
import { taintLegacyWorkflowRunLedger } from './runtime-workflow-run-authority'

type RuntimeWorkflowRunLedgerRow = {
  session_id: string
  updated_at: number
  ledger_json: string
  authority_version: number | null
  ledger_sha256: string | null
}

const RUNTIME_WORKFLOW_RUN_LEDGER_AUTHORITY_VERSION = 1

export type RuntimeWorkflowRunLedgerCommitReason =
  | 'legacy_migration'
  | 'legacy_renderer_import'
  | 'legacy_renderer_ledger_migration'
  | 'session_normalization'
  | 'upsert_record'
  | 'mutation'

export interface RuntimeWorkflowRunLedgerCommittedUpdate {
  readonly sessionId: string
  readonly ledger: Readonly<WorkflowRunLedger>
  readonly reason: RuntimeWorkflowRunLedgerCommitReason
  readonly updatedAt: number
}

export type RuntimeWorkflowRunLedgerCommitListener = (
  update: Readonly<RuntimeWorkflowRunLedgerCommittedUpdate>,
) => void

export interface RuntimeWorkflowRunLedgerMutationResult {
  readonly changed: boolean
  readonly ledger: WorkflowRunLedger
}

export interface RuntimeWorkflowRunLegacyImportResult {
  readonly alreadyImported: boolean
  readonly importedRunCount: number
  readonly skippedRunCount: number
  readonly ledger: WorkflowRunLedger
}

export type RuntimeWorkflowRunLedgerMutationFactory = (
  ledger: WorkflowRunLedger,
) => WorkflowRunLedgerMutation | null | undefined

interface LoadedRuntimeWorkflowRunLedger {
  readonly ledger: WorkflowRunLedger | null
  readonly updatedAt: number
  readonly pendingCommitReason?: Extract<
    RuntimeWorkflowRunLedgerCommitReason,
    'legacy_migration' | 'legacy_renderer_ledger_migration' | 'session_normalization'
  >
}

interface RuntimeWorkflowRunLedgerTransactionResult<T> {
  readonly value: T
  readonly committedUpdate?: RuntimeWorkflowRunLedgerCommittedUpdate
}

function normalizeSessionId(value: string | null | undefined) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeUpdatedAt(value: number | undefined, fallback = Date.now()) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : fallback
}

function parseLedgerJson(
  value: string | null | undefined,
  nowMs = Date.now(),
): WorkflowRunLedger | null {
  if (!value) {
    return null
  }
  try {
    const parsed = JSON.parse(value) as unknown
    if (!isRecord(parsed) || parsed.schemaVersion !== WORKFLOW_RUN_LEDGER_SCHEMA_VERSION) {
      return null
    }
    return normalizeWorkflowRunLedgerSnapshot(parsed, nowMs)
  } catch {
    return null
  }
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function sameLedgerState(left: WorkflowRunLedger, right: WorkflowRunLedger) {
  return left.schemaVersion === right.schemaVersion
    && sameJson(left.runs, right.runs)
    && sameJson(left.stepsByRunId, right.stepsByRunId)
}

function normalizeLedgerForSession(
  value: unknown,
  sessionId: string,
  nowMs = Date.now(),
): WorkflowRunLedger {
  const ledger = normalizeWorkflowRunLedgerSnapshot(value, nowMs)
  const runs = ledger.runs.filter((run) => run.sessionId === sessionId)
  const runIds = new Set(runs.map((run) => run.runId))
  const stepsByRunId: WorkflowRunLedger['stepsByRunId'] = {}
  for (const runId of runIds) {
    const steps = ledger.stepsByRunId[runId]
    if (steps?.length) stepsByRunId[runId] = steps
  }
  return normalizeWorkflowRunLedgerSnapshot({
    schemaVersion: WORKFLOW_RUN_LEDGER_SCHEMA_VERSION,
    updatedAtMs: ledger.updatedAtMs,
    runs,
    stepsByRunId,
  }, nowMs)
}

function readLegacyMetadataLedger(sessionId: string): unknown | null {
  return getSessionMetadata(sessionId)?.[WORKFLOW_RUN_LEDGER_METADATA_KEY] ?? null
}

function writeLedgerRow(database: Database.Database, sessionId: string, ledger: WorkflowRunLedger, updatedAt: number) {
  const ledgerJson = JSON.stringify(ledger)
  database
    .prepare(`
      INSERT INTO runtime_workflow_run_ledgers
        (session_id, updated_at, ledger_json)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        ledger_json = excluded.ledger_json
    `)
    .run(sessionId, updatedAt, ledgerJson)
  database
    .prepare(`
      INSERT INTO runtime_workflow_run_ledger_authority
        (session_id, authority_version, ledger_sha256, committed_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        authority_version = excluded.authority_version,
        ledger_sha256 = excluded.ledger_sha256,
        committed_at = excluded.committed_at
    `)
    .run(
      sessionId,
      RUNTIME_WORKFLOW_RUN_LEDGER_AUTHORITY_VERSION,
      createHash('sha256').update(ledgerJson).digest('hex'),
      updatedAt,
    )
}

function hasTrustedLedgerAuthority(row: RuntimeWorkflowRunLedgerRow | undefined): boolean {
  return Boolean(
    row
    && row.authority_version === RUNTIME_WORKFLOW_RUN_LEDGER_AUTHORITY_VERSION
    && typeof row.ledger_sha256 === 'string'
    && /^[0-9a-f]{64}$/u.test(row.ledger_sha256)
    && createHash('sha256').update(row.ledger_json).digest('hex') === row.ledger_sha256,
  )
}

export function ensureRuntimeWorkflowRunLedgerSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_workflow_run_ledgers (
      session_id TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      ledger_json TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_workflow_run_ledgers_updated
      ON runtime_workflow_run_ledgers(updated_at DESC);

    CREATE TABLE IF NOT EXISTS runtime_workflow_run_ledger_authority (
      session_id TEXT PRIMARY KEY,
      authority_version INTEGER NOT NULL,
      ledger_sha256 TEXT NOT NULL,
      committed_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS runtime_workflow_run_legacy_imports (
      session_id TEXT PRIMARY KEY,
      imported_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
  `)
}

export function createRuntimeWorkflowRunLedgerStore(database: Database.Database) {
  ensureRuntimeWorkflowRunLedgerSchema(database)
  const listeners = new Set<RuntimeWorkflowRunLedgerCommitListener>()

  function emitCommitted(update: RuntimeWorkflowRunLedgerCommittedUpdate | undefined) {
    if (!update) return
    for (const listener of [...listeners]) {
      try {
        listener(update)
      } catch (error) {
        console.warn('[RuntimeWorkflowRunLedger] Commit listener failed:', error)
      }
    }
  }

  function finishTransaction<T>(result: RuntimeWorkflowRunLedgerTransactionResult<T>): T {
    emitCommitted(result.committedUpdate)
    return result.value
  }

  function onCommitted(listener: RuntimeWorkflowRunLedgerCommitListener) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function loadCurrent(
    sessionId: string,
    nowMs = Date.now(),
  ): LoadedRuntimeWorkflowRunLedger {
    const row = database
      .prepare(`
        SELECT
          ledger.session_id,
          ledger.updated_at,
          ledger.ledger_json,
          authority.authority_version,
          authority.ledger_sha256
        FROM runtime_workflow_run_ledgers AS ledger
        LEFT JOIN runtime_workflow_run_ledger_authority AS authority
          ON authority.session_id = ledger.session_id
        WHERE ledger.session_id = ?
        LIMIT 1
      `)
      .get(sessionId) as RuntimeWorkflowRunLedgerRow | undefined
    const persisted = parseLedgerJson(row?.ledger_json, nowMs)
    if (persisted) {
      const sessionLedger = normalizeLedgerForSession(persisted, sessionId, nowMs)
      const trusted = hasTrustedLedgerAuthority(row)
      const normalized = trusted
        ? sessionLedger
        : normalizeLedgerForSession(
            taintLegacyWorkflowRunLedger(
              sessionLedger,
              'renderer_sqlite_ledger',
              nowMs,
            ),
            sessionId,
            nowMs,
          )
      return {
        ledger: normalized,
        updatedAt: normalizeUpdatedAt(row?.updated_at, normalized.updatedAtMs),
        ...(!trusted
          ? { pendingCommitReason: 'legacy_renderer_ledger_migration' as const }
          : sameJson(normalized, persisted)
            ? {}
            : { pendingCommitReason: 'session_normalization' as const }),
      }
    }

    const legacy = readLegacyMetadataLedger(sessionId)
    if (!isRecord(legacy) || legacy.schemaVersion !== WORKFLOW_RUN_LEDGER_SCHEMA_VERSION) {
      return { ledger: null, updatedAt: nowMs }
    }
    const normalizedLegacy = normalizeLedgerForSession(
      taintLegacyWorkflowRunLedger(
        normalizeLedgerForSession(legacy, sessionId, nowMs),
        'session_metadata',
        nowMs,
      ),
      sessionId,
      nowMs,
    )
    return {
      ledger: normalizedLegacy,
      updatedAt: normalizeUpdatedAt(normalizedLegacy.updatedAtMs, nowMs),
      pendingCommitReason: 'legacy_migration',
    }
  }

  function readRaw(sessionId: string | null | undefined): WorkflowRunLedger | null {
    const normalizedSessionId = normalizeSessionId(sessionId)
    if (!normalizedSessionId) {
      return null
    }
    const result = database.transaction((): RuntimeWorkflowRunLedgerTransactionResult<
      WorkflowRunLedger | null
    > => {
      const loaded = loadCurrent(normalizedSessionId)
      if (!loaded.ledger || !loaded.pendingCommitReason) {
        return { value: loaded.ledger }
      }
      writeLedgerRow(database, normalizedSessionId, loaded.ledger, loaded.updatedAt)
      return {
        value: loaded.ledger,
        committedUpdate: {
          sessionId: normalizedSessionId,
          ledger: loaded.ledger,
          reason: loaded.pendingCommitReason,
          updatedAt: loaded.updatedAt,
        },
      }
    })()
    return finishTransaction(result)
  }

  function applyAtomicReducer(input: {
    sessionId: string
    updatedAt: number
    reason: Extract<RuntimeWorkflowRunLedgerCommitReason, 'upsert_record' | 'mutation'>
    reduce: (ledger: WorkflowRunLedger) => WorkflowRunLedger
  }): RuntimeWorkflowRunLedgerMutationResult {
    const result = database.transaction((): RuntimeWorkflowRunLedgerTransactionResult<
      RuntimeWorkflowRunLedgerMutationResult
    > => {
      const loaded = loadCurrent(input.sessionId, input.updatedAt)
      const current = loaded.ledger
        ?? normalizeLedgerForSession({}, input.sessionId, input.updatedAt)
      const candidate = normalizeLedgerForSession(
        input.reduce(current),
        input.sessionId,
        input.updatedAt,
      )
      const changed = !sameLedgerState(current, candidate)
      const ledger = changed ? candidate : current
      if (!changed && !loaded.pendingCommitReason) {
        return { value: { changed: false, ledger } }
      }
      const updatedAt = changed ? input.updatedAt : loaded.updatedAt
      writeLedgerRow(database, input.sessionId, ledger, updatedAt)
      return {
        value: { changed, ledger },
        committedUpdate: {
          sessionId: input.sessionId,
          ledger,
          reason: changed ? input.reason : loaded.pendingCommitReason!,
          updatedAt,
        },
      }
    })()
    return finishTransaction(result)
  }

  function upsertRecord(input: {
    sessionId: string | null | undefined
    record: WorkflowRunLedgerRecord
    updatedAt?: number
  }): RuntimeWorkflowRunLedgerMutationResult | null {
    const normalizedSessionId = normalizeSessionId(input.sessionId)
    if (
      !normalizedSessionId
      || normalizeSessionId(input.record.run.sessionId) !== normalizedSessionId
    ) return null
    const updatedAt = normalizeUpdatedAt(input.updatedAt)
    return applyAtomicReducer({
      sessionId: normalizedSessionId,
      updatedAt,
      reason: 'upsert_record',
      reduce: (ledger) => upsertWorkflowRunLedgerRecord(ledger, input.record, updatedAt),
    })
  }

  function mutate(input: {
    sessionId: string | null | undefined
    mutation: WorkflowRunLedgerMutation | RuntimeWorkflowRunLedgerMutationFactory
    updatedAt?: number
  }): RuntimeWorkflowRunLedgerMutationResult | null {
    const normalizedSessionId = normalizeSessionId(input.sessionId)
    if (!normalizedSessionId) return null
    const updatedAt = normalizeUpdatedAt(input.updatedAt)
    return applyAtomicReducer({
      sessionId: normalizedSessionId,
      updatedAt,
      reason: 'mutation',
      reduce: (ledger) => {
        const mutation = typeof input.mutation === 'function'
          ? input.mutation(ledger)
          : input.mutation
        return mutation ? updateWorkflowRunLedger(ledger, mutation, updatedAt) : ledger
      },
    })
  }

  function importLegacyRecordsOnce(input: {
    sessionId: string | null | undefined
    records: readonly Readonly<WorkflowRunLedgerRecord>[]
    importedAt?: number
  }): RuntimeWorkflowRunLegacyImportResult | null {
    const normalizedSessionId = normalizeSessionId(input.sessionId)
    if (
      !normalizedSessionId
      || input.records.some((record) => (
        normalizeSessionId(record.run.sessionId) !== normalizedSessionId
      ))
    ) return null
    const importedAt = normalizeUpdatedAt(input.importedAt)
    if (input.records.length === 0) {
      return {
        alreadyImported: false,
        importedRunCount: 0,
        skippedRunCount: 0,
        ledger: readRaw(normalizedSessionId)
          ?? normalizeLedgerForSession({}, normalizedSessionId, importedAt),
      }
    }
    const transaction = database.transaction((): RuntimeWorkflowRunLedgerTransactionResult<
      RuntimeWorkflowRunLegacyImportResult
    > => {
      const priorImport = database.prepare(`
        SELECT imported_at
        FROM runtime_workflow_run_legacy_imports
        WHERE session_id = ?
        LIMIT 1
      `).get(normalizedSessionId) as { imported_at: number } | undefined
      const loaded = loadCurrent(normalizedSessionId, importedAt)
      const current = loaded.ledger
        ?? normalizeLedgerForSession({}, normalizedSessionId, importedAt)
      if (priorImport) {
        return {
          value: {
            alreadyImported: true,
            importedRunCount: 0,
            skippedRunCount: input.records.length,
            ledger: current,
          },
        }
      }

      database.prepare(`
        INSERT INTO runtime_workflow_run_legacy_imports (session_id, imported_at)
        VALUES (?, ?)
      `).run(normalizedSessionId, importedAt)

      const currentRunIds = new Set(current.runs.map((run) => run.runId))
      let ledger = current
      let importedRunCount = 0
      let skippedRunCount = 0
      for (const record of input.records) {
        if (currentRunIds.has(record.run.runId)) {
          skippedRunCount += 1
          continue
        }
        ledger = upsertWorkflowRunLedgerRecord(
          ledger,
          record as WorkflowRunLedgerRecord,
          importedAt,
        )
        currentRunIds.add(record.run.runId)
        importedRunCount += 1
      }
      ledger = normalizeLedgerForSession(ledger, normalizedSessionId, importedAt)
      const changed = !sameLedgerState(current, ledger)
      if (changed || loaded.pendingCommitReason) {
        const updatedAt = changed ? importedAt : loaded.updatedAt
        writeLedgerRow(database, normalizedSessionId, ledger, updatedAt)
        return {
          value: {
            alreadyImported: false,
            importedRunCount,
            skippedRunCount,
            ledger,
          },
          committedUpdate: {
            sessionId: normalizedSessionId,
            ledger,
            reason: changed ? 'legacy_renderer_import' : loaded.pendingCommitReason!,
            updatedAt,
          },
        }
      }
      return {
        value: {
          alreadyImported: false,
          importedRunCount,
          skippedRunCount,
          ledger,
        },
      }
    })
    return finishTransaction(transaction.immediate())
  }

  return {
    readRaw,
    upsertRecord,
    mutate,
    importLegacyRecordsOnce,
    onCommitted,
  }
}

let singleton: ReturnType<typeof createRuntimeWorkflowRunLedgerStore> | null = null

function getRuntimeWorkflowRunLedgerStore() {
  if (!singleton) {
    singleton = createRuntimeWorkflowRunLedgerStore(getDb())
  }
  return singleton
}

export function readRuntimeWorkflowRunLedgerRaw(
  sessionId: string | null | undefined,
): WorkflowRunLedger | null {
  return getRuntimeWorkflowRunLedgerStore().readRaw(sessionId)
}

export function readRuntimeWorkflowRunLedger(sessionId: string | null | undefined): WorkflowRunLedger {
  return normalizeWorkflowRunLedgerSnapshot(readRuntimeWorkflowRunLedgerRaw(sessionId))
}

export function upsertRuntimeWorkflowRunLedgerRecord(input: {
  sessionId: string | null | undefined
  record: WorkflowRunLedgerRecord
  updatedAt?: number
}) {
  return getRuntimeWorkflowRunLedgerStore().upsertRecord(input)
}

export function mutateRuntimeWorkflowRunLedger(input: {
  sessionId: string | null | undefined
  mutation: WorkflowRunLedgerMutation | RuntimeWorkflowRunLedgerMutationFactory
  updatedAt?: number
}) {
  return getRuntimeWorkflowRunLedgerStore().mutate(input)
}

export function importLegacyRuntimeWorkflowRunRecordsOnce(input: {
  sessionId: string | null | undefined
  records: readonly Readonly<WorkflowRunLedgerRecord>[]
  importedAt?: number
}) {
  return getRuntimeWorkflowRunLedgerStore().importLegacyRecordsOnce(input)
}

export function onRuntimeWorkflowRunLedgerCommitted(
  listener: RuntimeWorkflowRunLedgerCommitListener,
) {
  return getRuntimeWorkflowRunLedgerStore().onCommitted(listener)
}
