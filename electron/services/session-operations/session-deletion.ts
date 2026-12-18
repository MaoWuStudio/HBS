// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { endAgentHookSession } from '../harness/hooks/agent-hook-runtime'
import { currentAgentTaskService } from '../harness/agents/agent-task-service'
import path from 'node:path'

import type { AbortProvisionalSessionInput, AbortProvisionalSessionResult } from '@shared/chat/provisionalSessionLifecycle'

import {
  PROVIDER_RUNTIME_STATE_KEY,
  PROVIDER_SESSION_STATE_KEY,
} from '@shared/providers/providerSessionStateMetadata'
import { RUNTIME_TURN_CHECKPOINT_METADATA_KEY } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import {
  deleteSession as deleteSessionFromDatabase,
  deleteSessions as deleteSessionsFromDatabase,
  getDb,
  type SessionDeletePreTransactionContext,
} from '../persistence/database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../persistence/database/harness-session-transcript-owner'
import {
  issueSessionCompleteDeletionAuthority,
  revokeSessionCompleteDeletionAuthority,
} from '../persistence/database/session-complete-deletion-authority'
import { revokeMainSessionRuntimeAuthority } from '../persistence/session-runtime-authority-lifecycle'
import {
  abortEmptyProvisionalSession,
  preflightAbortEmptyProvisionalSession,
} from '../persistence/database/provisional-session-lifecycle'
import * as providerNeutralCommandExecutor from '../tools/runtime-command/provider-neutral-command-executor'
import type { ProviderNeutralCommandSessionCleanupProof } from '../tools/runtime-command/provider-neutral-command-executor'
import {
  clearSessionExternalDerivedData,
  inspectSessionExternalDerivedDataCleanup,
  type SessionExternalDerivedDataCleanupTarget,
  type SessionRuntimeCommandReceiptIdentity,
} from './session-external-derived-data-lifecycle'
import {
  tryAcquireMainSessionOperation,
  type MainSessionOperationLease,
} from './main-session-operation-admission'
import { getDefaultLiveVoiceRecordingStore } from '../voice/live-voice-recording-store'

const DELETE_BIND_CHUNK_SIZE = 400
const MAX_SESSION_ID_CHARS = 512

const permanentDeletionListeners = new Set<(sessionIds: readonly string[]) => void>()

/** Published only after permanent deletion commits; a revoked runtime is not a deletion receipt. */
export function subscribeSessionPermanentDeletion(listener: (sessionIds: readonly string[]) => void): () => void {
  permanentDeletionListeners.add(listener)
  return () => { permanentDeletionListeners.delete(listener) }
}

function publishPermanentDeletion(sessionIds: readonly string[]): void {
  const deleted = Object.freeze([...sessionIds])
  void getDefaultLiveVoiceRecordingStore().deleteSessions(deleted).catch(() => {})
  for (const listener of permanentDeletionListeners) {
    try { listener(deleted) } catch (error) { console.warn('[Session] Failed to publish permanent deletion:', error) }
  }
}

type SessionMetadataRow = Readonly<{
  id: string
  metadata: string | null
}>

type RuntimeCommandIdentityRow = Readonly<{
  sessionId: string
  commandId: string
  executionId: string | null
}>

type MutableCleanupTarget = {
  sessionId: string
  workspaceRoots: Map<string, string>
  runtimeCommandEvidenceIds: Set<string>
  runtimeCommandReceipts: Map<string, SessionRuntimeCommandReceiptIdentity>
}

function normalizeSessionId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Session id is required.')
  const sessionId = value.trim()
  if (
    !sessionId
    || sessionId.length > MAX_SESSION_ID_CHARS
    || /[\0\r\n]/u.test(sessionId)
  ) {
    throw new Error('Session id is invalid.')
  }
  return sessionId
}

function normalizeSessionIds(values: readonly string[]): string[] {
  return [...new Set(values.map(normalizeSessionId))]
}

function collectDelegatedSessionTree(database: Database.Database, roots: readonly string[]): string[] {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_tasks'").get()) return [...roots]
  const rows = database.prepare('SELECT parent_session_id AS parentId, child_session_id AS childId FROM agent_tasks').all() as { parentId: string; childId: string }[]
  const selected = new Set(roots)
  for (let changed = true; changed;) {
    changed = false
    for (const row of rows) if (selected.has(row.parentId) && !selected.has(row.childId)) { selected.add(row.childId); changed = true }
  }
  return [...selected]
}

/** Holding the selected roots closes new delegation admission while live descendants settle. */
async function acquireCompleteDeletionTree(database: Database.Database, roots: readonly string[]) {
  const leases = [...acquireSessionHistoryMutationLeases(roots)]
  try {
    const before = collectDelegatedSessionTree(database, roots)
    if (before.length !== roots.length) {
      const agents = currentAgentTaskService()
      if (agents) await Promise.all(roots.map(sessionId => agents.revokeSession(sessionId)))
    }
    const sessionIds = collectDelegatedSessionTree(database, roots)
    leases.push(...acquireSessionHistoryMutationLeases(sessionIds.filter(id => !roots.includes(id))))
    return { sessionIds, leases }
  } catch (error) { releaseSessionHistoryMutationLeases(leases); throw error }
}

function acquireSessionHistoryMutationLeases(
  sessionIds: readonly string[],
): readonly MainSessionOperationLease[] {
  const leases: MainSessionOperationLease[] = []
  try {
    for (const sessionId of [...sessionIds].sort()) {
      const admission = tryAcquireMainSessionOperation({
        sessionId,
        owner: 'history_mutation',
      })
      if (!admission.ok) throw new Error('session_operation_in_progress')
      leases.push(admission.lease)
    }
    return Object.freeze(leases)
  } catch (error) {
    for (const lease of leases.reverse()) lease.release()
    throw error
  }
}

function releaseSessionHistoryMutationLeases(
  leases: readonly MainSessionOperationLease[],
): void {
  for (const lease of [...leases].reverse()) lease.release()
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

function assertTranscriptOwnersBeforeCompleteDeletion(
  database: Database.Database,
  sessionIds: readonly string[],
): void {
  const sessionExists = database.prepare('SELECT 1 AS present FROM sessions WHERE id = ?')
  for (const sessionId of sessionIds) {
    if (!sessionExists.get(sessionId)) continue
    const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
    if (owner === 'unassigned_v1') {
      assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
    }
  }
}

function revokeSessionRuntimeAuthoritiesForCompleteDeletion(
  sessionIds: readonly string[],
) {
  return Object.freeze(sessionIds.map((sessionId) => (
    revokeMainSessionRuntimeAuthority(sessionId, sessionIds.length === 1
      ? 'session_deleted'
      : 'sessions_deleted')
  )))
}

function tableHasRequiredColumns(
  database: Database.Database,
  tableName: string,
  requiredColumns: readonly string[],
): boolean {
  const table = database.prepare(`
    SELECT 1 AS present
    FROM sqlite_master
    WHERE type = 'table' AND name = ?
  `).get(tableName)
  if (!table) return false
  const columns = new Set(
    (database.pragma(`table_info("${tableName}")`) as Array<{ name: string }>)
      .map((column) => column.name),
  )
  for (const column of requiredColumns) {
    if (!columns.has(column)) {
      throw new Error(`Session deletion table ${tableName} is missing required column ${column}.`)
    }
  }
  return true
}

function loadSessionMetadataRows(
  database: Database.Database,
  sessionIds: readonly string[],
): SessionMetadataRow[] {
  const rows: SessionMetadataRow[] = []
  for (const sessionIdChunk of chunks(sessionIds)) {
    rows.push(...database.prepare(`
      SELECT id, metadata
      FROM sessions
      WHERE id IN (${placeholders(sessionIdChunk.length)})
    `).all(...sessionIdChunk) as SessionMetadataRow[])
  }
  return rows
}

function loadRuntimeCommandIdentityRows(
  database: Database.Database,
  sessionIds: readonly string[],
): RuntimeCommandIdentityRow[] {
  const aggregatesPresent = tableHasRequiredColumns(
    database,
    'runtime_command_aggregates',
    ['command_id', 'session_id'],
  )
  if (!aggregatesPresent) return []
  const executionControlPresent = tableHasRequiredColumns(
    database,
    'runtime_command_execution_control',
    ['command_id', 'execution_id'],
  )
  const rows: RuntimeCommandIdentityRow[] = []
  for (const sessionIdChunk of chunks(sessionIds)) {
    if (executionControlPresent) {
      rows.push(...database.prepare(`
        SELECT
          aggregate.session_id AS sessionId,
          aggregate.command_id AS commandId,
          control.execution_id AS executionId
        FROM runtime_command_aggregates AS aggregate
        LEFT JOIN runtime_command_execution_control AS control
          ON control.command_id = aggregate.command_id
        WHERE aggregate.session_id IN (${placeholders(sessionIdChunk.length)})
      `).all(...sessionIdChunk) as RuntimeCommandIdentityRow[])
    } else {
      rows.push(...database.prepare(`
        SELECT
          session_id AS sessionId,
          command_id AS commandId,
          NULL AS executionId
        FROM runtime_command_aggregates
        WHERE session_id IN (${placeholders(sessionIdChunk.length)})
      `).all(...sessionIdChunk) as RuntimeCommandIdentityRow[])
    }
  }
  return rows
}

function parseMetadata(row: SessionMetadataRow): Record<string, unknown> | null {
  if (row.metadata === null || row.metadata === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(row.metadata)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null
  }
  return parsed as Record<string, unknown>
}

function nestedRecord(
  record: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  const value = record?.[key]
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function hostPathKey(value: string): string {
  const normalized = path.normalize(value).replace(/[\\/]+$/u, '')
  return process.platform === 'win32'
    ? normalized.toLocaleLowerCase('en-US')
    : normalized
}

function addWorkspaceRoot(target: MutableCleanupTarget, value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) return
  const candidate = value.trim()
  if (
    !path.isAbsolute(candidate)
    || /[\u0000-\u001f\u007f]/u.test(candidate)
  ) {
    return
  }
  const workspaceRoot = path.resolve(candidate)
  target.workspaceRoots.set(hostPathKey(workspaceRoot), workspaceRoot)
}

function collectMetadataWorkspaceRoots(
  target: MutableCleanupTarget,
  metadata: Record<string, unknown> | null,
): void {
  if (!metadata) return
  for (const key of [
    'preferredProjectPath',
    'preferredWorkspacePath',
    'projectPath',
    'workspacePath',
  ]) {
    addWorkspaceRoot(target, metadata[key])
  }
  for (const record of [
    nestedRecord(metadata, PROVIDER_RUNTIME_STATE_KEY),
    nestedRecord(metadata, PROVIDER_SESSION_STATE_KEY),
    nestedRecord(metadata, RUNTIME_TURN_CHECKPOINT_METADATA_KEY),
    nestedRecord(metadata, 'workContext'),
  ]) {
    addWorkspaceRoot(target, record?.workspacePath)
    addWorkspaceRoot(target, record?.projectPath)
  }
}

/**
 * Snapshots the only identities that authorize database-external cleanup.
 * This must run while the session rows and runtime-command ownership rows are
 * still present; `messages` never participates in ownership recovery.
 */
export function collectSessionExternalDerivedDataCleanupTargets(
  database: Database.Database,
  inputSessionIds: readonly string[],
): readonly SessionExternalDerivedDataCleanupTarget[] {
  const sessionIds = normalizeSessionIds(inputSessionIds)
  if (sessionIds.length === 0) return Object.freeze([])
  const targets = new Map<string, MutableCleanupTarget>(sessionIds.map((sessionId) => [
    sessionId,
    {
      sessionId,
      workspaceRoots: new Map<string, string>(),
      runtimeCommandEvidenceIds: new Set<string>(),
      runtimeCommandReceipts: new Map<string, SessionRuntimeCommandReceiptIdentity>(),
    },
  ]))

  for (const row of loadSessionMetadataRows(database, sessionIds)) {
    const target = targets.get(row.id)
    if (!target) throw new Error(`Unexpected session metadata owner: ${row.id}`)
    collectMetadataWorkspaceRoots(target, parseMetadata(row))
  }

  for (const row of loadRuntimeCommandIdentityRows(database, sessionIds)) {
    const target = targets.get(row.sessionId)
    if (!target) throw new Error(`Unexpected Runtime Command session owner: ${row.sessionId}`)
    target.runtimeCommandEvidenceIds.add(row.commandId)
    if (row.executionId) {
      const receipt = Object.freeze({
        commandId: row.commandId,
        executionId: row.executionId,
      })
      target.runtimeCommandReceipts.set(`${row.commandId}\0${row.executionId}`, receipt)
    }
  }

  return Object.freeze([...targets.values()].map((target) => Object.freeze({
    sessionId: target.sessionId,
    workspaceRoots: Object.freeze([...target.workspaceRoots.values()]),
    runtimeCommandEvidenceIds: Object.freeze([...target.runtimeCommandEvidenceIds]),
    runtimeCommandReceipts: Object.freeze([...target.runtimeCommandReceipts.values()]),
  })))
}

function resolveReceiptBaseDir(
  targets: readonly SessionExternalDerivedDataCleanupTarget[],
): string | undefined {
  if (!targets.some((target) => (target.runtimeCommandReceipts?.length ?? 0) > 0)) {
    return undefined
  }
  const value = process.env.LOCALAPPDATA ?? process.env.APPDATA
  if (!value?.trim()) {
    throw new Error('Runtime Command receipt cleanup requires LOCALAPPDATA or APPDATA.')
  }
  return value.trim()
}

function mergeCleanupProofWorkspaceRoots(
  targets: readonly SessionExternalDerivedDataCleanupTarget[],
  proof: ProviderNeutralCommandSessionCleanupProof,
): readonly SessionExternalDerivedDataCleanupTarget[] {
  const rootsBySession = new Map(proof.targets.map((target) => [
    target.sessionId,
    target.workspaceRoots,
  ]))
  return Object.freeze(targets.map((target) => Object.freeze({
    ...target,
    workspaceRoots: Object.freeze([...new Map([
      ...(target.workspaceRoots ?? []),
      ...(rootsBySession.get(target.sessionId) ?? []),
    ].map((workspaceRoot) => {
      const resolved = path.resolve(workspaceRoot)
      const key = process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
      return [key, resolved] as const
    })).values()]),
  })))
}

function cleanupDatabaseOwnershipFingerprint(
  targets: readonly SessionExternalDerivedDataCleanupTarget[],
): string {
  const normalizePath = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  return JSON.stringify(targets.map((target) => ({
    sessionId: target.sessionId,
    workspaceRoots: [...(target.workspaceRoots ?? [])].map(normalizePath).sort(),
    runtimeCommandEvidenceIds: [...(target.runtimeCommandEvidenceIds ?? [])].sort(),
    runtimeCommandReceipts: [...(target.runtimeCommandReceipts ?? [])]
      .map((receipt) => `${receipt.commandId}\0${receipt.executionId}`)
      .sort(),
  })).sort((left, right) => left.sessionId.localeCompare(right.sessionId)))
}

async function prepareExternalDerivedDataBeforeDelete(
  database: Database.Database,
  sessionIds: readonly string[],
) {
  const initialTargets = collectSessionExternalDerivedDataCleanupTargets(database, sessionIds)
  const databaseOwnershipFingerprint = cleanupDatabaseOwnershipFingerprint(initialTargets)
  const proof = await providerNeutralCommandExecutor
    .quiesceProviderNeutralCommandSessionScopes(initialTargets)
  try {
    const targets = mergeCleanupProofWorkspaceRoots(initialTargets, proof)
    const appStorageBaseDir = resolveAppStorageBaseDir()
    const localAppDataDir = resolveReceiptBaseDir(targets)
    const input = {
      appStorageBaseDir,
      ...(localAppDataDir ? { localAppDataDir } : {}),
      targets,
    }

    // Plan every exact file mutation before touching either external state or
    // the SQLite session transaction. The destructive call repeats validation
    // and identity checks immediately before each mutation.
    inspectSessionExternalDerivedDataCleanup(input)
    return Object.freeze({ proof, input, databaseOwnershipFingerprint })
  } catch (error) {
    proof.release()
    throw error
  }
}

function createExternalDerivedDataBeforeDeleteCallback(
  preparation: Awaited<ReturnType<typeof prepareExternalDerivedDataBeforeDelete>>,
) {
  return (context: Readonly<SessionDeletePreTransactionContext>): void => {
    assertPreparedExternalCleanupOwnershipUnchanged(
      context.database,
      context.sessionIds,
      preparation,
    )
    clearSessionExternalDerivedData({
      ...preparation.input,
      commandOwnerCleanupProof: preparation.proof,
    })
  }
}

function assertPreparedExternalCleanupOwnershipUnchanged(
  database: Database.Database,
  sessionIds: readonly string[],
  preparation: Awaited<ReturnType<typeof prepareExternalDerivedDataBeforeDelete>>,
): void {
  const reloaded = collectSessionExternalDerivedDataCleanupTargets(database, sessionIds)
  if (
    cleanupDatabaseOwnershipFingerprint(reloaded)
    !== preparation.databaseOwnershipFingerprint
  ) {
    throw new Error('session_external_cleanup_ownership_changed')
  }
  const targets = mergeCleanupProofWorkspaceRoots(reloaded, preparation.proof)
  if (
    cleanupDatabaseOwnershipFingerprint(targets)
    !== cleanupDatabaseOwnershipFingerprint(preparation.input.targets)
  ) {
    throw new Error('session_external_cleanup_ownership_changed')
  }
}

/** Production session deletion, including exact Main-owned external files. */
export async function deleteSessionCompletely(sessionIdInput: string): Promise<void> {
  const sessionId = normalizeSessionId(sessionIdInput)
  const database = getDb()
  if (collectDelegatedSessionTree(database, [sessionId]).length > 1) {
    await deleteSessionsCompletely([sessionId])
    return
  }
  assertTranscriptOwnersBeforeCompleteDeletion(database, [sessionId])
  const leases = acquireSessionHistoryMutationLeases([sessionId])
  try {
    const runtimeAuthorityRevocations = revokeSessionRuntimeAuthoritiesForCompleteDeletion([
      sessionId,
    ])
    const completeDeletionAuthority = issueSessionCompleteDeletionAuthority(
      database,
      {
        sessionIds: [sessionId],
        runtimeAuthorityRevocations,
      },
    )
    try {
      const preparation = await prepareExternalDerivedDataBeforeDelete(database, [sessionId])
      try {
        deleteSessionFromDatabase(sessionId, {
          beforeDeleteTransaction: createExternalDerivedDataBeforeDeleteCallback(preparation),
          completeDeletionAuthority,
        })
        publishPermanentDeletion([sessionId])
        void endAgentHookSession(sessionId)
      } finally {
        preparation.proof.release()
      }
    } finally {
      revokeSessionCompleteDeletionAuthority(completeDeletionAuthority)
    }
  } finally {
    releaseSessionHistoryMutationLeases(leases)
  }
}

/** Batched production deletion with one external preflight and one DB delete. */
export async function deleteSessionsCompletely(
  sessionIdInputs: readonly string[],
): Promise<number> {
  const requestedIds = normalizeSessionIds(sessionIdInputs)
  if (requestedIds.length === 0) return 0
  const database = getDb()
  assertTranscriptOwnersBeforeCompleteDeletion(database, requestedIds)
  const { sessionIds, leases } = await acquireCompleteDeletionTree(database, requestedIds)
  try {
    const runtimeAuthorityRevocations = revokeSessionRuntimeAuthoritiesForCompleteDeletion(
      sessionIds,
    )
    const completeDeletionAuthority = issueSessionCompleteDeletionAuthority(
      database,
      {
        sessionIds,
        runtimeAuthorityRevocations,
      },
    )
    try {
      const preparation = await prepareExternalDerivedDataBeforeDelete(database, sessionIds)
      try {
          const countRequested = requestedIds.filter(id => database.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id)).length
          const deleted = deleteSessionsFromDatabase(sessionIds, {
          beforeDeleteTransaction: createExternalDerivedDataBeforeDeleteCallback(preparation),
          completeDeletionAuthority,
          })
          publishPermanentDeletion(sessionIds)
          void (async () => {
            for (const sessionId of sessionIds) await endAgentHookSession(sessionId)
          })()
          return Math.min(deleted, countRequested)
      } finally {
        preparation.proof.release()
      }
    } finally {
      revokeSessionCompleteDeletionAuthority(completeDeletionAuthority)
    }
  } finally {
    releaseSessionHistoryMutationLeases(leases)
  }
}

/** Empty-draft abort with exact external cleanup and in-transaction revalidation. */
export async function abortEmptyProvisionalSessionCompletely(
  input: AbortProvisionalSessionInput,
): Promise<AbortProvisionalSessionResult> {
  const sessionId = normalizeSessionId(input.sessionId)
  const leases = acquireSessionHistoryMutationLeases([sessionId])
  try {
    const database = getDb()
    const preflight = preflightAbortEmptyProvisionalSession(database, input)
    if (preflight) return preflight
    const preparation = await prepareExternalDerivedDataBeforeDelete(database, [sessionId])
    try {
      return abortEmptyProvisionalSession(database, input, {
        beforeDeleteTransaction: createExternalDerivedDataBeforeDeleteCallback(preparation),
      })
    } finally {
      preparation.proof.release()
    }
  } finally {
    releaseSessionHistoryMutationLeases(leases)
  }
}
