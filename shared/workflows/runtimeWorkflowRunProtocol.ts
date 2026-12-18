// SPDX-License-Identifier: MPL-2.0
import type { WorkflowRunStatus } from './workflowContracts'
import { WORKFLOW_RUN_LEDGER_SCHEMA_VERSION } from './workflowRunLedger'
import {
  LONG_DOCUMENT_SPLIT_WORKFLOW_ID,
  parseOfficialLongDocumentExecutionMetadata,
  type OfficialLongDocumentExecutionMetadata,
} from './officialLongDocumentWorkflow'

/**
 * Pre-release typed IPC seam. Incompatible command or result changes require a
 * new version so old Renderers cannot silently gain execution authority.
 */
export const RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION =
  '2026-08-29.runtime-workflow-run.v2' as const

export const RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL =
  'runtime-workflow-run:command' as const
export const RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL =
  'runtime-workflow-run-ledger:get' as const
export const RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL =
  'runtime-workflow-run-ledger:updated' as const

export const RUNTIME_WORKFLOW_RUN_CHANNELS = Object.freeze({
  command: RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL,
  ledgerRead: RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL,
  ledgerUpdated: RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL,
})

export const RUNTIME_WORKFLOW_RUN_COMMAND_NAMES = Object.freeze({
  createPlanRecord: 'create_plan_record',
  startRegistered: 'start_registered',
  resume: 'resume',
  importLegacy: 'import_legacy',
} as const)

export type RuntimeWorkflowRunCommandName =
  (typeof RUNTIME_WORKFLOW_RUN_COMMAND_NAMES)[keyof typeof RUNTIME_WORKFLOW_RUN_COMMAND_NAMES]

export const RUNTIME_WORKFLOW_RUN_LIMITS = Object.freeze({
  idBytes: 512,
  versionBytes: 128,
  pathBytes: 32_767 * 4,
  labelBytes: 64 * 1024,
  messageBytes: 256 * 1024,
  stepCount: Number.MAX_SAFE_INTEGER,
  metadataBytes: Number.MAX_SAFE_INTEGER,
  legacySnapshotBytes: Number.MAX_SAFE_INTEGER,
  jsonStringBytes: Number.MAX_SAFE_INTEGER,
  jsonKeyBytes: 4 * 1024,
  jsonDepth: 128,
  jsonNodes: Number.MAX_SAFE_INTEGER,
  jsonArrayItems: Number.MAX_SAFE_INTEGER,
  jsonObjectProperties: Number.MAX_SAFE_INTEGER,
  legacyRunCount: Number.MAX_SAFE_INTEGER,
  legacyStepsPerRun: Number.MAX_SAFE_INTEGER,
  legacyTotalSteps: Number.MAX_SAFE_INTEGER,
})

export type RuntimeWorkflowRunJsonPrimitive = string | number | boolean | null
export type RuntimeWorkflowRunJsonValue =
  | RuntimeWorkflowRunJsonPrimitive
  | readonly RuntimeWorkflowRunJsonValue[]
  | RuntimeWorkflowRunJsonObject
export interface RuntimeWorkflowRunJsonObject {
  readonly [key: string]: RuntimeWorkflowRunJsonValue
}

export interface RuntimeWorkflowRunCreatePlanRecordCommand {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly command: 'create_plan_record'
  readonly requestId: string
  readonly sessionId: string
  readonly workflowId: string
  readonly workflowVersion: string
  readonly planId?: string
  readonly stepLabels: readonly string[]
  readonly metadata?: RuntimeWorkflowRunJsonObject
}

export interface RuntimeWorkflowRunStartRegisteredCommand {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly command: 'start_registered'
  readonly requestId: string
  readonly sessionId: string
  readonly workflowId: string
  readonly workspacePath: string
  readonly metadata?: RuntimeWorkflowRunJsonObject
  readonly executionMetadata?: Readonly<OfficialLongDocumentExecutionMetadata>
}

export interface RuntimeWorkflowRunResumeCommand {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly command: 'resume'
  readonly requestId: string
  readonly sessionId: string
  readonly runId: string
  readonly workspacePath: string
  readonly requestedStepIndex?: number
}

/** A frozen, data-only v1 snapshot admitted solely for one-time migration. */
export interface RuntimeWorkflowRunLegacyLedgerSnapshot extends RuntimeWorkflowRunJsonObject {
  readonly schemaVersion: typeof WORKFLOW_RUN_LEDGER_SCHEMA_VERSION
  readonly updatedAtMs: number
  readonly runs: readonly RuntimeWorkflowRunJsonObject[]
  readonly stepsByRunId: Readonly<Record<string, readonly RuntimeWorkflowRunJsonObject[]>>
}

export interface RuntimeWorkflowRunImportLegacyCommand {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly command: 'import_legacy'
  readonly requestId: string
  readonly sessionId: string
  readonly ledgerSnapshot: RuntimeWorkflowRunLegacyLedgerSnapshot
}

export type RuntimeWorkflowRunCommand =
  | Readonly<RuntimeWorkflowRunCreatePlanRecordCommand>
  | Readonly<RuntimeWorkflowRunStartRegisteredCommand>
  | Readonly<RuntimeWorkflowRunResumeCommand>
  | Readonly<RuntimeWorkflowRunImportLegacyCommand>

export interface RuntimeWorkflowRunRecoverySummary {
  readonly code: string
  readonly summary: string
  readonly retryable: boolean
}

export interface RuntimeWorkflowRunExecutionSuccessResult {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly command: Exclude<RuntimeWorkflowRunCommandName, 'import_legacy'>
  readonly ok: true
  readonly runId: string
  readonly status: WorkflowRunStatus
  readonly completedStepCount: number
  readonly failedStepIndex?: number
  readonly recovery?: Readonly<RuntimeWorkflowRunRecoverySummary>
}

export interface RuntimeWorkflowRunImportLegacySuccessResult {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly command: 'import_legacy'
  readonly ok: true
  readonly importedRunCount: number
  readonly skippedRunCount: number
}

export interface RuntimeWorkflowRunRejectedResult {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly requestId: string
  readonly command: RuntimeWorkflowRunCommandName
  readonly ok: false
  readonly errorCode: string
  readonly errorMessage: string
  readonly retryable: boolean
}

export type RuntimeWorkflowRunCommandResult =
  | Readonly<RuntimeWorkflowRunExecutionSuccessResult>
  | Readonly<RuntimeWorkflowRunImportLegacySuccessResult>
  | Readonly<RuntimeWorkflowRunRejectedResult>

export interface RuntimeWorkflowRunLedgerReadRequest {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly sessionId: string
}

export const RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT = 'ledger_updated' as const

export interface RuntimeWorkflowRunLedgerUpdateEvent {
  readonly schemaVersion: typeof RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  readonly event: typeof RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT
  readonly sessionId: string
  readonly updatedAtMs: number
  readonly runId?: string
}

const CREATE_PLAN_RECORD_KEYS = new Set([
  'schemaVersion',
  'command',
  'requestId',
  'sessionId',
  'workflowId',
  'workflowVersion',
  'planId',
  'stepLabels',
  'metadata',
])
const START_REGISTERED_KEYS = new Set([
  'schemaVersion',
  'command',
  'requestId',
  'sessionId',
  'workflowId',
  'workspacePath',
  'metadata',
  'executionMetadata',
])
const RESUME_KEYS = new Set([
  'schemaVersion',
  'command',
  'requestId',
  'sessionId',
  'runId',
  'workspacePath',
  'requestedStepIndex',
])
const IMPORT_LEGACY_KEYS = new Set([
  'schemaVersion',
  'command',
  'requestId',
  'sessionId',
  'ledgerSnapshot',
])
const LEGACY_SNAPSHOT_KEYS = new Set([
  'schemaVersion',
  'updatedAtMs',
  'runs',
  'stepsByRunId',
])
const EXECUTION_RESULT_KEYS = new Set([
  'schemaVersion',
  'requestId',
  'command',
  'ok',
  'runId',
  'status',
  'completedStepCount',
  'failedStepIndex',
  'recovery',
])
const IMPORT_RESULT_KEYS = new Set([
  'schemaVersion',
  'requestId',
  'command',
  'ok',
  'importedRunCount',
  'skippedRunCount',
])
const REJECTED_RESULT_KEYS = new Set([
  'schemaVersion',
  'requestId',
  'command',
  'ok',
  'errorCode',
  'errorMessage',
  'retryable',
])
const RECOVERY_SUMMARY_KEYS = new Set(['code', 'summary', 'retryable'])
const LEDGER_READ_REQUEST_KEYS = new Set(['schemaVersion', 'sessionId'])
const LEDGER_UPDATE_EVENT_KEYS = new Set([
  'schemaVersion',
  'event',
  'sessionId',
  'updatedAtMs',
  'runId',
])
const WORKFLOW_RUN_STATUSES = new Set<WorkflowRunStatus>([
  'pending',
  'running',
  'waiting_approval',
  'paused',
  'completed',
  'failed',
  'cancelled',
])
const COMMAND_NAMES = new Set<RuntimeWorkflowRunCommandName>(
  Object.values(RUNTIME_WORKFLOW_RUN_COMMAND_NAMES),
)
const SINGLE_LINE_CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u

function readPlainDataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== 'string')) return null

    const record = Object.create(null) as Record<string, unknown>
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      Object.defineProperty(record, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: false,
        writable: false,
      })
    }
    return record
  } catch {
    return null
  }
}

function readPlainDataArray(value: unknown, maxItems: number): readonly unknown[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== 'string')) return null
    if (keys.length !== value.length + 1 || !keys.includes('length')) return null

    const result: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const key = String(index)
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      result.push(descriptor.value)
    }
    if (Object.keys(value).some((key, index) => key !== String(index))) return null
    return result
  } catch {
    return null
  }
}

function hasOnlyKeys(record: Record<string, unknown>, allowedKeys: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowedKeys.has(key))
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    bytes += codePoint <= 0x7f
      ? 1
      : codePoint <= 0x7ff
        ? 2
        : codePoint <= 0xffff
          ? 3
          : 4
  }
  return bytes
}

function normalizeSingleLineText(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  if (
    !normalized
    || SINGLE_LINE_CONTROL_CHARACTER_PATTERN.test(normalized)
    || utf8ByteLength(value) > maxBytes
    || utf8ByteLength(normalized) > maxBytes
  ) {
    return null
  }
  return normalized
}

function normalizeOptionalSingleLineText(
  record: Record<string, unknown>,
  key: string,
  maxBytes: number,
): string | undefined | null {
  if (!hasOwn(record, key) || record[key] === undefined) return undefined
  return normalizeSingleLineText(record[key], maxBytes)
}

function normalizeSafeInteger(value: unknown, max: number): number | null {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= max
    ? value
    : null
}

function normalizeOptionalSafeInteger(
  record: Record<string, unknown>,
  key: string,
  max: number,
): number | undefined | null {
  if (!hasOwn(record, key) || record[key] === undefined) return undefined
  return normalizeSafeInteger(record[key], max)
}

function normalizeStringArray(
  value: unknown,
  maxItems: number,
  maxItemBytes: number,
  requireItem = true,
): readonly string[] | null {
  const items = readPlainDataArray(value, maxItems)
  if (!items || (requireItem && items.length === 0)) return null
  const normalized = items.map((item) => normalizeSingleLineText(item, maxItemBytes))
  if (normalized.some((item) => item === null)) return null
  return Object.freeze(normalized as string[])
}

interface JsonCloneBudget {
  nodes: number
  readonly active: WeakSet<object>
}

function cloneBoundedJsonValue(
  value: unknown,
  depth: number,
  budget: JsonCloneBudget,
): RuntimeWorkflowRunJsonValue | undefined {
  budget.nodes += 1
  if (budget.nodes > RUNTIME_WORKFLOW_RUN_LIMITS.jsonNodes || depth > RUNTIME_WORKFLOW_RUN_LIMITS.jsonDepth) {
    return undefined
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    return utf8ByteLength(value) <= RUNTIME_WORKFLOW_RUN_LIMITS.jsonStringBytes
      ? value
      : undefined
  }
  if (!value || typeof value !== 'object' || budget.active.has(value)) return undefined

  budget.active.add(value)
  try {
    if (Array.isArray(value)) {
      const items = readPlainDataArray(value, RUNTIME_WORKFLOW_RUN_LIMITS.jsonArrayItems)
      if (!items) return undefined
      const cloned: RuntimeWorkflowRunJsonValue[] = []
      for (const item of items) {
        const next = cloneBoundedJsonValue(item, depth + 1, budget)
        if (next === undefined) return undefined
        cloned.push(next)
      }
      return Object.freeze(cloned)
    }

    const record = readPlainDataRecord(value)
    if (!record) return undefined
    const keys = Object.keys(record)
    if (keys.length > RUNTIME_WORKFLOW_RUN_LIMITS.jsonObjectProperties) return undefined
    const cloned = Object.create(null) as Record<string, RuntimeWorkflowRunJsonValue>
    for (const key of keys) {
      if (record[key] === undefined) continue
      if (utf8ByteLength(key) > RUNTIME_WORKFLOW_RUN_LIMITS.jsonKeyBytes) return undefined
      const next = cloneBoundedJsonValue(record[key], depth + 1, budget)
      if (next === undefined) return undefined
      Object.defineProperty(cloned, key, {
        value: next,
        enumerable: true,
        configurable: false,
        writable: false,
      })
    }
    return Object.freeze(cloned)
  } finally {
    budget.active.delete(value)
  }
}

function cloneBoundedJsonObject(
  value: unknown,
  maxBytes: number,
): RuntimeWorkflowRunJsonObject | null {
  const cloned = cloneBoundedJsonValue(value, 0, {
    nodes: 0,
    active: new WeakSet<object>(),
  })
  if (!cloned || !readPlainDataRecord(cloned)) return null
  try {
    const encoded = JSON.stringify(cloned)
    if (utf8ByteLength(encoded) > maxBytes) return null
  } catch {
    return null
  }
  return cloned as RuntimeWorkflowRunJsonObject
}

function normalizeOptionalMetadata(
  record: Record<string, unknown>,
): RuntimeWorkflowRunJsonObject | undefined | null {
  if (!hasOwn(record, 'metadata') || record.metadata === undefined) return undefined
  return cloneBoundedJsonObject(record.metadata, RUNTIME_WORKFLOW_RUN_LIMITS.metadataBytes)
}

function normalizeCommandName(value: unknown): RuntimeWorkflowRunCommandName | null {
  return typeof value === 'string' && COMMAND_NAMES.has(value as RuntimeWorkflowRunCommandName)
    ? value as RuntimeWorkflowRunCommandName
    : null
}

function parseLegacyLedgerSnapshot(
  value: unknown,
  expectedSessionId: string,
): RuntimeWorkflowRunLegacyLedgerSnapshot | null {
  const cloned = cloneBoundedJsonObject(value, RUNTIME_WORKFLOW_RUN_LIMITS.legacySnapshotBytes)
  const record = cloned ? readPlainDataRecord(cloned) : null
  if (
    !record
    || !hasOnlyKeys(record, LEGACY_SNAPSHOT_KEYS)
    || record.schemaVersion !== WORKFLOW_RUN_LEDGER_SCHEMA_VERSION
    || normalizeSafeInteger(record.updatedAtMs, Number.MAX_SAFE_INTEGER) === null
  ) {
    return null
  }

  const runs = readPlainDataArray(record.runs, RUNTIME_WORKFLOW_RUN_LIMITS.legacyRunCount)
  const stepsByRunId = readPlainDataRecord(record.stepsByRunId)
  if (!runs || runs.length === 0 || !stepsByRunId) return null

  const runIds = new Set<string>()
  for (const valueRun of runs) {
    const run = readPlainDataRecord(valueRun)
    const runId = run ? normalizeSingleLineText(run.runId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes) : null
    const sessionId = run ? normalizeSingleLineText(run.sessionId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes) : null
    if (
      !run
      || !runId
      || !sessionId
      || run.runId !== runId
      || run.sessionId !== sessionId
      || sessionId !== expectedSessionId
      || runIds.has(runId)
    ) {
      return null
    }
    runIds.add(runId)
  }

  const stepEntries = Object.entries(stepsByRunId)
  if (stepEntries.length > runIds.size) return null
  let totalSteps = 0
  for (const [runId, rawSteps] of stepEntries) {
    if (!runIds.has(runId)) return null
    const steps = readPlainDataArray(rawSteps, RUNTIME_WORKFLOW_RUN_LIMITS.legacyStepsPerRun)
    if (!steps) return null
    totalSteps += steps.length
    if (totalSteps > RUNTIME_WORKFLOW_RUN_LIMITS.legacyTotalSteps) return null
    for (const valueStep of steps) {
      const step = readPlainDataRecord(valueStep)
      if (!step || step.runId !== runId) return null
    }
  }

  return cloned as RuntimeWorkflowRunLegacyLedgerSnapshot
}

export function parseRuntimeWorkflowRunCommand(raw: unknown): RuntimeWorkflowRunCommand | null {
  const record = readPlainDataRecord(raw)
  if (record?.schemaVersion !== RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION) return null
  const command = normalizeCommandName(record.command)
  const requestId = normalizeSingleLineText(record.requestId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  const sessionId = normalizeSingleLineText(record.sessionId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  if (!command || !requestId || !sessionId) return null

  if (command === 'create_plan_record') {
    if (!hasOnlyKeys(record, CREATE_PLAN_RECORD_KEYS)) return null
    const workflowId = normalizeSingleLineText(record.workflowId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
    const workflowVersion = normalizeSingleLineText(record.workflowVersion, RUNTIME_WORKFLOW_RUN_LIMITS.versionBytes)
    const planId = normalizeOptionalSingleLineText(record, 'planId', RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
    const stepLabels = normalizeStringArray(
      record.stepLabels,
      RUNTIME_WORKFLOW_RUN_LIMITS.stepCount,
      RUNTIME_WORKFLOW_RUN_LIMITS.labelBytes,
    )
    const metadata = normalizeOptionalMetadata(record)
    if (!workflowId || !workflowVersion || planId === null || !stepLabels || metadata === null) return null
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command,
      requestId,
      sessionId,
      workflowId,
      workflowVersion,
      ...(planId ? { planId } : {}),
      stepLabels,
      ...(metadata ? { metadata } : {}),
    })
  }

  if (command === 'start_registered') {
    if (!hasOnlyKeys(record, START_REGISTERED_KEYS)) return null
    const workflowId = normalizeSingleLineText(record.workflowId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
    const workspacePath = normalizeSingleLineText(record.workspacePath, RUNTIME_WORKFLOW_RUN_LIMITS.pathBytes)
    const metadata = normalizeOptionalMetadata(record)
    const hasExecutionMetadata = hasOwn(record, 'executionMetadata') && record.executionMetadata !== undefined
    const executionMetadata = hasExecutionMetadata
      ? parseOfficialLongDocumentExecutionMetadata(record.executionMetadata)
      : undefined
    if (
      !workflowId
      || !workspacePath
      || metadata === null
      || (workflowId === LONG_DOCUMENT_SPLIT_WORKFLOW_ID && !executionMetadata)
      || (workflowId !== LONG_DOCUMENT_SPLIT_WORKFLOW_ID && hasExecutionMetadata)
    ) return null
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command,
      requestId,
      sessionId,
      workflowId,
      workspacePath,
      ...(metadata ? { metadata } : {}),
      ...(executionMetadata ? { executionMetadata } : {}),
    })
  }

  if (command === 'resume') {
    if (!hasOnlyKeys(record, RESUME_KEYS)) return null
    const runId = normalizeSingleLineText(record.runId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
    const workspacePath = normalizeSingleLineText(record.workspacePath, RUNTIME_WORKFLOW_RUN_LIMITS.pathBytes)
    const requestedStepIndex = normalizeOptionalSafeInteger(
      record,
      'requestedStepIndex',
      RUNTIME_WORKFLOW_RUN_LIMITS.stepCount - 1,
    )
    if (!runId || !workspacePath || requestedStepIndex === null) return null
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      command,
      requestId,
      sessionId,
      runId,
      workspacePath,
      ...(requestedStepIndex !== undefined ? { requestedStepIndex } : {}),
    })
  }

  if (!hasOnlyKeys(record, IMPORT_LEGACY_KEYS)) return null
  const ledgerSnapshot = parseLegacyLedgerSnapshot(record.ledgerSnapshot, sessionId)
  if (!ledgerSnapshot) return null
  return Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    command,
    requestId,
    sessionId,
    ledgerSnapshot,
  })
}

function parseRecoverySummary(raw: unknown): Readonly<RuntimeWorkflowRunRecoverySummary> | null {
  const record = readPlainDataRecord(raw)
  if (!record || !hasOnlyKeys(record, RECOVERY_SUMMARY_KEYS)) return null
  const code = normalizeSingleLineText(record.code, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  const summary = normalizeSingleLineText(record.summary, RUNTIME_WORKFLOW_RUN_LIMITS.messageBytes)
  if (!code || !summary || typeof record.retryable !== 'boolean') return null
  return Object.freeze({ code, summary, retryable: record.retryable })
}

export function parseRuntimeWorkflowRunCommandResult(
  raw: unknown,
): RuntimeWorkflowRunCommandResult | null {
  const record = readPlainDataRecord(raw)
  if (record?.schemaVersion !== RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION) return null
  const command = normalizeCommandName(record.command)
  const requestId = normalizeSingleLineText(record.requestId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  if (!command || !requestId || typeof record.ok !== 'boolean') return null

  if (!record.ok) {
    if (!hasOnlyKeys(record, REJECTED_RESULT_KEYS)) return null
    const errorCode = normalizeSingleLineText(record.errorCode, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
    const errorMessage = normalizeSingleLineText(record.errorMessage, RUNTIME_WORKFLOW_RUN_LIMITS.messageBytes)
    if (!errorCode || !errorMessage || typeof record.retryable !== 'boolean') return null
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      requestId,
      command,
      ok: false,
      errorCode,
      errorMessage,
      retryable: record.retryable,
    })
  }

  if (command === 'import_legacy') {
    if (!hasOnlyKeys(record, IMPORT_RESULT_KEYS)) return null
    const importedRunCount = normalizeSafeInteger(
      record.importedRunCount,
      RUNTIME_WORKFLOW_RUN_LIMITS.legacyRunCount,
    )
    const skippedRunCount = normalizeSafeInteger(
      record.skippedRunCount,
      RUNTIME_WORKFLOW_RUN_LIMITS.legacyRunCount,
    )
    if (
      importedRunCount === null
      || skippedRunCount === null
      || importedRunCount + skippedRunCount > RUNTIME_WORKFLOW_RUN_LIMITS.legacyRunCount
    ) {
      return null
    }
    return Object.freeze({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      requestId,
      command,
      ok: true,
      importedRunCount,
      skippedRunCount,
    })
  }

  if (!hasOnlyKeys(record, EXECUTION_RESULT_KEYS)) return null
  const runId = normalizeSingleLineText(record.runId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  const completedStepCount = normalizeSafeInteger(
    record.completedStepCount,
    RUNTIME_WORKFLOW_RUN_LIMITS.stepCount,
  )
  const failedStepIndex = normalizeOptionalSafeInteger(
    record,
    'failedStepIndex',
    RUNTIME_WORKFLOW_RUN_LIMITS.stepCount - 1,
  )
  const status = record.status as WorkflowRunStatus
  const hasRecovery = hasOwn(record, 'recovery') && record.recovery !== undefined
  const recovery = hasRecovery ? parseRecoverySummary(record.recovery) : undefined
  if (
    !runId
    || completedStepCount === null
    || failedStepIndex === null
    || !WORKFLOW_RUN_STATUSES.has(status)
    || (hasRecovery && !recovery)
    || ((failedStepIndex !== undefined || recovery) && status !== 'failed' && status !== 'paused' && status !== 'waiting_approval')
  ) {
    return null
  }
  return Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    requestId,
    command,
    ok: true,
    runId,
    status,
    completedStepCount,
    ...(failedStepIndex !== undefined ? { failedStepIndex } : {}),
    ...(recovery ? { recovery } : {}),
  })
}

export function parseRuntimeWorkflowRunLedgerReadRequest(
  raw: unknown,
): Readonly<RuntimeWorkflowRunLedgerReadRequest> | null {
  const record = readPlainDataRecord(raw)
  if (
    !record
    || !hasOnlyKeys(record, LEDGER_READ_REQUEST_KEYS)
    || record.schemaVersion !== RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
  ) {
    return null
  }
  const sessionId = normalizeSingleLineText(record.sessionId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  return sessionId
    ? Object.freeze({ schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION, sessionId })
    : null
}

export function parseRuntimeWorkflowRunLedgerUpdateEvent(
  raw: unknown,
): Readonly<RuntimeWorkflowRunLedgerUpdateEvent> | null {
  const record = readPlainDataRecord(raw)
  if (
    !record
    || !hasOnlyKeys(record, LEDGER_UPDATE_EVENT_KEYS)
    || record.schemaVersion !== RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION
    || record.event !== RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT
  ) {
    return null
  }
  const sessionId = normalizeSingleLineText(record.sessionId, RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  const runId = normalizeOptionalSingleLineText(record, 'runId', RUNTIME_WORKFLOW_RUN_LIMITS.idBytes)
  const updatedAtMs = normalizeSafeInteger(record.updatedAtMs, Number.MAX_SAFE_INTEGER)
  if (!sessionId || runId === null || updatedAtMs === null) return null
  return Object.freeze({
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    event: RUNTIME_WORKFLOW_RUN_LEDGER_UPDATE_EVENT,
    sessionId,
    updatedAtMs,
    ...(runId ? { runId } : {}),
  })
}
