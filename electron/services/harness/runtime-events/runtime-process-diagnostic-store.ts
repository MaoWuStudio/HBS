// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'

import type Database from 'better-sqlite3'

import { getDb } from '../../persistence/database/app-database'

export const RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION = 1 as const
export const RUNTIME_PROCESS_DIAGNOSTIC_RETENTION_LIMIT = 256
export const RUNTIME_PROCESS_DIAGNOSTIC_QUEUE_LIMIT = 64

const EVENT_TYPES = [
  'browser_window_unresponsive',
  'render_process_gone',
  'child_process_gone',
  'uncaught_exception',
  'unhandled_rejection',
] as const

const RENDER_PROCESS_REASONS = [
  'clean-exit',
  'abnormal-exit',
  'killed',
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'memory-eviction',
] as const

const CHILD_PROCESS_TYPES = new Map([
  ['GPU', 'gpu'], ['Utility', 'utility'], ['Zygote', 'zygote'],
  ['Sandbox helper', 'sandbox_helper'], ['Pepper Plugin', 'pepper_plugin'],
  ['Pepper Plugin Broker', 'pepper_plugin_broker'],
])
const EXIT_REASON_SUFFIXES = [...RENDER_PROCESS_REASONS, 'unknown'].map((reason) => reason.replaceAll('-', '_'))
const REASON_CODES = [
  'window_unresponsive',
  ...EXIT_REASON_SUFFIXES.map((reason) => `render_${reason}` as const),
  ...[...CHILD_PROCESS_TYPES.values(), 'unknown'].flatMap((type) =>
    EXIT_REASON_SUFFIXES.map((reason) => `child_${type}_${reason}` as const),
  ),
  'uncaught_exception',
  'unhandled_rejection',
] as const

const ALLOWED_ERROR_NAME_VALUES = [
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'AggregateError',
  'SystemError',
  'UnknownError',
] as const
const ALLOWED_ERROR_NAMES = new Set<string>(ALLOWED_ERROR_NAME_VALUES)

const ALLOWED_SIGNAL_VALUES = [
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGHUP',
  'SIGILL',
  'SIGINT',
  'SIGKILL',
  'SIGPIPE',
  'SIGQUIT',
  'SIGSEGV',
  'SIGTERM',
  'SIGTRAP',
  'SIGUSR1',
  'SIGUSR2',
  'SIGBREAK',
  'SIGWINCH',
] as const
const ALLOWED_SIGNALS = new Set<string>(ALLOWED_SIGNAL_VALUES)

type RuntimeProcessDiagnosticEventType = (typeof EVENT_TYPES)[number]
type RenderProcessReason = (typeof RENDER_PROCESS_REASONS)[number]
type RuntimeProcessDiagnosticReasonCode = (typeof REASON_CODES)[number]
type RuntimeProcessDiagnosticErrorName = (typeof ALLOWED_ERROR_NAME_VALUES)[number]
type RuntimeProcessDiagnosticSignal = (typeof ALLOWED_SIGNAL_VALUES)[number]

export type RuntimeProcessDiagnosticInput =
  | { eventType: 'browser_window_unresponsive' }
  | {
      eventType: 'render_process_gone' | 'child_process_gone'
      processType?: unknown
      reason?: unknown
      exitCode?: unknown
      signal?: unknown
    }
  | {
      eventType: 'uncaught_exception'
      error?: unknown
      origin?: unknown
    }
  | {
      eventType: 'unhandled_rejection'
      error?: unknown
    }

export type RuntimeProcessDiagnosticRecord = {
  id: string
  schemaVersion: typeof RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION
  eventType: RuntimeProcessDiagnosticEventType
  reasonCode: RuntimeProcessDiagnosticReasonCode
  errorName: RuntimeProcessDiagnosticErrorName | null
  errorHash: string | null
  stackHash: string | null
  exitCode: number | null
  signal: RuntimeProcessDiagnosticSignal | null
  occurredAt: string
}

type DiagnosticRow = {
  id: string
  schema_version: number
  event_type: string
  reason_code: string
  error_name: string | null
  error_hash: string | null
  stack_hash: string | null
  exit_code: number | null
  signal: string | null
  occurred_at: string
}

type DiagnosticEmitter = Pick<EventEmitter, 'on' | 'off'>

type RuntimeProcessDiagnosticRecorderOptions = {
  queueLimit?: number
  retentionLimit?: number
  now?: () => Date
  idFactory?: () => string
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function readProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined
  }
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function readStringProperty(value: unknown, key: string): string | null {
  const candidate = readProperty(value, key)
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null
}

function extractErrorFacts(value: unknown): Pick<
  RuntimeProcessDiagnosticRecord,
  'errorName' | 'errorHash' | 'stackHash'
> {
  if (value === undefined || value === null) {
    return { errorName: null, errorHash: null, stackHash: null }
  }

  const rawName = readStringProperty(value, 'name')
  const rawMessage = readStringProperty(value, 'message')
    ?? (typeof value === 'string' ? value : null)
  const rawStack = readStringProperty(value, 'stack')
  const errorName = rawName && ALLOWED_ERROR_NAMES.has(rawName)
    ? rawName as RuntimeProcessDiagnosticErrorName
    : 'UnknownError'
  const errorFingerprintSource = `${rawName ?? ''}\u0000${rawMessage ?? ''}`

  return {
    errorName,
    errorHash: sha256(errorFingerprintSource),
    stackHash: rawStack ? sha256(rawStack) : null,
  }
}

function normalizeRenderReason(value: unknown): RenderProcessReason | 'unknown' {
  return typeof value === 'string'
    && (RENDER_PROCESS_REASONS as readonly string[]).includes(value)
    ? value as RenderProcessReason
    : 'unknown'
}

function normalizeExitCode(value: unknown): number | null {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= -2_147_483_648
    && value <= 2_147_483_647
    ? value
    : null
}

function normalizeSignal(value: unknown): RuntimeProcessDiagnosticSignal | null {
  return typeof value === 'string' && ALLOWED_SIGNALS.has(value)
    ? value as RuntimeProcessDiagnosticSignal
    : null
}

function renderReasonCode(reason: RenderProcessReason | 'unknown'): RuntimeProcessDiagnosticReasonCode {
  const normalized = `render_${reason.replaceAll('-', '_')}`
  return normalized as RuntimeProcessDiagnosticReasonCode
}

function normalizeLimit(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Math.min(Number(value), maximum)
    : fallback
}

function createDiagnosticRecord(
  input: RuntimeProcessDiagnosticInput,
  now: () => Date,
  idFactory: () => string,
): RuntimeProcessDiagnosticRecord {
  const base = {
    id: idFactory(),
    schemaVersion: RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION,
    errorName: null,
    errorHash: null,
    stackHash: null,
    exitCode: null,
    signal: null,
    occurredAt: now().toISOString(),
  } as const

  switch (input.eventType) {
    case 'browser_window_unresponsive':
      return {
        ...base,
        eventType: input.eventType,
        reasonCode: 'window_unresponsive',
      }
    case 'child_process_gone':
    case 'render_process_gone': {
      const processType = typeof input.processType === 'string' ? CHILD_PROCESS_TYPES.get(input.processType) : undefined
      const reason = normalizeRenderReason(input.reason)
      return {
        ...base,
        eventType: input.eventType,
        reasonCode: input.eventType === 'child_process_gone'
          ? `child_${processType ?? 'unknown'}_${reason.replaceAll('-', '_')}`
          : renderReasonCode(reason),
        exitCode: normalizeExitCode(input.exitCode),
        signal: normalizeSignal(input.signal),
      }
    }
    case 'uncaught_exception':
      return {
        ...base,
        ...extractErrorFacts(input.error),
        eventType: input.eventType,
        reasonCode: 'uncaught_exception',
      }
    case 'unhandled_rejection':
      return {
        ...base,
        ...extractErrorFacts(input.error),
        eventType: input.eventType,
        reasonCode: 'unhandled_rejection',
      }
  }
}

const SAFE_DIAGNOSTIC_ID_PATTERN = /^[A-Za-z0-9:._-]{1,160}$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

function isReasonValidForEvent(
  eventType: RuntimeProcessDiagnosticEventType,
  reasonCode: RuntimeProcessDiagnosticReasonCode,
): boolean {
  switch (eventType) {
    case 'browser_window_unresponsive':
      return reasonCode === 'window_unresponsive'
    case 'child_process_gone':
      return reasonCode.startsWith('child_')
    case 'render_process_gone':
      return reasonCode.startsWith('render_')
    case 'uncaught_exception':
      return reasonCode === 'uncaught_exception'
    case 'unhandled_rejection':
      return reasonCode === 'unhandled_rejection'
  }
}

function assertSafeDiagnosticRecord(record: RuntimeProcessDiagnosticRecord): void {
  const eventTypeAllowed = typeof record?.eventType === 'string'
    && (EVENT_TYPES as readonly string[]).includes(record.eventType)
  const reasonAllowed = typeof record?.reasonCode === 'string'
    && (REASON_CODES as readonly string[]).includes(record.reasonCode)
  const errorNameAllowed = record?.errorName === null
    || (typeof record?.errorName === 'string' && ALLOWED_ERROR_NAMES.has(record.errorName))
  const errorHashAllowed = record?.errorHash === null
    || (typeof record?.errorHash === 'string' && SHA256_PATTERN.test(record.errorHash))
  const stackHashAllowed = record?.stackHash === null
    || (typeof record?.stackHash === 'string' && SHA256_PATTERN.test(record.stackHash))
  const exitCodeAllowed = record?.exitCode === null
    || normalizeExitCode(record?.exitCode) === record.exitCode
  const signalAllowed = record?.signal === null
    || (typeof record?.signal === 'string' && ALLOWED_SIGNALS.has(record.signal))

  if (
    record?.schemaVersion !== RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION
    || typeof record?.id !== 'string'
    || !SAFE_DIAGNOSTIC_ID_PATTERN.test(record.id)
    || !eventTypeAllowed
    || !reasonAllowed
    || !isReasonValidForEvent(record.eventType, record.reasonCode)
    || !errorNameAllowed
    || !errorHashAllowed
    || !stackHashAllowed
    || !exitCodeAllowed
    || !signalAllowed
    || !isCanonicalTimestamp(record?.occurredAt)
  ) {
    throw new Error('runtime_process_diagnostic_unsafe_record')
  }
}

export function ensureRuntimeProcessDiagnosticSchema(database: Database.Database): void {
  database.transaction(() => {
    const existing = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runtime_process_diagnostics'").get() as { sql: string } | undefined
    const migrate = existing && !existing.sql.includes("'child_process_gone'")
    if (migrate) database.exec('ALTER TABLE runtime_process_diagnostics RENAME TO runtime_process_diagnostics_v1')
    database.exec(`
      CREATE TABLE IF NOT EXISTS runtime_process_diagnostics (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        event_type TEXT NOT NULL CHECK (event_type IN (${EVENT_TYPES.map((type) => `'${type}'`).join(',')})),
        reason_code TEXT NOT NULL CHECK (reason_code IN (${REASON_CODES.map((code) => `'${code}'`).join(',')})),
        error_name TEXT CHECK (error_name IS NULL OR error_name IN (
          'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
          'EvalError', 'URIError', 'AggregateError', 'SystemError', 'UnknownError'
        )),
        error_hash TEXT CHECK (error_hash IS NULL OR length(error_hash) = 64),
        stack_hash TEXT CHECK (stack_hash IS NULL OR length(stack_hash) = 64),
        exit_code INTEGER,
        signal TEXT CHECK (signal IS NULL OR signal IN (
          'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT',
          'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM', 'SIGTRAP',
          'SIGUSR1', 'SIGUSR2', 'SIGBREAK', 'SIGWINCH'
        )),
        occurred_at TEXT NOT NULL
      );
    `)
    if (migrate) database.exec(`
      INSERT INTO runtime_process_diagnostics SELECT * FROM runtime_process_diagnostics_v1;
      DROP TABLE runtime_process_diagnostics_v1;
    `)
    database.exec(`CREATE INDEX IF NOT EXISTS idx_runtime_process_diagnostics_occurred_at
      ON runtime_process_diagnostics(occurred_at DESC, id DESC)`)
  }).immediate()
}

export function createRuntimeProcessDiagnosticStore(
  database: Database.Database,
  options: { retentionLimit?: number } = {},
) {
  ensureRuntimeProcessDiagnosticSchema(database)
  const retentionLimit = normalizeLimit(
    options.retentionLimit,
    RUNTIME_PROCESS_DIAGNOSTIC_RETENTION_LIMIT,
    10_000,
  )
  const insertStatement = database.prepare(`
    INSERT INTO runtime_process_diagnostics (
      id, schema_version, event_type, reason_code, error_name,
      error_hash, stack_hash, exit_code, signal, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `)
  const trimStatement = database.prepare(`
    DELETE FROM runtime_process_diagnostics
    WHERE id NOT IN (
      SELECT id
      FROM runtime_process_diagnostics
      ORDER BY occurred_at DESC, id DESC
      LIMIT ?
    )
  `)
  const appendTransaction = database.transaction((records: readonly RuntimeProcessDiagnosticRecord[]) => {
    for (const record of records) {
      insertStatement.run(
        record.id,
        record.schemaVersion,
        record.eventType,
        record.reasonCode,
        record.errorName,
        record.errorHash,
        record.stackHash,
        record.exitCode,
        record.signal,
        record.occurredAt,
      )
    }
    trimStatement.run(retentionLimit)
  })

  function appendMany(records: readonly RuntimeProcessDiagnosticRecord[]): void {
    if (records.length === 0) return
    for (const record of records) {
      assertSafeDiagnosticRecord(record)
    }
    appendTransaction(records)
  }

  function list(limit = 100): RuntimeProcessDiagnosticRecord[] {
    const rows = database.prepare(`
      SELECT id, schema_version, event_type, reason_code, error_name,
             error_hash, stack_hash, exit_code, signal, occurred_at
      FROM runtime_process_diagnostics
      ORDER BY occurred_at DESC, id DESC
      LIMIT ?
    `).all(normalizeLimit(limit, 100, retentionLimit)) as DiagnosticRow[]
    return rows.flatMap((row) => {
      if (row.schema_version !== RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION) return []
      try {
        const record: RuntimeProcessDiagnosticRecord = {
          id: row.id,
          schemaVersion: RUNTIME_PROCESS_DIAGNOSTIC_SCHEMA_VERSION,
          eventType: row.event_type as RuntimeProcessDiagnosticEventType,
          reasonCode: row.reason_code as RuntimeProcessDiagnosticReasonCode,
          errorName: row.error_name as RuntimeProcessDiagnosticErrorName | null,
          errorHash: row.error_hash,
          stackHash: row.stack_hash,
          exitCode: row.exit_code,
          signal: row.signal as RuntimeProcessDiagnosticSignal | null,
          occurredAt: row.occurred_at,
        }
        assertSafeDiagnosticRecord(record)
        return [record]
      } catch {
        return []
      }
    })
  }

  return {
    append: (record: RuntimeProcessDiagnosticRecord) => appendMany([record]),
    appendMany,
    list,
  }
}

export function createRuntimeProcessDiagnosticRecorder(
  options: RuntimeProcessDiagnosticRecorderOptions = {},
) {
  const queueLimit = normalizeLimit(
    options.queueLimit,
    RUNTIME_PROCESS_DIAGNOSTIC_QUEUE_LIMIT,
    1_024,
  )
  const retentionLimit = normalizeLimit(
    options.retentionLimit,
    RUNTIME_PROCESS_DIAGNOSTIC_RETENTION_LIMIT,
    10_000,
  )
  const now = options.now ?? (() => new Date())
  const idFactory = options.idFactory ?? (() => `runtime-process-diagnostic:${randomUUID()}`)
  let store: ReturnType<typeof createRuntimeProcessDiagnosticStore> | null = null
  let pending: RuntimeProcessDiagnosticRecord[] = []

  function enqueue(record: RuntimeProcessDiagnosticRecord): void {
    pending.push(record)
    if (pending.length > queueLimit) {
      pending = pending.slice(pending.length - queueLimit)
    }
  }

  function record(input: RuntimeProcessDiagnosticInput): RuntimeProcessDiagnosticRecord {
    const diagnostic = createDiagnosticRecord(input, now, idFactory)
    if (!store) {
      enqueue(diagnostic)
      return diagnostic
    }

    try {
      store.appendMany([...pending, diagnostic])
      pending = []
    } catch {
      enqueue(diagnostic)
    }
    return diagnostic
  }

  function initialize(database: Database.Database): void {
    const nextStore = createRuntimeProcessDiagnosticStore(database, { retentionLimit })
    if (pending.length > 0) {
      nextStore.appendMany(pending)
    }
    store = nextStore
    pending = []
  }

  return {
    record,
    initialize,
    list: () => store ? [...pending].reverse().concat(store.list(retentionLimit)) : undefined,
    getPendingCount: () => pending.length,
  }
}

const singletonRecorder = createRuntimeProcessDiagnosticRecorder()

export function listProcessDiagnostics() {
  return singletonRecorder.list()?.map(({ occurredAt, eventType, reasonCode, errorName, exitCode, signal }) =>
    ({ occurredAt, eventType, reasonCode, errorName, exitCode, signal }))
}

export function recordRuntimeProcessDiagnostic(input: RuntimeProcessDiagnosticInput) {
  return singletonRecorder.record(input)
}

export function initializeRuntimeProcessDiagnostics(database: Database.Database = getDb()): void {
  singletonRecorder.initialize(database)
}

function dispatchDiagnostic(
  record: (input: RuntimeProcessDiagnosticInput) => unknown,
  input: RuntimeProcessDiagnosticInput,
): void {
  try {
    record(input)
  } catch {
    // Diagnostic capture must never become a second process failure.
  }
}

export function attachRuntimeProcessWindowDiagnosticHandlers(
  window: DiagnosticEmitter & { webContents: DiagnosticEmitter },
  record: (input: RuntimeProcessDiagnosticInput) => unknown = recordRuntimeProcessDiagnostic,
): () => void {
  const onUnresponsive = () => {
    dispatchDiagnostic(record, { eventType: 'browser_window_unresponsive' })
  }
  const onRenderProcessGone = (_event: unknown, details: unknown) => {
    dispatchDiagnostic(record, {
      eventType: 'render_process_gone',
      reason: readProperty(details, 'reason'),
      exitCode: readProperty(details, 'exitCode'),
    })
  }
  const contents = window.webContents
  window.on('unresponsive', onUnresponsive)
  contents.on('render-process-gone', onRenderProcessGone)

  return () => {
    window.off('unresponsive', onUnresponsive)
    contents.off('render-process-gone', onRenderProcessGone)
  }
}

export function attachRuntimeProcessErrorDiagnosticHandlers(
  processEmitter: DiagnosticEmitter,
  record: (input: RuntimeProcessDiagnosticInput) => unknown = recordRuntimeProcessDiagnostic,
): () => void {
  const onUncaughtExceptionMonitor = (error: unknown, origin: unknown) => {
    dispatchDiagnostic(record, {
      eventType: 'uncaught_exception',
      error,
      origin,
    })
  }
  const onUnhandledRejection = (error: unknown) => {
    dispatchDiagnostic(record, {
      eventType: 'unhandled_rejection',
      error,
    })
  }
  processEmitter.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
  processEmitter.on('unhandledRejection', onUnhandledRejection)

  return () => {
    processEmitter.off('uncaughtExceptionMonitor', onUncaughtExceptionMonitor)
    processEmitter.off('unhandledRejection', onUnhandledRejection)
  }
}
