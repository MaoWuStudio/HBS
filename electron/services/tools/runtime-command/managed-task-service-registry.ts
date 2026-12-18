// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { appendSessionInboxEvent } from '../../persistence/database/session-async-state-store'
import {
  findRuntimeCommandUnifiedExecSessionId,
  registerRuntimeCommandUnifiedExecSession,
  releaseRuntimeCommandUnifiedExecSession,
} from './runtime-command-unified-exec-session'

export type ManagedTaskServiceStatus = 'supervised' | 'exited' | 'orphaned_unconfirmed'

export interface ManagedTaskServiceRecord {
  readonly resourceRef: string
  readonly commandTaskId: string
  readonly rootSessionId: string
  readonly ownerSessionId: string
  readonly workspacePath: string
  readonly revision: number
  readonly status: ManagedTaskServiceStatus
  readonly createdAt: number
  readonly updatedAt: number
}

export type TransferManagedTaskServiceOutcome =
  | {
      readonly ok: true
      readonly resource_ref: string
      readonly revision: number
      readonly owner: string
      readonly status: 'transferred' | 'unchanged'
      readonly session_id?: number
    }
  | {
      readonly ok: false
      readonly code: 'unavailable' | 'not_owner' | 'invalid_target' | 'revision_conflict' | 'service_not_active'
      readonly message: string
      readonly effect: 'none'
      readonly retry: 'never' | 'observe'
      readonly current_ref?: string
    }

const inMemoryByRef = new Map<string, ManagedTaskServiceRecord>()
const refByCommandTaskId = new Map<string, string>()
const transferredTaskOwners = new Map<string, string>()

function normalizePathKey(value: string): string {
  return process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
}

function pathContains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

export function ensureManagedTaskServiceSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS managed_task_services (
      resource_ref TEXT PRIMARY KEY,
      command_task_id TEXT NOT NULL UNIQUE,
      root_session_id TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('supervised', 'exited', 'orphaned_unconfirmed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS managed_task_services_owner
      ON managed_task_services(owner_session_id, status);
  `)
}

export function registerManagedTaskService(input: Readonly<{
  database?: Database.Database
  commandTaskId: string
  rootSessionId: string
  ownerSessionId: string
  workspacePath: string
  now?: number
}>): ManagedTaskServiceRecord {
  const existingRef = refByCommandTaskId.get(input.commandTaskId)
  if (existingRef && inMemoryByRef.has(existingRef)) {
    return inMemoryByRef.get(existingRef)!
  }
  const now = input.now ?? Date.now()
  const resourceRef = `service:${randomUUID()}`
  const record: ManagedTaskServiceRecord = Object.freeze({
    resourceRef,
    commandTaskId: input.commandTaskId,
    rootSessionId: input.rootSessionId,
    ownerSessionId: input.ownerSessionId,
    workspacePath: input.workspacePath,
    revision: 0,
    status: 'supervised',
    createdAt: now,
    updatedAt: now,
  })
  inMemoryByRef.set(resourceRef, record)
  refByCommandTaskId.set(input.commandTaskId, resourceRef)
  if (input.database) {
    ensureManagedTaskServiceSchema(input.database)
    input.database.prepare(`
      INSERT INTO managed_task_services (
        resource_ref, command_task_id, root_session_id, owner_session_id,
        workspace_path, revision, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 'supervised', ?, ?)
      ON CONFLICT(command_task_id) DO NOTHING
    `).run(
      resourceRef,
      input.commandTaskId,
      input.rootSessionId,
      input.ownerSessionId,
      input.workspacePath,
      now,
      now,
    )
    try {
      appendSessionInboxEvent(input.database, {
        rootSessionId: input.rootSessionId,
        recipientSessionId: input.ownerSessionId,
        producerKind: 'managed_service',
        producerFactId: resourceRef,
        factVersion: 0,
        kind: 'service.supervised',
        sourceSessionId: input.ownerSessionId,
        payload: { resource_ref: resourceRef, commandTaskId: input.commandTaskId, status: 'supervised' },
        createdAt: now,
      })
    } catch { /* Non-fatal if session row is synthetic. */ }
  }
  return record
}

export function getManagedTaskService(
  resourceRef: string,
  database?: Database.Database,
): ManagedTaskServiceRecord | undefined {
  const mem = inMemoryByRef.get(resourceRef)
  if (mem) return mem
  if (!database) return undefined
  ensureManagedTaskServiceSchema(database)
  const row = database.prepare(`
    SELECT resource_ref AS resourceRef, command_task_id AS commandTaskId,
           root_session_id AS rootSessionId, owner_session_id AS ownerSessionId,
           workspace_path AS workspacePath, revision, status,
           created_at AS createdAt, updated_at AS updatedAt
    FROM managed_task_services WHERE resource_ref = ?
  `).get(resourceRef) as Record<string, unknown> | undefined
  if (!row || typeof row.resourceRef !== 'string') return undefined
  const hydrated: ManagedTaskServiceRecord = Object.freeze({
    resourceRef: row.resourceRef,
    commandTaskId: String(row.commandTaskId),
    rootSessionId: String(row.rootSessionId),
    ownerSessionId: String(row.ownerSessionId),
    workspacePath: String(row.workspacePath),
    revision: Number(row.revision),
    status: row.status as ManagedTaskServiceStatus,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  })
  inMemoryByRef.set(resourceRef, hydrated)
  refByCommandTaskId.set(hydrated.commandTaskId, resourceRef)
  return hydrated
}

export function listManagedTaskServicesForSession(
  ownerOrRootSessionId: string,
  database?: Database.Database,
): readonly ManagedTaskServiceRecord[] {
  if (database) {
    ensureManagedTaskServiceSchema(database)
    const rows = database.prepare(`
      SELECT resource_ref AS resourceRef FROM managed_task_services
      WHERE owner_session_id = ? OR root_session_id = ?
      ORDER BY created_at ASC
    `).all(ownerOrRootSessionId, ownerOrRootSessionId) as Array<{ resourceRef?: unknown }>
    for (const row of rows) {
      if (typeof row.resourceRef === 'string') getManagedTaskService(row.resourceRef, database)
    }
  }
  return [...inMemoryByRef.values()]
    .filter((item) => item.ownerSessionId === ownerOrRootSessionId || item.rootSessionId === ownerOrRootSessionId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

export function observeManagedTaskServiceCommandStatus(
  commandTaskId: string,
  commandStatus: string,
  database?: Database.Database,
): void {
  const ref = refByCommandTaskId.get(commandTaskId)
  if (!ref) return
  const current = getManagedTaskService(ref, database)
  if (!current || current.status !== 'supervised') return
  const nextStatus: ManagedTaskServiceStatus | undefined =
    commandStatus === 'orphaned_unconfirmed'
      ? 'orphaned_unconfirmed'
      : ['completed', 'failed', 'killed', 'cancelled', 'timed_out'].includes(commandStatus)
        ? 'exited'
        : undefined
  if (!nextStatus) return
  const now = Date.now()
  const updated: ManagedTaskServiceRecord = Object.freeze({
    ...current,
    status: nextStatus,
    revision: current.revision + 1,
    updatedAt: now,
  })
  inMemoryByRef.set(ref, updated)
  if (database) {
    ensureManagedTaskServiceSchema(database)
    database.prepare(`
      UPDATE managed_task_services SET status = ?, revision = ?, updated_at = ?
      WHERE resource_ref = ?
    `).run(nextStatus, updated.revision, now, ref)
  }
}

export function isSupervisedManagedServiceTask(commandTaskId: string, database?: Database.Database): boolean {
  const ref = refByCommandTaskId.get(commandTaskId)
  if (ref) {
    const rec = getManagedTaskService(ref, database)
    return rec?.status === 'supervised'
  }
  if (!database) return false
  ensureManagedTaskServiceSchema(database)
  const row = database.prepare(`
    SELECT status FROM managed_task_services WHERE command_task_id = ?
  `).get(commandTaskId) as { status?: unknown } | undefined
  return row?.status === 'supervised'
}

export function hasLiveManagedServicesInDirectory(targetDirectory: string, database?: Database.Database): boolean {
  if (database) {
    ensureManagedTaskServiceSchema(database)
    const rows = database.prepare(`
      SELECT workspace_path AS workspacePath FROM managed_task_services
      WHERE status IN ('supervised', 'orphaned_unconfirmed')
    `).all() as Array<{ workspacePath?: unknown }>
    for (const row of rows) {
      if (typeof row.workspacePath === 'string' && pathContains(normalizePathKey(targetDirectory), normalizePathKey(row.workspacePath))) {
        return true
      }
    }
  }
  for (const record of inMemoryByRef.values()) {
    if (
      (record.status === 'supervised' || record.status === 'orphaned_unconfirmed')
      && pathContains(normalizePathKey(targetDirectory), normalizePathKey(record.workspacePath))
    ) {
      return true
    }
  }
  return false
}

export function resolveTransferredCommandTaskOriginSession(
  commandTaskId: string,
  targetSessionId: string,
): boolean {
  return transferredTaskOwners.get(commandTaskId) === targetSessionId
}

export function transferManagedTaskService(input: Readonly<{
  database?: Database.Database
  resourceRef: string
  callerSessionId: string
  verifiedDirectParentSessionId: string | undefined
  ifRevision: number
  callerExecutionContext?: ToolExecutionContext
  parentExecutionContext?: ToolExecutionContext
  now?: number
}>): TransferManagedTaskServiceOutcome {
  const current = getManagedTaskService(input.resourceRef, input.database)
  if (!current) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Managed service "${input.resourceRef}" was not found.`,
      effect: 'none',
      retry: 'never',
    }
  }
  if (!input.verifiedDirectParentSessionId) {
    return {
      ok: false,
      code: 'invalid_target',
      message: 'Caller session has no verified direct parent session to receive supervision.',
      effect: 'none',
      retry: 'never',
    }
  }
  if (current.ownerSessionId === input.verifiedDirectParentSessionId && current.revision === input.ifRevision) {
    return {
      ok: true,
      resource_ref: current.resourceRef,
      revision: current.revision,
      owner: current.ownerSessionId,
      status: 'unchanged',
    }
  }
  if (current.ownerSessionId !== input.callerSessionId) {
    return {
      ok: false,
      code: 'not_owner',
      message: `Managed service "${input.resourceRef}" is not owned by the caller session.`,
      effect: 'none',
      retry: 'observe',
      current_ref: current.resourceRef,
    }
  }
  if (current.status !== 'supervised') {
    return {
      ok: false,
      code: 'service_not_active',
      message: `Managed service "${input.resourceRef}" is ${current.status} and cannot be transferred.`,
      effect: 'none',
      retry: 'never',
      current_ref: current.resourceRef,
    }
  }
  if (current.revision !== input.ifRevision) {
    return {
      ok: false,
      code: 'revision_conflict',
      message: `Managed service "${input.resourceRef}" revision changed (expected ${input.ifRevision}, actual ${current.revision}).`,
      effect: 'none',
      retry: 'observe',
      current_ref: current.resourceRef,
    }
  }

  const now = input.now ?? Date.now()
  const nextRevision = current.revision + 1
  if (input.database) {
    ensureManagedTaskServiceSchema(input.database)
    const updated = input.database.prepare(`
      UPDATE managed_task_services
      SET owner_session_id = ?, revision = ?, updated_at = ?
      WHERE resource_ref = ? AND owner_session_id = ? AND revision = ? AND status = 'supervised'
    `).run(
      input.verifiedDirectParentSessionId,
      nextRevision,
      now,
      current.resourceRef,
      input.callerSessionId,
      input.ifRevision,
    )
    if (updated.changes !== 1) {
      return {
        ok: false,
        code: 'revision_conflict',
        message: 'Concurrent state change prevented service transfer.',
        effect: 'none',
        retry: 'observe',
        current_ref: current.resourceRef,
      }
    }
    try {
      appendSessionInboxEvent(input.database, {
        rootSessionId: current.rootSessionId,
        recipientSessionId: input.verifiedDirectParentSessionId,
        producerKind: 'managed_service',
        producerFactId: current.resourceRef,
        factVersion: nextRevision,
        kind: 'service.transferred',
        sourceSessionId: input.callerSessionId,
        payload: {
          resource_ref: current.resourceRef,
          commandTaskId: current.commandTaskId,
          owner: input.verifiedDirectParentSessionId,
          revision: nextRevision,
        },
        createdAt: now,
      })
    } catch { /* Non-fatal in synthetic environments. */ }
  }

  const nextRecord: ManagedTaskServiceRecord = Object.freeze({
    ...current,
    ownerSessionId: input.verifiedDirectParentSessionId,
    revision: nextRevision,
    updatedAt: now,
  })
  inMemoryByRef.set(current.resourceRef, nextRecord)
  transferredTaskOwners.set(current.commandTaskId, input.verifiedDirectParentSessionId)

  // Invalidate caller write handle and issue a fresh handle for the receiving parent session.
  if (input.callerExecutionContext) {
    const oldHandle = findRuntimeCommandUnifiedExecSessionId(input.callerExecutionContext, current.commandTaskId)
    if (oldHandle !== undefined) {
      releaseRuntimeCommandUnifiedExecSession(oldHandle)
    }
  }
  const parentHandle = input.parentExecutionContext
    ? registerRuntimeCommandUnifiedExecSession(input.parentExecutionContext, current.commandTaskId)
    : undefined

  return {
    ok: true,
    resource_ref: current.resourceRef,
    revision: nextRevision,
    owner: input.verifiedDirectParentSessionId,
    status: 'transferred',
    ...(parentHandle !== undefined ? { session_id: parentHandle } : {}),
  }
}

export function resetManagedTaskServicesForTests(): void {
  inMemoryByRef.clear()
  refByCommandTaskId.clear()
  transferredTaskOwners.clear()
}
