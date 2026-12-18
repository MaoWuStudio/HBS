// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import {
  isShellCommandDescription,
  normalizeShellCommandLifecycleBinding,
  resolveShellCommandEffectiveForegroundTimeoutMs,
  type ShellCommandLifecycleBinding,
} from '@shared/commands/shellCommandLifecycle'
import { RuntimeCommandTerminalTextSanitizer } from '@shared/commands/runtimeCommandTerminalText'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from './runtime-locale-guard-port'
import type {
  RuntimeLocaleGuardSnapshot,
  RuntimeOutputDecodingSummary,
} from '@shared/runtime/runtimeLocaleGuard'
import type {
  SandboxCommandExecution,
  SandboxCommandResult,
  SandboxCommandSupervisor,
  SandboxCommandTerminationReason,
} from './sandbox-command-supervisor'
import {
  validateRuntimeCommandSandboxEvidence,
  type RuntimeCommandSandboxEvidence,
} from './runtime-command-broker-protocol'

export type SandboxCommandTaskStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'killed'
  | 'orphaned_unconfirmed'
  | 'lost'

export interface SandboxCommandTaskSnapshot {
  readonly taskId: string
  readonly status: SandboxCommandTaskStatus
  readonly description?: string
  readonly createdAt: string
  readonly finishedAt?: string
  readonly timeoutMs?: number
  readonly exitCode?: number | null
  readonly terminationReason?: SandboxCommandTerminationReason
  readonly error?: string
  readonly factErrorCode?: string
  readonly historyCatalogIssue?: 'sandbox_command_task_history_catalog_unavailable'
  readonly reasonCode?: string
  readonly message?: string
  readonly targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  readonly targetProcessFinalStateKnown?: boolean
  readonly outputBytes?: number
  readonly producedOutputBytes?: number
  readonly localEvidenceTruncated?: boolean
  readonly outputTruncated?: boolean
  readonly stdoutPreview?: string
  readonly stderrPreview?: string
  readonly outputTailPreview?: string
  readonly stdoutPreviewTruncated?: boolean
  readonly stderrPreviewTruncated?: boolean
  readonly outputTailPreviewTruncated?: boolean
  readonly outputEncoding?: RuntimeOutputDecodingSummary
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
}

export interface SandboxCommandTaskOutput {
  readonly outputError?: string
  readonly taskId: string
  readonly status: SandboxCommandTaskStatus
  readonly data: string
  readonly nextOffset: number
  readonly totalBytes: number
  readonly producedOutputBytes?: number
  readonly localEvidenceTruncated?: boolean
  readonly outputEncoding?: RuntimeOutputDecodingSummary
}

export type SandboxCommandTaskNotification =
  | Readonly<{
      taskId: string
      description?: string
      status: 'wait_budget'
      exitCode: null
      timeoutMs: number
      remainingMs: number
    }>
  | Readonly<{
      taskId: string
      description?: string
      status: 'completed' | 'killed' | 'orphaned_unconfirmed'
      exitCode: number | null
      terminationReason?: SandboxCommandTerminationReason
      reasonCode?: string
    }>

export interface SandboxCommandTaskManagerOptions {
  readonly supervisor: SandboxCommandSupervisor
  readonly outputDirectory: string
  readonly maxOutputFileBytes?: number
  readonly createTaskId?: () => string
  readonly now?: () => Date
  readonly notify?: (notification: Readonly<SandboxCommandTaskNotification>) => void | Promise<void>
  readonly onTaskUpdate?: (task: Readonly<SandboxCommandTaskSnapshot>) => void
}

export interface SandboxCommandTaskStartOptions {
  readonly signal?: AbortSignal
  /** Host-bound lifecycle metadata; never inferred from task manifests. */
  readonly lifecycle?: Readonly<ShellCommandLifecycleBinding>
}

export type SandboxCommandBackgroundReason =
  | 'explicit'
  | 'automatic'
  | 'model_timeout'
  | 'manual'

export type SandboxCommandForegroundOutcome =
  | { readonly kind: 'completed'; readonly task: Readonly<SandboxCommandTaskSnapshot> }
  | { readonly kind: 'backgrounded'; readonly task: Readonly<SandboxCommandTaskSnapshot> }

interface TaskRecord {
  taskId: string
  description: string | null
  lifecycle?: Readonly<ShellCommandLifecycleBinding>
  createdAt: string
  outputPath: string
  execution: SandboxCommandExecution
  flushOutput: () => Promise<Error | undefined>
  outputSize: () => number
  producedOutputSize: () => number
  localEvidenceTruncated: () => boolean
  settled: Promise<void>
  status: 'running' | 'backgrounded' | 'completed' | 'killed' | 'orphaned_unconfirmed'
  manifestWrite: Promise<void>
  notificationRequested: boolean
  notificationSent: boolean
  backgroundedSignal: Promise<void>
  resolveBackgrounded: () => void
  backgroundPromise?: Promise<Readonly<SandboxCommandTaskSnapshot>>
  backgroundReason?: SandboxCommandBackgroundReason
  backgroundLeaseTimer?: NodeJS.Timeout
  timeoutAttentionTimer?: NodeJS.Timeout
  timeoutAttentionDeadlineAtMs?: number
  timeoutAttentionNotificationDeadlineAtMs?: number
  timeoutMs?: number
  finishedAt?: string
  result?: Readonly<SandboxCommandResult>
  error?: string
  historyCatalogIssue?: SandboxCommandTaskSnapshot['historyCatalogIssue']
}

// In-flight bytes only. The evidence file keeps its independently configured retention policy.
const OUTPUT_WRITE_HIGH_WATER_MARK = 64 * 1024
const MIN_TIMEOUT_ATTENTION_BUDGET_MS = 30_000
const MAX_TIMEOUT_ATTENTION_LEAD_MS = 60_000
const MIN_TIMEOUT_ATTENTION_LEAD_MS = 5_000
const LEGACY_SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION = 2 as const
const SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION = 3 as const
const TASK_MANIFEST_SUFFIX = '.task.json'
const DAY_MS = 24 * 60 * 60 * 1_000
const TERMINAL_HISTORY_RETENTION_MS = 14 * DAY_MS
const TERMINAL_HISTORY_MIN_KEEP = 100
const ORPHANED_HISTORY_RETENTION_MS = 30 * DAY_MS
const ORPHANED_HISTORY_MAX_KEEP = 100
let defaultOutputDecodingGuard: RuntimeLocaleGuardSnapshot | undefined

function getDefaultOutputDecodingGuard(): RuntimeLocaleGuardSnapshot {
  defaultOutputDecodingGuard ??= createRuntimeProcessLocaleGuard({
    platform: process.platform,
    shellKind: 'unknown',
    applyUtf8EnvironmentOverrides: false,
  }).snapshot
  return defaultOutputDecodingGuard
}

export type SandboxCommandTaskHistoryStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'killed'
  | 'orphaned_unconfirmed'

interface PersistedSandboxCommandTaskManifest {
  readonly schemaVersion:
    | typeof LEGACY_SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
    | typeof SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
  readonly taskId: string
  readonly status: SandboxCommandTaskHistoryStatus
  readonly createdAt: string
  readonly description: string | null
  // Legacy schema-v2 readback fields follow. The current writer omits them so
  // this unsigned catalog cannot look like terminal or sandbox authority.
  readonly finishedAt?: string
  readonly timeoutMs?: number
  readonly exitCode?: number | null
  readonly terminationReason?: SandboxCommandTerminationReason
  readonly error?: string
  readonly reasonCode?: string
  readonly message?: string
  readonly targetProcessSpawnState?: 'started' | 'unknown'
  readonly targetProcessFinalStateKnown?: boolean
  readonly outputBytes: number
  readonly producedOutputBytes: number
  readonly outputTruncated: boolean
  readonly sandboxEvidence?: RuntimeCommandSandboxEvidence
}

type CurrentSandboxCommandTaskManifest = Pick<
  PersistedSandboxCommandTaskManifest,
  | 'schemaVersion'
  | 'taskId'
  | 'status'
  | 'createdAt'
  | 'description'
  | 'outputBytes'
  | 'producedOutputBytes'
  | 'outputTruncated'
>

export interface RecoveredSandboxCommandTask {
  readonly snapshot: Readonly<SandboxCommandTaskSnapshot>
  readonly outputPath: string
}

export interface SandboxCommandTaskHistoryEntry {
  readonly taskId: string
  readonly status: SandboxCommandTaskHistoryStatus
  readonly createdAt: string
  readonly finishedAt?: string
}

export interface SandboxCommandTaskHistoryListResult {
  readonly scannedManifestCount: number
  readonly invalidManifestCount: number
  readonly entries: readonly Readonly<SandboxCommandTaskHistoryEntry>[]
}

export type SandboxCommandTaskHistoryDeleteMode =
  | 'terminal_only'
  | 'confirmed_orphaned_backgrounded'
  | 'orphaned_unconfirmed'

export type SandboxCommandTaskHistoryDeleteResult =
  | Readonly<{ status: 'deleted' }>
  | Readonly<{ status: 'not_found' }>
  | Readonly<{
      status: 'retained'
      reasonCode: 'invalid_manifest' | 'status_not_allowed'
    }>
  | Readonly<{
      status: 'failed'
      reasonCode: 'invalid_task_id' | 'output_delete_failed'
    }>
  | Readonly<{
      status: 'partial'
      reasonCode: 'manifest_delete_failed'
    }>

export interface SandboxCommandTaskHistoryPruneOptions {
  readonly now?: () => Date
  /**
   * A persisted `backgrounded` manifest can still belong to a live process in
   * the current Host. Callers may opt into orphan retention only before any
   * live owner for this output scope has been created.
   */
  readonly backgroundedOwnership?: 'unknown' | 'confirmed_no_live_owner'
}

export interface SandboxCommandTaskHistoryPruneResult {
  readonly scannedManifestCount: number
  readonly validManifestCount: number
  readonly invalidManifestCount: number
  readonly retainedByPolicyCount: number
  readonly deleteAttemptCount: number
  readonly deletedCount: number
  readonly partialCount: number
  readonly failedCount: number
  readonly missingCount: number
}

interface ValidatedSandboxCommandTaskHistoryEntry {
  readonly manifest: PersistedSandboxCommandTaskManifest
  readonly manifestPath: string
  readonly outputPath: string
}

type ValidatedSandboxCommandTaskHistoryRead =
  | Readonly<{
      status: 'valid'
      entry: ValidatedSandboxCommandTaskHistoryEntry
    }>
  | Readonly<{ status: 'missing' }>
  | Readonly<{ status: 'invalid' }>

function normalizeFileLimit(value: number | undefined) {
  if (value === undefined) return undefined
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('sandbox_command_task_invalid_output_limit')
  }
  return Math.floor(value)
}

function taskIdIsSafe(taskId: string) {
  return /^[a-zA-Z0-9_-]+$/.test(taskId)
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isSandboxCommandTerminationReason(value: unknown): value is SandboxCommandTerminationReason {
  return value === 'timeout'
    || value === 'aborted'
    || value === 'cancelled'
    || value === 'output_limit'
    || value === 'host_shutdown'
}

function taskManifestPath(outputDirectory: string, taskId: string) {
  return path.resolve(outputDirectory, `${taskId}${TASK_MANIFEST_SUFFIX}`)
}

function taskOutputPath(outputDirectory: string, taskId: string) {
  return path.resolve(outputDirectory, `${taskId}.log`)
}

const TASK_OUTPUT_READ_CHUNK_BYTES = 64 * 1024

async function readDecodedTaskOutputWindow(
  outputPath: string,
  afterOffset: number,
  maxBytes: number | undefined,
  terminalAtEnd: boolean,
) {
  const descriptor = await open(outputPath, 'r')
  try {
    const stats = await descriptor.stat()
    const totalBytes = Math.max(0, stats.size)
    const offset = Math.min(afterOffset, totalBytes)
    const endOffset = maxBytes === undefined
      ? totalBytes
      : Math.min(totalBytes, offset + maxBytes)

    const consumeRange = async (
      start: number,
      end: number,
      consume: (chunk: Uint8Array) => void,
    ) => {
      if (end <= start) return start
      const buffer = Buffer.allocUnsafe(Math.min(TASK_OUTPUT_READ_CHUNK_BYTES, end - start))
      let position = start
      while (position < end) {
        const requested = Math.min(buffer.length, end - position)
        const result = await descriptor.read(buffer, 0, requested, position)
        if (result.bytesRead === 0) break
        consume(buffer.subarray(0, result.bytesRead))
        position += result.bytesRead
      }
      return position
    }

    // Determine the encoding from the complete consumed evidence without
    // retaining the whole prefix as one Buffer/string. Fallback detection is
    // chunk-sensitive, so the second pass below decodes the exact same bytes
    // with the selected encoding before applying the streaming terminal scrub.
    const outputDecodingGuard = getDefaultOutputDecodingGuard()
    const detector = createRuntimeOutputDecoder(outputDecodingGuard)
    const detectedEndOffset = await consumeRange(0, endOffset, (chunk) => {
      detector.decode(chunk)
    })
    const terminal = terminalAtEnd && detectedEndOffset === totalBytes
    if (terminal) detector.flush()
    const outputEncoding = Object.freeze(detector.summary())

    const decoder = createRuntimeOutputDecoder(outputDecodingGuard, {
      primaryEncoding: outputEncoding.currentEncoding,
    })
    const terminalTextSanitizer = new RuntimeCommandTerminalTextSanitizer()
    const availableOffset = Math.min(offset, detectedEndOffset)
    await consumeRange(0, availableOffset, (chunk) => {
      terminalTextSanitizer.append(decoder.decode(chunk))
    })
    const dataChunks: string[] = []
    const availableEndOffset = await consumeRange(availableOffset, detectedEndOffset, (chunk) => {
      const text = terminalTextSanitizer.append(decoder.decode(chunk))
      if (text) dataChunks.push(text)
    })
    if (terminal) {
      const text = terminalTextSanitizer.append(decoder.flush())
      if (text) dataChunks.push(text)
    }

    return Object.freeze({
      data: dataChunks.join(''),
      outputEncoding,
      endOffset: availableEndOffset,
      totalBytes,
    })
  } finally {
    await descriptor.close()
  }
}

function isSandboxCommandReasonCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_.-]{2,127}$/.test(value)
}

function isSandboxCommandMessage(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4_096 && !value.includes('\0')
}

function readPersistedManifest(value: unknown): PersistedSandboxCommandTaskManifest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const schemaVersion = record.schemaVersion
  const taskId = typeof record.taskId === 'string' ? record.taskId : ''
  const status = record.status
  const optionalKeys = [
    'finishedAt',
    'timeoutMs',
    'exitCode',
    'terminationReason',
    'error',
    'reasonCode',
    'message',
    'targetProcessSpawnState',
    'targetProcessFinalStateKnown',
    'sandboxEvidence',
  ].filter((key) => hasOwn(record, key))
  const allowedKeys = new Set([
    'schemaVersion',
    'taskId',
    'status',
    'createdAt',
    ...(schemaVersion === SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
      ? ['description']
      : []),
    'outputBytes',
    'producedOutputBytes',
    'outputTruncated',
    ...optionalKeys,
  ])
  if (
    !hasExactKeys(record, allowedKeys)
    || (schemaVersion !== LEGACY_SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
      && schemaVersion !== SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION)
    || !taskIdIsSafe(taskId)
    || (status !== 'running'
      && status !== 'backgrounded'
      && status !== 'completed'
      && status !== 'killed'
      && status !== 'orphaned_unconfirmed')
    || (status === 'running'
      && schemaVersion !== SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION)
    || !isIsoTimestamp(record.createdAt)
    || (schemaVersion === SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
      && record.description !== null
      && !isShellCommandDescription(record.description))
    || (hasOwn(record, 'finishedAt') && !isIsoTimestamp(record.finishedAt))
    || (hasOwn(record, 'timeoutMs') && !isNonNegativeSafeInteger(record.timeoutMs))
    || (hasOwn(record, 'exitCode')
      && record.exitCode !== null
      && !(typeof record.exitCode === 'number' && Number.isSafeInteger(record.exitCode)))
    || (hasOwn(record, 'terminationReason')
      && !isSandboxCommandTerminationReason(record.terminationReason))
    || (hasOwn(record, 'error') && typeof record.error !== 'string')
    || (hasOwn(record, 'reasonCode') && !isSandboxCommandReasonCode(record.reasonCode))
    || (hasOwn(record, 'message') && !isSandboxCommandMessage(record.message))
    || (hasOwn(record, 'targetProcessSpawnState')
      && record.targetProcessSpawnState !== 'started'
      && record.targetProcessSpawnState !== 'unknown')
    || (hasOwn(record, 'targetProcessFinalStateKnown')
      && typeof record.targetProcessFinalStateKnown !== 'boolean')
    || (status === 'orphaned_unconfirmed' && (
      (hasOwn(record, 'targetProcessFinalStateKnown')
        && record.targetProcessFinalStateKnown !== false)
      || (hasOwn(record, 'exitCode') && record.exitCode !== null)
      || hasOwn(record, 'terminationReason')
    ))
    || (status !== 'orphaned_unconfirmed' && record.targetProcessFinalStateKnown === false)
    || !isNonNegativeSafeInteger(record.outputBytes)
    || !isNonNegativeSafeInteger(record.producedOutputBytes)
    || typeof record.outputTruncated !== 'boolean'
  ) {
    return null
  }
  let sandboxEvidence: RuntimeCommandSandboxEvidence | undefined
  if (hasOwn(record, 'sandboxEvidence')) {
    try {
      sandboxEvidence = validateRuntimeCommandSandboxEvidence(record.sandboxEvidence)
    } catch {
      return null
    }
  }
  return Object.freeze({
    schemaVersion,
    taskId,
    status,
    createdAt: record.createdAt as string,
    description: schemaVersion === SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION
      ? record.description as string | null
      : null,
    ...(hasOwn(record, 'finishedAt') ? { finishedAt: record.finishedAt as string } : {}),
    ...(hasOwn(record, 'timeoutMs') ? { timeoutMs: record.timeoutMs as number } : {}),
    ...(hasOwn(record, 'exitCode') ? { exitCode: record.exitCode as number | null } : {}),
    ...(hasOwn(record, 'terminationReason')
      ? { terminationReason: record.terminationReason as SandboxCommandTerminationReason }
      : {}),
    ...(hasOwn(record, 'error') ? { error: record.error as string } : {}),
    ...(hasOwn(record, 'reasonCode') ? { reasonCode: record.reasonCode as string } : {}),
    ...(hasOwn(record, 'message') ? { message: record.message as string } : {}),
    ...(hasOwn(record, 'targetProcessSpawnState')
      ? { targetProcessSpawnState: record.targetProcessSpawnState as 'started' | 'unknown' }
      : {}),
    ...(hasOwn(record, 'targetProcessFinalStateKnown')
      ? { targetProcessFinalStateKnown: record.targetProcessFinalStateKnown as boolean }
      : {}),
    outputBytes: record.outputBytes as number,
    producedOutputBytes: record.producedOutputBytes as number,
    outputTruncated: record.outputTruncated as boolean,
    ...(sandboxEvidence ? { sandboxEvidence } : {}),
  })
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function hasExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  const keys = Object.keys(value)
  return keys.length === allowed.size && keys.every((key) => allowed.has(key))
}

function isMissingFileError(error: unknown) {
  return Boolean(error)
    && typeof error === 'object'
    && (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function readValidatedSandboxCommandTaskHistoryEntry(
  directory: string,
  name: string,
): ValidatedSandboxCommandTaskHistoryRead {
  if (!name.endsWith(TASK_MANIFEST_SUFFIX)) {
    return Object.freeze({ status: 'invalid' })
  }
  const manifestPath = path.resolve(directory, name)
  if (path.dirname(manifestPath) !== directory) {
    return Object.freeze({ status: 'invalid' })
  }
  let value: unknown
  try {
    value = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return Object.freeze({ status: isMissingFileError(error) ? 'missing' : 'invalid' })
  }
  const manifest = readPersistedManifest(value)
  if (!manifest || name !== `${manifest.taskId}${TASK_MANIFEST_SUFFIX}`) {
    return Object.freeze({ status: 'invalid' })
  }
  const outputPath = taskOutputPath(directory, manifest.taskId)
  if (path.dirname(outputPath) !== directory) {
    return Object.freeze({ status: 'invalid' })
  }
  return Object.freeze({
    status: 'valid',
    entry: Object.freeze({
      manifest,
      manifestPath,
      outputPath,
    }),
  })
}

function historyTimestamp(entry: Readonly<SandboxCommandTaskHistoryEntry>) {
  return Date.parse(entry.finishedAt ?? entry.createdAt)
}

function compareHistoryTimestampDescTaskIdAsc(
  left: Readonly<SandboxCommandTaskHistoryEntry>,
  right: Readonly<SandboxCommandTaskHistoryEntry>,
) {
  const leftTimestamp = historyTimestamp(left)
  const rightTimestamp = historyTimestamp(right)
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp > rightTimestamp ? -1 : 1
  }
  return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0
}

export function listValidatedSandboxCommandTaskHistory(
  outputDirectory: string,
): Readonly<SandboxCommandTaskHistoryListResult> {
  const directory = path.resolve(outputDirectory)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return Object.freeze({
      scannedManifestCount: 0,
      invalidManifestCount: 0,
      entries: Object.freeze([]),
    })
  }
  let scannedManifestCount = 0
  let invalidManifestCount = 0
  const entries: Readonly<SandboxCommandTaskHistoryEntry>[] = []
  for (const name of names) {
    if (!name.endsWith(TASK_MANIFEST_SUFFIX)) continue
    scannedManifestCount += 1
    const read = readValidatedSandboxCommandTaskHistoryEntry(directory, name)
    if (read.status !== 'valid') {
      invalidManifestCount += 1
      continue
    }
    const { manifest } = read.entry
    entries.push(Object.freeze({
      taskId: manifest.taskId,
      status: manifest.status,
      createdAt: manifest.createdAt,
      ...(manifest.finishedAt ? { finishedAt: manifest.finishedAt } : {}),
    }))
  }
  return Object.freeze({
    scannedManifestCount,
    invalidManifestCount,
    entries: Object.freeze(entries.sort(compareHistoryTimestampDescTaskIdAsc)),
  })
}

async function deleteFileIfPresent(filePath: string) {
  try {
    await unlink(filePath)
    return 'deleted' as const
  } catch (error) {
    return isMissingFileError(error) ? 'missing' as const : 'failed' as const
  }
}

export async function deleteSandboxCommandTaskHistoryEntry(
  outputDirectory: string,
  taskId: string,
  mode: SandboxCommandTaskHistoryDeleteMode,
): Promise<Readonly<SandboxCommandTaskHistoryDeleteResult>> {
  if (!taskIdIsSafe(taskId)) {
    return Object.freeze({
      status: 'failed',
      reasonCode: 'invalid_task_id',
    })
  }
  const directory = path.resolve(outputDirectory)
  const name = `${taskId}${TASK_MANIFEST_SUFFIX}`
  const read = readValidatedSandboxCommandTaskHistoryEntry(directory, name)
  if (read.status === 'missing') {
    return Object.freeze({ status: 'not_found' })
  }
  if (read.status === 'invalid') {
    return Object.freeze({
      status: 'retained',
      reasonCode: 'invalid_manifest',
    })
  }
  const { manifest, manifestPath, outputPath } = read.entry
  const statusAllowed = (
    mode === 'terminal_only'
    && (manifest.status === 'completed' || manifest.status === 'killed')
  ) || (
    mode === 'confirmed_orphaned_backgrounded'
    && (manifest.status === 'running' || manifest.status === 'backgrounded')
  ) || (
    mode === 'orphaned_unconfirmed'
    && manifest.status === 'orphaned_unconfirmed'
  )
  if (!statusAllowed) {
    return Object.freeze({
      status: 'retained',
      reasonCode: 'status_not_allowed',
    })
  }
  const outputDelete = await deleteFileIfPresent(outputPath)
  if (outputDelete === 'failed') {
    return Object.freeze({
      status: 'failed',
      reasonCode: 'output_delete_failed',
    })
  }
  const manifestDelete = await deleteFileIfPresent(manifestPath)
  if (manifestDelete === 'failed') {
    return Object.freeze({
      status: 'partial',
      reasonCode: 'manifest_delete_failed',
    })
  }
  return Object.freeze({ status: 'deleted' })
}

export async function pruneSandboxCommandTaskHistory(
  outputDirectory: string,
  options: Readonly<SandboxCommandTaskHistoryPruneOptions> = {},
): Promise<Readonly<SandboxCommandTaskHistoryPruneResult>> {
  const now = (options.now ?? (() => new Date()))().getTime()
  if (!Number.isFinite(now)) {
    throw new Error('sandbox_command_task_history_invalid_now')
  }
  const listed = listValidatedSandboxCommandTaskHistory(outputDirectory)
  const deleteModes = new Map<string, SandboxCommandTaskHistoryDeleteMode>()
  const terminal = listed.entries
    .filter((entry) => entry.status === 'completed' || entry.status === 'killed')
    .filter((entry) => historyTimestamp(entry) <= now)
    .sort(compareHistoryTimestampDescTaskIdAsc)
  for (let index = 0; index < terminal.length; index += 1) {
    const entry = terminal[index]!
    if (
      historyTimestamp(entry) < now - TERMINAL_HISTORY_RETENTION_MS
      && index >= TERMINAL_HISTORY_MIN_KEEP
    ) {
      deleteModes.set(entry.taskId, 'terminal_only')
    }
  }
  if (options.backgroundedOwnership === 'confirmed_no_live_owner') {
    const backgrounded = listed.entries
      .filter((entry) => entry.status === 'running' || entry.status === 'backgrounded')
      .filter((entry) => Date.parse(entry.createdAt) <= now)
      .sort((left, right) => {
        const leftTimestamp = Date.parse(left.createdAt)
        const rightTimestamp = Date.parse(right.createdAt)
        if (leftTimestamp !== rightTimestamp) {
          return leftTimestamp > rightTimestamp ? -1 : 1
        }
        return left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0
      })
    for (let index = 0; index < backgrounded.length; index += 1) {
      const entry = backgrounded[index]!
      if (
        Date.parse(entry.createdAt) < now - ORPHANED_HISTORY_RETENTION_MS
        || index >= ORPHANED_HISTORY_MAX_KEEP
      ) {
        deleteModes.set(entry.taskId, 'confirmed_orphaned_backgrounded')
      }
    }
  }

  const orphaned = listed.entries
    .filter((entry) => entry.status === 'orphaned_unconfirmed')
    .filter((entry) => historyTimestamp(entry) <= now)
    .sort(compareHistoryTimestampDescTaskIdAsc)
  for (let index = 0; index < orphaned.length; index += 1) {
    const entry = orphaned[index]!
    if (
      historyTimestamp(entry) < now - ORPHANED_HISTORY_RETENTION_MS
      || index >= ORPHANED_HISTORY_MAX_KEEP
    ) {
      deleteModes.set(entry.taskId, 'orphaned_unconfirmed')
    }
  }

  let deletedCount = 0
  let partialCount = 0
  let failedCount = 0
  let missingCount = 0
  for (const [taskId, mode] of deleteModes) {
    const result = await deleteSandboxCommandTaskHistoryEntry(outputDirectory, taskId, mode)
    if (result.status === 'deleted') {
      deletedCount += 1
    } else if (result.status === 'partial') {
      partialCount += 1
    } else if (result.status === 'not_found') {
      missingCount += 1
    } else {
      failedCount += 1
    }
  }
  return Object.freeze({
    scannedManifestCount: listed.scannedManifestCount,
    validManifestCount: listed.entries.length,
    invalidManifestCount: listed.invalidManifestCount,
    retainedByPolicyCount: listed.entries.length - deleteModes.size,
    deleteAttemptCount: deleteModes.size,
    deletedCount,
    partialCount,
    failedCount,
    missingCount,
  })
}

function recoverSandboxCommandTaskFromManifest(
  directory: string,
  name: string,
): Readonly<RecoveredSandboxCommandTask> | null {
  if (!name.endsWith(TASK_MANIFEST_SUFFIX)) return null
  try {
    const read = readValidatedSandboxCommandTaskHistoryEntry(directory, name)
    if (read.status !== 'valid') return null
    const { manifest, outputPath } = read.entry
    const persistedOutputBytes = statSync(outputPath).size
    const localEvidenceTruncated = manifest.outputTruncated
      || manifest.producedOutputBytes > persistedOutputBytes
    // This sidecar is an output/history catalog, not a terminal authority.
    // It is ordinary JSON and does not carry the broker receipt HMAC or its
    // Host-only verification credential. A later Main process must therefore
    // never revive status, exit code, target state, or Sandbox evidence from
    // it. RuntimeCommandBrokerClient is the only boundary that accepts an
    // exact authenticated terminal receipt; without that proof restart
    // recovery is conservatively unknown and non-replayable.
    return Object.freeze({
      outputPath,
      snapshot: Object.freeze({
        taskId: manifest.taskId,
        status: 'orphaned_unconfirmed',
        createdAt: manifest.createdAt,
        ...(manifest.description ? { description: manifest.description } : {}),
        ...(manifest.timeoutMs !== undefined ? { timeoutMs: manifest.timeoutMs } : {}),
        outputBytes: persistedOutputBytes,
        producedOutputBytes: Math.max(manifest.producedOutputBytes, persistedOutputBytes),
        localEvidenceTruncated,
        outputTruncated: localEvidenceTruncated,
        reasonCode: 'sandbox_command_task_host_restarted',
        message: 'The previous Host task catalog is not an authenticated terminal receipt. The command outcome is unknown and it will not be replayed automatically.',
        targetProcessSpawnState: 'unknown',
        targetProcessFinalStateKnown: false,
      }),
    })
  } catch {
    // A corrupt or half-written manifest is ignored instead of reviving an
    // untrusted task identity.
    return null
  }
}

export function readRecoveredSandboxCommandTasks(
  outputDirectory: string,
): readonly Readonly<RecoveredSandboxCommandTask>[] {
  const directory = path.resolve(outputDirectory)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return Object.freeze([])
  }
  const tasks: Readonly<RecoveredSandboxCommandTask>[] = []
  for (const name of names) {
    const task = recoverSandboxCommandTaskFromManifest(directory, name)
    if (task) tasks.push(task)
  }
  return Object.freeze(tasks.sort((left, right) =>
    right.snapshot.createdAt.localeCompare(left.snapshot.createdAt)))
}

/**
 * A manifest is stored under its own task id, and the validated read rejects any
 * file whose recorded id disagrees with its name. That invariant lets a caller
 * that already knows the id open one file instead of scanning and parsing the
 * whole scope directory, which matters because output paging asks per task.
 */
export function readRecoveredSandboxCommandTask(
  outputDirectory: string,
  taskId: string,
): Readonly<RecoveredSandboxCommandTask> | null {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(taskId)) return null
  return recoverSandboxCommandTaskFromManifest(
    path.resolve(outputDirectory),
    `${taskId}${TASK_MANIFEST_SUFFIX}`,
  )
}

export async function readRecoveredSandboxCommandTaskOutput(
  task: Readonly<RecoveredSandboxCommandTask>,
  afterOffset = 0,
  maxBytes?: number,
): Promise<Readonly<SandboxCommandTaskOutput>> {
  if (!Number.isSafeInteger(afterOffset) || afterOffset < 0) {
    throw new Error('sandbox_command_task_invalid_output_offset')
  }
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error('sandbox_command_task_invalid_output_limit')
  }
  const window = await readDecodedTaskOutputWindow(
    task.outputPath,
    afterOffset,
    maxBytes,
    true,
  )
  return Object.freeze({
    taskId: task.snapshot.taskId,
    status: task.snapshot.status,
    data: window.data,
    nextOffset: window.endOffset,
    totalBytes: window.totalBytes,
    producedOutputBytes: task.snapshot.producedOutputBytes ?? window.totalBytes,
    localEvidenceTruncated: task.snapshot.localEvidenceTruncated === true,
    outputEncoding: window.outputEncoding,
  })
}

function lostSnapshot(taskId: string): Readonly<SandboxCommandTaskSnapshot> {
  return Object.freeze({ taskId, status: 'lost', createdAt: '' })
}

function waitDelay(timeoutMs: number) {
  return new Promise<'timeout'>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs))
    timer.unref?.()
  })
}

function resolveTargetStartedAtMs(
  execution: Readonly<SandboxCommandExecution>,
  lifecycle: Readonly<ShellCommandLifecycleBinding>,
): number {
  if (execution.timeoutAuthority !== 'backend') return Date.now()

  const effectiveForegroundTimeoutMs = resolveShellCommandEffectiveForegroundTimeoutMs(lifecycle)
  const foregroundDeadlineAtMs = execution.foregroundDeadlineAtMs
  const hardSafetyDeadlineAtMs = execution.hardSafetyDeadlineAtMs
  if (
    !Number.isSafeInteger(foregroundDeadlineAtMs)
    || !Number.isSafeInteger(hardSafetyDeadlineAtMs)
  ) {
    throw new Error('sandbox_command_authenticated_deadline_unavailable')
  }
  const targetStartedAtMs = foregroundDeadlineAtMs! - effectiveForegroundTimeoutMs
  if (
    !Number.isSafeInteger(targetStartedAtMs)
    || targetStartedAtMs <= 0
    || foregroundDeadlineAtMs! > hardSafetyDeadlineAtMs!
    || targetStartedAtMs + lifecycle.hardSafetyTimeoutMs !== hardSafetyDeadlineAtMs
  ) {
    throw new Error('sandbox_command_authenticated_deadline_mismatch')
  }
  return targetStartedAtMs
}

/**
 * Live process ownership and terminal authority remain process-local. The
 * sidecar beside the output log persists only the lifecycle category needed
 * for history retention plus bounded output accounting. A later Host never
 * treats that category as proof of the command's terminal outcome.
 */
export class SandboxCommandTaskManager {
  private readonly supervisor: SandboxCommandSupervisor
  private readonly outputDirectory: string
  private readonly maxOutputFileBytes: number | undefined
  private readonly createTaskId: () => string
  private readonly now: () => Date
  private readonly notify?: SandboxCommandTaskManagerOptions['notify']
  private readonly onTaskUpdate?: SandboxCommandTaskManagerOptions['onTaskUpdate']
  private readonly tasks = new Map<string, TaskRecord>()
  private readonly pendingStarts = new Set<Promise<Readonly<SandboxCommandTaskSnapshot>>>()
  private shutdownRequested = false

  constructor(options: Readonly<SandboxCommandTaskManagerOptions>) {
    this.supervisor = options.supervisor
    this.outputDirectory = path.resolve(options.outputDirectory)
    this.maxOutputFileBytes = normalizeFileLimit(options.maxOutputFileBytes)
    this.createTaskId = options.createTaskId ?? (() => `cmd_${randomUUID()}`)
    this.now = options.now ?? (() => new Date())
    this.notify = options.notify
    this.onTaskUpdate = options.onTaskUpdate
  }

  async start(
    input: Readonly<ShellCommandInput>,
    options: Readonly<SandboxCommandTaskStartOptions> = {},
  ): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    if (this.shutdownRequested) {
      throw new Error('sandbox_command_task_manager_shutting_down')
    }
    const pending = this.startOwned(input, options)
    this.pendingStarts.add(pending)
    try {
      return await pending
    } finally {
      this.pendingStarts.delete(pending)
    }
  }

  private async startOwned(
    input: Readonly<ShellCommandInput>,
    options: Readonly<SandboxCommandTaskStartOptions>,
  ): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const lifecycle = options.lifecycle === undefined
      ? undefined
      : normalizeShellCommandLifecycleBinding(options.lifecycle)
    if (options.lifecycle !== undefined && !lifecycle) {
      throw new Error('sandbox_command_task_lifecycle_invalid')
    }
    const taskId = this.createTaskId()
    if (!taskIdIsSafe(taskId) || this.tasks.has(taskId)) {
      throw new Error('sandbox_command_task_invalid_or_duplicate_id')
    }
    await mkdir(this.outputDirectory, { recursive: true })
    const outputPath = taskOutputPath(this.outputDirectory, taskId)
    if (path.dirname(outputPath) !== this.outputDirectory) {
      throw new Error('sandbox_command_task_output_path_escape')
    }
    const outputFile = await open(outputPath, 'wx')

    let outputBytes = 0
    let scheduledOutputBytes = 0
    let producedOutputBytes = 0
    let pendingChunks: Buffer[] = []
    let outputWrite = Promise.resolve()
    let outputError: Error | undefined

    const execution = await this.supervisor.start(input, {
      signal: options.signal,
      taskId,
      ...(lifecycle ? { lifecycleAuthority: 'task_manager' as const } : {}),
      onOutput: (event) => {
        producedOutputBytes += event.bytes.length
        if (outputError) return
        const available = this.maxOutputFileBytes === undefined
          ? event.bytes.length
          : Math.max(0, this.maxOutputFileBytes - scheduledOutputBytes)
        const persisted = event.bytes.subarray(0, available)
        scheduledOutputBytes += persisted.length
        if (persisted.length === 0) return
        if (pendingChunks.length === 0) {
          outputWrite = outputWrite.then(async () => {
            const chunks = pendingChunks
            pendingChunks = []
            if (outputError) return
            const batch = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
            await outputFile.writeFile(batch)
            outputBytes += batch.length
          }).catch((cause: unknown) => {
            outputError = new Error(`sandbox_command_task_output_write_failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
          })
        }
        pendingChunks.push(persisted)
        if (scheduledOutputBytes - outputBytes >= OUTPUT_WRITE_HIGH_WATER_MARK) return outputWrite
      },
    }).catch(async (error: unknown) => {
      await outputWrite
      await outputFile.close().catch(() => undefined)
      throw error
    })

    const record = {} as TaskRecord
    record.taskId = taskId
    record.description = lifecycle?.description ?? null
    record.lifecycle = lifecycle ?? undefined
    record.createdAt = this.now().toISOString()
    record.outputPath = outputPath
    record.execution = execution
    record.timeoutMs = execution.timeoutMs()
    record.flushOutput = async () => {
      await outputWrite
      return outputError
    }
    record.outputSize = () => outputBytes
    record.producedOutputSize = () => producedOutputBytes
    record.localEvidenceTruncated = () => outputError !== undefined || producedOutputBytes > scheduledOutputBytes
    record.status = 'running'
    record.manifestWrite = Promise.resolve()
    record.notificationRequested = false
    record.notificationSent = false
    record.backgroundedSignal = new Promise<void>((resolve) => {
      record.resolveBackgrounded = resolve
    })
    record.settled = execution.completion.then(
      async (result) => {
        await outputWrite
        await outputFile.close().catch((cause: unknown) => {
          outputError ??= new Error(`sandbox_command_task_output_close_failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
        })
        record.result = result
        record.status = result.status
        if (outputError) record.error = outputError.message
        record.finishedAt = this.now().toISOString()
        this.clearTimeoutAttention(record)
        this.clearBackgroundLeaseRenewal(record)
        this.persistManifest(record)
        this.publishTaskUpdate(record)
        await this.sendNotification(record)
      },
      async (error: unknown) => {
        try { await outputWrite } catch { /* retain the primary task error */ }
        await outputFile.close().catch(() => undefined)
        record.status = 'orphaned_unconfirmed'
        record.error = error instanceof Error ? error.message : String(error)
        record.finishedAt = this.now().toISOString()
        this.clearTimeoutAttention(record)
        this.clearBackgroundLeaseRenewal(record)
        this.persistManifest(record)
        this.publishTaskUpdate(record)
        await this.sendNotification(record)
      },
    )
    // A fast execution may settle before the caller starts observing it.
    void record.settled.catch(() => undefined)
    this.tasks.set(taskId, record)
    this.persistManifest(record)
    this.publishTaskUpdate(record)
    return this.snapshot(record)
  }

  async observeForeground(
    taskId: string,
    lifecycleValue: Readonly<ShellCommandLifecycleBinding>,
  ): Promise<SandboxCommandForegroundOutcome> {
    const lifecycle = normalizeShellCommandLifecycleBinding(lifecycleValue)
    if (!lifecycle) throw new Error('sandbox_command_task_lifecycle_invalid')
    const record = this.tasks.get(taskId)
    if (!record) {
      return Object.freeze({ kind: 'completed', task: lostSnapshot(taskId) })
    }
    if (!record.lifecycle || !sameShellCommandLifecycle(record.lifecycle, lifecycle)) {
      throw new Error('sandbox_command_task_lifecycle_binding_changed')
    }
    if (!this.isLive(record) || record.execution.status() !== 'running') {
      await record.settled
      return this.completedOutcome(record)
    }

    let targetStartedAtMs: number
    try {
      targetStartedAtMs = resolveTargetStartedAtMs(record.execution, lifecycle)
    } catch (error) {
      await record.execution.cancel('host_shutdown').catch(() => undefined)
      await record.settled.catch(() => undefined)
      throw error
    }

    if (lifecycle.runInBackground) {
      const task = await this.background(taskId, 'explicit', lifecycle.backgroundLeaseMs)
      return task.status === 'backgrounded'
        ? Object.freeze({ kind: 'backgrounded', task })
        : Object.freeze({ kind: 'completed', task })
    }

    const timers = new Set<NodeJS.Timeout>()
    const delayUntil = (
      deadlineAtMs: number,
      reason: SandboxCommandBackgroundReason | 'foreground_timeout',
    ) => new Promise<Readonly<{
      kind: 'trigger'
      reason: SandboxCommandBackgroundReason | 'foreground_timeout'
    }>>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        resolve(Object.freeze({ kind: 'trigger', reason }))
      }, Math.max(0, deadlineAtMs - Date.now()))
      timer.unref?.()
      timers.add(timer)
    })
    const terminal = record.settled.then(() => Object.freeze({ kind: 'terminal' as const }))
    try {
      if (!lifecycle.backgroundEnabled) {
        const winner = await Promise.race([
          terminal,
          delayUntil(
            targetStartedAtMs + lifecycle.foregroundTimeoutMs,
            'foreground_timeout',
          ),
        ])
        if (winner.kind === 'trigger' && this.isLive(record)) {
          await record.execution.cancel('timeout')
          await record.settled
        }
        return this.completedOutcome(record)
      }

      const backgrounded = record.backgroundedSignal.then(() =>
        Object.freeze({ kind: 'backgrounded' as const }))
      const transitions: Promise<Readonly<{
        kind: 'trigger'
        reason: SandboxCommandBackgroundReason | 'foreground_timeout'
      }>>[] = [delayUntil(
        targetStartedAtMs + lifecycle.foregroundTimeoutMs,
        'model_timeout',
      )]
      if (lifecycle.autoBackgroundAfterMs !== null) {
        transitions.push(delayUntil(
          targetStartedAtMs + lifecycle.autoBackgroundAfterMs,
          'automatic',
        ))
      }
      const winner = await Promise.race([terminal, backgrounded, ...transitions])
      if (winner.kind === 'terminal') return this.completedOutcome(record)
      if (winner.kind === 'backgrounded') {
        if (record.execution.status() !== 'running') {
          await record.settled
          return this.completedOutcome(record)
        }
        return Object.freeze({ kind: 'backgrounded', task: this.snapshot(record) })
      }
      if (winner.reason === 'foreground_timeout') {
        throw new Error('sandbox_command_task_lifecycle_invalid')
      }
      const task = await this.background(taskId, winner.reason, lifecycle.backgroundLeaseMs)
      return task.status === 'backgrounded'
        ? Object.freeze({ kind: 'backgrounded', task })
        : Object.freeze({ kind: 'completed', task })
    } finally {
      for (const timer of timers) clearTimeout(timer)
    }
  }

  async background(
    taskId: string,
    reason: SandboxCommandBackgroundReason = 'manual',
    backgroundLeaseMs?: number,
  ): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const record = this.tasks.get(taskId)
    if (!record) return lostSnapshot(taskId)
    if (!this.isLive(record) || record.execution.status() !== 'running') {
      await record.settled
      return this.snapshot(record)
    }
    if (record.status === 'backgrounded') return this.snapshot(record)
    if (record.lifecycle?.backgroundEnabled !== true) {
      throw new Error('sandbox_command_background_tasks_disabled')
    }
    if (record.backgroundPromise) return await record.backgroundPromise

    record.backgroundPromise = (async () => {
      try {
        const receipt = await record.execution.prepareBackgroundHandoffReceipt()
        if (
          !record.execution.commandId
          || receipt.commandId !== record.execution.commandId
        ) {
          throw new Error('sandbox_command_background_receipt_mismatch')
        }
        if (!this.isLive(record) || record.execution.status() !== 'running') {
          await record.settled
          return this.snapshot(record)
        }
        await record.execution.handoff(receipt)
        if (!this.isLive(record) || record.execution.status() !== 'running') {
          await record.settled
          return this.snapshot(record)
        }
        record.status = 'backgrounded'
        record.backgroundReason = reason
        record.notificationRequested = true
        const leaseMs = backgroundLeaseMs ?? record.lifecycle?.backgroundLeaseMs
        if (leaseMs !== undefined) {
          this.scheduleBackgroundLeaseRenewal(record, leaseMs)
        }
        this.scheduleTimeoutAttention(record)
        this.persistManifest(record)
        this.publishTaskUpdate(record)
        record.resolveBackgrounded()
        return this.snapshot(record)
      } catch (error) {
        if (!this.isLive(record) || record.execution.status() !== 'running') {
          await record.settled.catch(() => undefined)
          return this.snapshot(record)
        }
        this.clearBackgroundLeaseRenewal(record)
        try {
          await record.execution.cancel('cancelled')
        } finally {
          await record.settled
        }
        if (record.result?.status === 'completed') return this.snapshot(record)
        record.error ??= error instanceof Error ? error.message : String(error)
        throw error
      }
    })()
    return await record.backgroundPromise
  }

  status(taskId: string): Readonly<SandboxCommandTaskSnapshot> {
    const record = this.tasks.get(taskId)
    return record ? this.snapshot(record) : lostSnapshot(taskId)
  }

  list(): readonly Readonly<SandboxCommandTaskSnapshot>[] {
    return [...this.tasks.values()]
      .map((record) => this.snapshot(record))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  async output(
    taskId: string,
    afterOffset = 0,
    maxBytes?: number,
  ): Promise<Readonly<SandboxCommandTaskOutput>> {
    const record = this.tasks.get(taskId)
    if (!record) {
      return Object.freeze({ taskId, status: 'lost', data: '', nextOffset: 0, totalBytes: 0 })
    }
    if (!Number.isSafeInteger(afterOffset) || afterOffset < 0) {
      throw new Error('sandbox_command_task_invalid_output_offset')
    }
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new Error('sandbox_command_task_invalid_output_limit')
    }
    const outputError = await record.flushOutput()
    const window = await readDecodedTaskOutputWindow(
      record.outputPath,
      afterOffset,
      maxBytes,
      !this.isLive(record),
    )
    return Object.freeze({
      taskId,
      status: record.status,
      data: window.data,
      nextOffset: window.endOffset,
      totalBytes: window.totalBytes,
      producedOutputBytes: record.producedOutputSize(),
      localEvidenceTruncated: record.localEvidenceTruncated(),
      ...(outputError ? { outputError: outputError.message } : {}),
      outputEncoding: window.outputEncoding,
    })
  }

  async wait(taskId: string, timeoutMs?: number): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const record = this.tasks.get(taskId)
    if (!record) return lostSnapshot(taskId)
    if (!this.isLive(record)) {
      // A process can publish its terminal status a few microtasks before the
      // sidecar and completion notification are durable. Waiting on `settled`
      // keeps the returned terminal snapshot aligned with those side effects.
      await record.settled
      return this.snapshot(record)
    }
    if (timeoutMs === undefined) {
      await record.settled
    } else {
      await Promise.race([record.settled, waitDelay(timeoutMs)])
    }
    return this.snapshot(record)
  }

  async cancel(taskId: string): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const record = this.tasks.get(taskId)
    if (!record) return lostSnapshot(taskId)
    if (this.isLive(record)) {
      this.clearTimeoutAttention(record)
      await record.execution.cancel('cancelled')
      await record.settled
    }
    return this.snapshot(record)
  }

  async extendTimeout(
    taskId: string,
    input: Readonly<{
      additionalTimeoutMs?: number
      timeoutMs?: number
    }> = {},
  ): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const record = this.tasks.get(taskId)
    if (!record) return lostSnapshot(taskId)
    if (!this.isLive(record)) {
      throw new Error('sandbox_command_task_not_running')
    }
    if (record.execution.status() !== 'running') {
      await record.settled
      return this.snapshot(record)
    }
    if (record.lifecycle) {
      throw new Error('sandbox_command_timeout_extension_unavailable')
    }
    try {
      record.timeoutMs = await record.execution.extendTimeout(input)
    } catch (error) {
      if (record.execution.status() === 'running') throw error
      await record.settled
      return this.snapshot(record)
    }
    this.scheduleTimeoutAttention(record)
    return this.snapshot(record)
  }

  async input(taskId: string, data: string | Uint8Array) {
    const record = this.tasks.get(taskId)
    if (!record) throw new Error('sandbox_command_task_lost')
    if (!this.isLive(record)) throw new Error('sandbox_command_task_not_running')
    await record.execution.writeStdin(data)
  }

  async renewBackgroundLease(taskId: string): Promise<Readonly<SandboxCommandTaskSnapshot>> {
    const record = this.tasks.get(taskId)
    if (!record) return lostSnapshot(taskId)
    if (record.status !== 'backgrounded') {
      throw new Error('sandbox_command_task_not_backgrounded')
    }
    try {
      await record.execution.renewBackgroundLease()
    } catch (error) {
      if (record.execution.status() === 'running') throw error
    }
    if (record.execution.status() !== 'running') await record.settled
    return this.snapshot(record)
  }

  async shutdown() {
    this.shutdownRequested = true
    // A launch can be between native dispatch and TaskRecord publication.
    // Join that promotion before taking the cancellation snapshot so no Job
    // escapes merely because application shutdown raced `start()`.
    await Promise.allSettled([...this.pendingStarts])
    const records = [...this.tasks.values()]
    await Promise.allSettled(records.map(async (record) => {
      this.clearTimeoutAttention(record)
      try {
        if (this.isLive(record)) {
          await record.execution.cancel('host_shutdown')
        }
      } finally {
        await record.settled
        await record.manifestWrite
      }
    }))
  }

  /**
   * Stops this exact task owner before its durable history directory is
   * removed. Unlike application shutdown, cleanup cannot treat a rejected
   * cancellation or settlement as success: the caller must retain both the
   * database ownership rows and external evidence when final process state is
   * not known.
   */
  async quiesceForHistoryRemoval(): Promise<void> {
    this.shutdownRequested = true
    const pendingStarts = await Promise.allSettled([...this.pendingStarts])
    const records = [...this.tasks.values()]
    const settlements = await Promise.allSettled(records.map(async (record) => {
      this.clearTimeoutAttention(record)
      if (this.isLive(record)) {
        await record.execution.cancel('host_shutdown')
      }
      await record.settled
      await record.manifestWrite
      const snapshot = this.snapshot(record)
      if (
        snapshot.status === 'running'
        || snapshot.status === 'backgrounded'
        || snapshot.status === 'orphaned_unconfirmed'
        || snapshot.status === 'lost'
        || snapshot.targetProcessFinalStateKnown === false
      ) {
        throw new Error('sandbox_command_task_final_state_unconfirmed')
      }
    }))
    const failed = [...pendingStarts, ...settlements].find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (failed) throw failed.reason
  }

  private snapshot(record: TaskRecord): Readonly<SandboxCommandTaskSnapshot> {
    return Object.freeze({
      taskId: record.taskId,
      status: record.status,
      ...(record.description ? { description: record.description } : {}),
      createdAt: record.createdAt,
      ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
      ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
      ...(record.result ? { exitCode: record.result.exitCode } : {}),
      ...(record.result?.terminationReason
        ? { terminationReason: record.result.terminationReason }
        : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.historyCatalogIssue ? { historyCatalogIssue: record.historyCatalogIssue } : {}),
      ...(record.result?.factErrorCode ? { factErrorCode: record.result.factErrorCode } : {}),
      ...(record.result?.reasonCode ? { reasonCode: record.result.reasonCode } : {}),
      ...(record.result
        ? {
            targetProcessSpawnState: record.result.targetProcessSpawnState,
            targetProcessFinalStateKnown: record.result.targetProcessFinalStateKnown,
          }
        : {}),
      ...(record.result?.sandboxEvidence ?? record.execution.sandboxEvidence
        ? { sandboxEvidence: record.result?.sandboxEvidence ?? record.execution.sandboxEvidence }
        : {}),
      outputBytes: record.outputSize(),
      producedOutputBytes: record.result?.producedOutputBytes ?? record.producedOutputSize(),
      localEvidenceTruncated: record.localEvidenceTruncated(),
      outputTruncated: record.result?.outputTruncated === true
        || record.localEvidenceTruncated(),
      ...(record.result
        ? {
            stdoutPreview: record.result.stdout,
            stderrPreview: record.result.stderr,
            outputTailPreview: record.result.combinedOutput,
            stdoutPreviewTruncated: record.result.stdoutTruncated,
            stderrPreviewTruncated: record.result.stderrTruncated,
            outputTailPreviewTruncated: record.result.combinedOutputTruncated,
            outputEncoding: record.result.outputEncoding,
          }
        : {}),
    })
  }

  private publishTaskUpdate(record: TaskRecord) {
    if (!this.onTaskUpdate) return
    try {
      this.onTaskUpdate(this.snapshot(record))
    } catch {
      // Lifecycle projection is advisory; task ownership and persistence remain authoritative.
    }
  }

  private async sendNotification(record: TaskRecord) {
    if (!this.notify || !record.notificationRequested || record.notificationSent) return
    if (record.status === 'running' || record.status === 'backgrounded') return
    record.notificationSent = true
    try {
      await this.notify(Object.freeze({
        taskId: record.taskId,
        ...(record.description ? { description: record.description } : {}),
        status: record.status,
        exitCode: record.result?.exitCode ?? null,
        ...(record.result?.terminationReason
          ? { terminationReason: record.result.terminationReason }
          : {}),
        ...(record.result?.reasonCode ? { reasonCode: record.result.reasonCode } : {}),
      }))
    } catch {
      // Completion remains authoritative even when a best-effort notification fails.
    }
  }

  private clearTimeoutAttention(record: TaskRecord) {
    if (record.timeoutAttentionTimer) {
      clearTimeout(record.timeoutAttentionTimer)
      record.timeoutAttentionTimer = undefined
    }
    record.timeoutAttentionDeadlineAtMs = undefined
  }

  private scheduleTimeoutAttention(record: TaskRecord) {
    this.clearTimeoutAttention(record)
    if (
      !this.notify
      || !record.notificationRequested
      || record.status !== 'backgrounded'
      // Lifecycle-managed background ownership is governed by a renewable
      // lease plus the native hard safety ceiling. The model foreground timeout
      // is not a background deadline and must never drive this warning.
      || record.lifecycle !== undefined
      || record.timeoutMs === undefined
      || record.timeoutMs < MIN_TIMEOUT_ATTENTION_BUDGET_MS
    ) {
      return
    }
    const deadlineAtMs = Date.parse(record.createdAt) + record.timeoutMs
    if (record.timeoutAttentionNotificationDeadlineAtMs === deadlineAtMs) return
    const leadMs = Math.min(
      MAX_TIMEOUT_ATTENTION_LEAD_MS,
      Math.max(MIN_TIMEOUT_ATTENTION_LEAD_MS, Math.floor(record.timeoutMs * 0.2)),
    )
    const delayMs = Math.max(0, deadlineAtMs - leadMs - this.now().getTime())
    record.timeoutAttentionDeadlineAtMs = deadlineAtMs
    record.timeoutAttentionTimer = setTimeout(() => {
      record.timeoutAttentionTimer = undefined
      if (
        record.status !== 'backgrounded'
        || record.timeoutAttentionDeadlineAtMs !== deadlineAtMs
        || record.timeoutAttentionNotificationDeadlineAtMs === deadlineAtMs
      ) {
        return
      }
      record.timeoutAttentionNotificationDeadlineAtMs = deadlineAtMs
      const remainingMs = Math.max(0, deadlineAtMs - this.now().getTime())
      void Promise.resolve(this.notify!(Object.freeze({
        taskId: record.taskId,
        ...(record.description ? { description: record.description } : {}),
        status: 'wait_budget',
        exitCode: null,
        timeoutMs: record.timeoutMs!,
        remainingMs,
      }))).catch(() => undefined)
    }, delayMs)
    record.timeoutAttentionTimer.unref?.()
  }

  private persistManifest(record: TaskRecord) {
    const manifest: CurrentSandboxCommandTaskManifest = {
      schemaVersion: SANDBOX_COMMAND_TASK_MANIFEST_SCHEMA_VERSION,
      taskId: record.taskId,
      status: record.status,
      createdAt: record.createdAt,
      description: record.description,
      outputBytes: record.outputSize(),
      producedOutputBytes: record.result?.producedOutputBytes ?? record.producedOutputSize(),
      // This catalog describes the file, not the bounded in-memory preview.
      outputTruncated: record.localEvidenceTruncated(),
    }
    const manifestPath = taskManifestPath(this.outputDirectory, record.taskId)
    const temporaryPath = `${manifestPath}.tmp-${process.pid}-${randomUUID()}`
    // The output catalog is rebuildable and does not convey process ownership
    // or terminal authority. Serialize its writes without delaying the Job.
    record.manifestWrite = record.manifestWrite.then(async () => {
      let issue: TaskRecord['historyCatalogIssue']
      let created = false
      try {
        const temporary = await open(temporaryPath, 'wx')
        created = true
        try {
          await temporary.writeFile(`${JSON.stringify(manifest)}\n`, 'utf8')
        } finally {
          await temporary.close()
        }
        await rename(temporaryPath, manifestPath)
      } catch (error) {
        if (created) await unlink(temporaryPath).catch(() => undefined)
        issue = 'sandbox_command_task_history_catalog_unavailable'
        console.warn('[Command] Task history catalog unavailable', record.taskId, (error as NodeJS.ErrnoException | undefined)?.code)
      }
      if (record.historyCatalogIssue !== issue) {
        record.historyCatalogIssue = issue
        this.publishTaskUpdate(record)
      }
    })
  }

  private completedOutcome(record: TaskRecord): SandboxCommandForegroundOutcome {
    return Object.freeze({ kind: 'completed', task: this.snapshot(record) })
  }

  private isLive(record: TaskRecord): boolean {
    return record.status === 'running' || record.status === 'backgrounded'
  }

  private clearBackgroundLeaseRenewal(record: TaskRecord) {
    if (!record.backgroundLeaseTimer) return
    clearTimeout(record.backgroundLeaseTimer)
    record.backgroundLeaseTimer = undefined
  }

  private scheduleBackgroundLeaseRenewal(record: TaskRecord, backgroundLeaseMs: number) {
    this.clearBackgroundLeaseRenewal(record)
    if (!Number.isSafeInteger(backgroundLeaseMs) || backgroundLeaseMs <= 0) {
      throw new Error('sandbox_command_background_lease_invalid')
    }
    const renewalDelayMs = Math.max(1, Math.floor(backgroundLeaseMs / 2))
    const renew = async () => {
      record.backgroundLeaseTimer = undefined
      if (record.status !== 'backgrounded' || record.execution.status() !== 'running') return
      try {
        await record.execution.renewBackgroundLease()
      } catch (error) {
        if (record.execution.status() !== 'running') return
        record.error = error instanceof Error ? error.message : String(error)
        if (this.isLive(record)) {
          try {
            await record.execution.cancel('cancelled')
          } finally {
            await record.settled.catch(() => undefined)
          }
        }
        return
      }
      if (record.status !== 'backgrounded' || record.execution.status() !== 'running') return
      record.backgroundLeaseTimer = setTimeout(() => {
        void renew()
      }, renewalDelayMs)
      record.backgroundLeaseTimer.unref?.()
    }
    record.backgroundLeaseTimer = setTimeout(() => {
      void renew()
    }, renewalDelayMs)
    record.backgroundLeaseTimer.unref?.()
  }
}

function sameShellCommandLifecycle(
  left: Readonly<ShellCommandLifecycleBinding>,
  right: Readonly<ShellCommandLifecycleBinding>,
) {
  return left.schemaVersion === right.schemaVersion
    && left.description === right.description
    && left.runInBackground === right.runInBackground
    && left.backgroundEnabled === right.backgroundEnabled
    && left.foregroundTimeoutMs === right.foregroundTimeoutMs
    && left.autoBackgroundAfterMs === right.autoBackgroundAfterMs
    && left.backgroundLeaseMs === right.backgroundLeaseMs
    && left.hardSafetyTimeoutMs === right.hardSafetyTimeoutMs
}

export function createSandboxCommandTaskManager(
  options: Readonly<SandboxCommandTaskManagerOptions>,
) {
  return new SandboxCommandTaskManager(options)
}
