// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  createRuntimeTurnCheckpointHistoryEntry,
  markRuntimeTurnCheckpointSuperseded,
  parseRuntimeTurnCheckpointHistoryLedger,
  parseRuntimeTurnCheckpoint,
  RUNTIME_TURN_CHECKPOINT_METADATA_KEY,
  RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
  type RuntimeTurnCheckpointHistoryEntry,
  type RuntimeTurnCheckpointHistoryLedger,
  type RuntimeTurnCheckpointSnapshot,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import {
  getSessionMetadata,
  patchMainSessionMetadataFields,
} from '../../persistence/database/app-database'
import {
  ensureWorkspaceSidecarDirectorySync,
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
  revalidateWorkspaceSidecarMutationPath,
  type WorkspaceSidecarMutationPath,
} from '../../workspace/sidecars/workspace-sidecar-authority'
import {
  readBoundedWorkspaceSidecarJsonSync,
  type BoundedWorkspaceSidecarReadReason,
} from '../../workspace/sidecars/bounded-workspace-sidecar-json'

export const RUNTIME_TURN_CHECKPOINT_RELATIVE_DIR = '.hongbaoshu/runtime/checkpoints'
export const RUNTIME_TURN_CHECKPOINT_HISTORY_RELATIVE_DIR = '.hongbaoshu/runtime/checkpoints/history'
export const DEFAULT_RUNTIME_TURN_CHECKPOINT_HISTORY_LIMIT = 200
export const RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxJsonDepth: 48,
  maxJsonNodes: 100_000,
  maxJsonArrayItems: 4_096,
  maxJsonObjectKeys: 4_096,
  maxJsonStringChars: 1024 * 1024,
  maxJsonKeyChars: 1_024,
})

type RuntimeTurnCheckpointUpdateEvent = 'snapshot' | 'tombstone'
type RuntimeTurnCheckpointUpdateListener = (payload: {
  event: RuntimeTurnCheckpointUpdateEvent
  checkpoint: RuntimeTurnCheckpointSnapshot
  workspacePath: string | null
  checkpointPath?: string | null
  historyPath?: string | null
}) => void

const runtimeTurnCheckpointListeners = new Set<RuntimeTurnCheckpointUpdateListener>()

function normalizeWorkspacePath(value: string | null | undefined): string | null {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized ? path.resolve(normalized) : null
}

function checkpointFileName(sessionId: string) {
  const safeSessionId = sessionId.replace(/[^a-z0-9_.-]+/giu, '-').slice(0, 96) || 'session'
  return `${safeSessionId}.json`
}

export function getRuntimeTurnCheckpointRoot(workspacePath: string): string {
  return path.join(path.resolve(workspacePath), '.hongbaoshu', 'runtime', 'checkpoints')
}

export function getRuntimeTurnCheckpointPath(workspacePath: string, sessionId: string): string {
  return path.join(getRuntimeTurnCheckpointRoot(workspacePath), checkpointFileName(sessionId))
}

export function getRuntimeTurnCheckpointHistoryRoot(workspacePath: string): string {
  return path.join(getRuntimeTurnCheckpointRoot(workspacePath), 'history')
}

export function getRuntimeTurnCheckpointHistoryPath(workspacePath: string, sessionId: string): string {
  return path.join(getRuntimeTurnCheckpointHistoryRoot(workspacePath), checkpointFileName(sessionId))
}

function emitRuntimeTurnCheckpointUpdate(payload: Parameters<RuntimeTurnCheckpointUpdateListener>[0]) {
  for (const listener of runtimeTurnCheckpointListeners) {
    try {
      listener(payload)
    } catch {
      // Checkpoint bridge listeners are advisory; metadata and files remain the source of truth.
    }
  }
}

export function subscribeRuntimeTurnCheckpointUpdates(listener: RuntimeTurnCheckpointUpdateListener) {
  runtimeTurnCheckpointListeners.add(listener)
  return () => {
    runtimeTurnCheckpointListeners.delete(listener)
  }
}

function emptyHistoryLedger(sessionId: string, updatedAt = new Date().toISOString()): RuntimeTurnCheckpointHistoryLedger {
  return {
    version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
    sessionId,
    updatedAt,
    entries: [],
  }
}

function sortHistoryEntries(entries: RuntimeTurnCheckpointHistoryEntry[]) {
  return [...entries].sort((left, right) => {
    const timeDelta = Date.parse(right.recordedAt) - Date.parse(left.recordedAt)
    if (timeDelta !== 0) return timeDelta
    return right.id.localeCompare(left.id)
  })
}

type SidecarIdentity = WorkspaceSidecarMutationPath['identity']

function sameSidecarIdentity(left: SidecarIdentity, right: SidecarIdentity): boolean {
  return left.exists === right.exists
    && left.device === right.device
    && left.inode === right.inode
    && left.isDirectory === right.isDirectory
    && left.isFile === right.isFile
}

function openedFileMatchesIdentity(fd: number, identity: SidecarIdentity): boolean {
  const stats = fs.fstatSync(fd)
  return identity.exists
    && identity.isFile
    && stats.isFile()
    && String(stats.dev) === identity.device
    && String(stats.ino) === identity.inode
}

type RuntimeTurnCheckpointSidecarReadReason =
  | BoundedWorkspaceSidecarReadReason
  | 'runtime_turn_checkpoint_sidecar_authority_rejected'
  | 'runtime_turn_checkpoint_payload_invalid'
  | 'runtime_turn_checkpoint_history_payload_invalid'

function auditCheckpointSidecarRead(reasonCode: RuntimeTurnCheckpointSidecarReadReason): void {
  console.warn('[RuntimeTurnCheckpointStore] bounded sidecar read rejected', Object.freeze({
    schemaVersion: 1,
    type: 'runtime_turn_checkpoint_sidecar_read_rejected',
    reasonCode,
  }))
}

/**
 * Read an HBS checkpoint sidecar through a pinned descriptor. This deliberately
 * uses read-only authority and never creates `.hongbaoshu` or requests a Host
 * write lease.
 */
function readCheckpointSidecarJson(
  workspacePath: string,
  relativePath: string,
): unknown | undefined {
  const authorized = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath })
  if (!authorized.identity.exists) return undefined
  if (!authorized.identity.isFile) {
    auditCheckpointSidecarRead('workspace_sidecar_not_regular_file')
    return undefined
  }
  const result = readBoundedWorkspaceSidecarJsonSync(
    authorized,
    RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS,
  )
  if (!result.ok) {
    if (result.reasonCode !== 'workspace_sidecar_not_found') {
      auditCheckpointSidecarRead(result.reasonCode)
    }
    return undefined
  }
  return result.value
}

/**
 * Publish a checkpoint sidecar by a checked, same-directory temporary file.
 * Every path is revalidated immediately before the rename syscall, while the
 * descriptor identity prevents symlink/hardlink substitution of the payload.
 */
function writeCheckpointSidecarFile(
  workspacePath: string,
  relativePath: string,
  contents: string,
): string {
  const relativeDirectory = path.posix.dirname(relativePath.replace(/\\/g, '/'))
  const directory = ensureWorkspaceSidecarDirectorySync({
    workspacePath,
    relativePath: relativeDirectory,
  })
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath,
    context: directory.context,
  })
  if (target.identity.exists && !target.identity.isFile) {
    throw new Error(`Runtime checkpoint sidecar target is not a regular file: ${target.resolved.absolutePath}`)
  }

  const tempRelativePath = path.posix.join(
    relativeDirectory,
    `.${path.posix.basename(relativePath)}.${process.pid}.${randomUUID()}.tmp`,
  )
  const pendingTemp = resolveWorkspaceSidecarMutationPath({
    workspacePath,
    relativePath: tempRelativePath,
    context: target.context,
  })
  revalidateWorkspaceSidecarMutationPath(pendingTemp)

  let fd: number | undefined
  let createdTemp: WorkspaceSidecarMutationPath | null = null
  try {
    fd = fs.openSync(pendingTemp.resolved.absolutePath, 'wx', 0o600)
    createdTemp = resolveWorkspaceSidecarMutationPath({
      workspacePath,
      relativePath: tempRelativePath,
      context: target.context,
    })
    revalidateWorkspaceSidecarMutationPath(createdTemp)
    if (!openedFileMatchesIdentity(fd, createdTemp.identity)) {
      throw new Error(`Runtime checkpoint temporary file identity is untrusted: ${createdTemp.resolved.absolutePath}`)
    }
    fs.writeFileSync(fd, contents, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined

    revalidateWorkspaceSidecarMutationPath(target)
    revalidateWorkspaceSidecarMutationPath(createdTemp)
    fs.renameSync(createdTemp.resolved.absolutePath, target.resolved.absolutePath)

    const published = resolveWorkspaceSidecarMutationPath({
      workspacePath,
      relativePath,
      context: target.context,
    })
    if (
      !published.identity.exists
      || !published.identity.isFile
      || !sameSidecarIdentity(createdTemp.identity, published.identity)
    ) {
      throw new Error(`Runtime checkpoint sidecar publication could not be proven: ${published.resolved.absolutePath}`)
    }
    return published.resolved.absolutePath
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Preserve the authorization/write failure.
      }
    }
    if (createdTemp) {
      try {
        const currentTemp = resolveWorkspaceSidecarMutationPath({
          workspacePath,
          relativePath: tempRelativePath,
          context: target.context,
        })
        if (
          currentTemp.identity.exists
          && sameSidecarIdentity(createdTemp.identity, currentTemp.identity)
        ) {
          revalidateWorkspaceSidecarMutationPath(currentTemp)
          fs.unlinkSync(currentTemp.resolved.absolutePath)
        }
      } catch {
        // Never follow a changed cleanup target.
      }
    }
  }
}

export function saveRuntimeTurnCheckpointFile(
  workspacePath: string,
  checkpoint: RuntimeTurnCheckpointSnapshot,
) {
  const parsed = parseRuntimeTurnCheckpoint(checkpoint)
  if (!parsed) {
    throw new Error('Invalid runtime turn checkpoint')
  }

  const serialized = JSON.stringify(parsed, null, 2)
  if (Buffer.byteLength(serialized, 'utf8') > RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS.maxBytes) {
    throw new Error('runtime_turn_checkpoint_sidecar_bytes_exceeded')
  }
  return writeCheckpointSidecarFile(
    workspacePath,
    path.posix.join(RUNTIME_TURN_CHECKPOINT_RELATIVE_DIR, checkpointFileName(parsed.sessionId)),
    serialized,
  )
}

export function loadRuntimeTurnCheckpointFile(
  workspacePath: string,
  sessionId: string,
): RuntimeTurnCheckpointSnapshot | null {
  try {
    const value = readCheckpointSidecarJson(
      workspacePath,
      path.posix.join(RUNTIME_TURN_CHECKPOINT_RELATIVE_DIR, checkpointFileName(sessionId)),
    )
    if (value === undefined) return null
    const parsed = parseRuntimeTurnCheckpoint(value)
    if (!parsed) auditCheckpointSidecarRead('runtime_turn_checkpoint_payload_invalid')
    return parsed
  } catch {
    auditCheckpointSidecarRead('runtime_turn_checkpoint_sidecar_authority_rejected')
    return null
  }
}

export function loadRuntimeTurnCheckpointHistoryLedger(
  workspacePath: string,
  sessionId: string,
): RuntimeTurnCheckpointHistoryLedger {
  try {
    const value = readCheckpointSidecarJson(
      workspacePath,
      path.posix.join(RUNTIME_TURN_CHECKPOINT_HISTORY_RELATIVE_DIR, checkpointFileName(sessionId)),
    )
    if (value === undefined) return emptyHistoryLedger(sessionId)
    const parsed = parseRuntimeTurnCheckpointHistoryLedger(value)
    if (!parsed) auditCheckpointSidecarRead('runtime_turn_checkpoint_history_payload_invalid')
    return parsed ?? emptyHistoryLedger(sessionId)
  } catch {
    auditCheckpointSidecarRead('runtime_turn_checkpoint_sidecar_authority_rejected')
    return emptyHistoryLedger(sessionId)
  }
}

export function saveRuntimeTurnCheckpointHistoryLedger(
  workspacePath: string,
  ledger: RuntimeTurnCheckpointHistoryLedger,
  limit = DEFAULT_RUNTIME_TURN_CHECKPOINT_HISTORY_LIMIT,
) {
  const parsed = parseRuntimeTurnCheckpointHistoryLedger(ledger)
  if (!parsed) {
    throw new Error('Invalid runtime turn checkpoint history ledger')
  }

  const retentionLimit = Number.isSafeInteger(limit) && limit > 0
    ? Math.min(limit, RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS.maxJsonArrayItems)
    : DEFAULT_RUNTIME_TURN_CHECKPOINT_HISTORY_LIMIT
  const retainedEntries = sortHistoryEntries(parsed.entries).slice(0, retentionLimit)
  const buildCandidate = (entryCount: number) => {
    const ledger: RuntimeTurnCheckpointHistoryLedger = {
      version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
      sessionId: parsed.sessionId,
      updatedAt: parsed.updatedAt,
      entries: retainedEntries.slice(0, entryCount),
    }
    const serialized = JSON.stringify(ledger, null, 2)
    return {
      ledger,
      serialized,
      bytes: Buffer.byteLength(serialized, 'utf8'),
    }
  }

  let selected = buildCandidate(retainedEntries.length)
  if (selected.bytes > RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS.maxBytes) {
    let lower = retainedEntries.length > 0 ? 1 : 0
    let upper = Math.max(0, retainedEntries.length - 1)
    let best: ReturnType<typeof buildCandidate> | null = null
    while (lower <= upper) {
      const midpoint = Math.floor((lower + upper) / 2)
      const candidate = buildCandidate(midpoint)
      if (candidate.bytes <= RUNTIME_TURN_CHECKPOINT_SIDECAR_LIMITS.maxBytes) {
        best = candidate
        lower = midpoint + 1
      } else {
        upper = midpoint - 1
      }
    }
    if (!best) {
      throw new Error('runtime_turn_checkpoint_history_sidecar_bytes_exceeded')
    }
    selected = best
  }
  writeCheckpointSidecarFile(
    workspacePath,
    path.posix.join(RUNTIME_TURN_CHECKPOINT_HISTORY_RELATIVE_DIR, checkpointFileName(parsed.sessionId)),
    selected.serialized,
  )
  return selected.ledger
}

export function appendRuntimeTurnCheckpointHistoryEntry(
  workspacePath: string,
  entry: RuntimeTurnCheckpointHistoryEntry,
  limit = DEFAULT_RUNTIME_TURN_CHECKPOINT_HISTORY_LIMIT,
) {
  const parsed = createRuntimeTurnCheckpointHistoryEntry({
    checkpoint: entry.checkpoint,
    event: entry.event,
    recordedAt: entry.recordedAt,
    supersededByCheckpointId: entry.supersededByCheckpointId,
    reason: entry.reason,
  })
  const existing = loadRuntimeTurnCheckpointHistoryLedger(workspacePath, parsed.sessionId)
  const entries = [
    parsed,
    ...existing.entries.filter((item) => item.id !== parsed.id),
  ]
  const ledger: RuntimeTurnCheckpointHistoryLedger = {
    version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
    sessionId: parsed.sessionId,
    updatedAt: parsed.recordedAt,
    entries,
  }
  return saveRuntimeTurnCheckpointHistoryLedger(workspacePath, ledger, limit)
}

export function recordRuntimeTurnCheckpointTombstone(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  options: {
    workspacePath?: string | null
    supersededByCheckpointId?: string
    reason?: string
    recordedAt?: Date | number | string
    limit?: number
  } = {},
) {
  const parsed = parseRuntimeTurnCheckpoint(checkpoint)
  if (!parsed) {
    throw new Error('Invalid runtime turn checkpoint tombstone')
  }
  const normalizedWorkspace = normalizeWorkspacePath(options.workspacePath ?? parsed.workspacePath)
  if (!normalizedWorkspace) {
    return null
  }
  const tombstone = markRuntimeTurnCheckpointSuperseded(parsed, {
    supersededByCheckpointId: options.supersededByCheckpointId,
    updatedAt: options.recordedAt,
    reason: options.reason,
  })
  const entry = createRuntimeTurnCheckpointHistoryEntry({
    checkpoint: tombstone,
    event: 'tombstone',
    recordedAt: tombstone.updatedAt,
    supersededByCheckpointId: options.supersededByCheckpointId,
    reason: options.reason,
  })
  const historyLedger = appendRuntimeTurnCheckpointHistoryEntry(normalizedWorkspace, entry, options.limit)
  emitRuntimeTurnCheckpointUpdate({
    event: 'tombstone',
    checkpoint: tombstone,
    workspacePath: normalizedWorkspace,
    historyPath: getRuntimeTurnCheckpointHistoryPath(normalizedWorkspace, tombstone.sessionId),
  })
  return historyLedger
}

export function persistRuntimeTurnCheckpoint(
  checkpoint: RuntimeTurnCheckpointSnapshot,
  workspacePath?: string | null,
) {
  const parsed = parseRuntimeTurnCheckpoint(checkpoint)
  if (!parsed) {
    throw new Error('Invalid runtime turn checkpoint')
  }

  patchMainSessionMetadataFields(parsed.sessionId, {
    updatedAt: Date.now(),
    set: {
      [RUNTIME_TURN_CHECKPOINT_METADATA_KEY]: parsed,
    },
  })

  const normalizedWorkspace = normalizeWorkspacePath(workspacePath ?? parsed.workspacePath)
  if (!normalizedWorkspace) {
    emitRuntimeTurnCheckpointUpdate({
      event: 'snapshot',
      checkpoint: parsed,
      workspacePath: null,
      checkpointPath: null,
      historyPath: null,
    })
    return {
      checkpoint: parsed,
      checkpointPath: null,
      relativePath: null,
    }
  }

  const checkpointPath = saveRuntimeTurnCheckpointFile(normalizedWorkspace, parsed)
  const historyEntry = createRuntimeTurnCheckpointHistoryEntry({
    checkpoint: parsed,
    event: 'snapshot',
    recordedAt: parsed.updatedAt,
    reason: parsed.reason,
  })
  const historyLedger = appendRuntimeTurnCheckpointHistoryEntry(
    normalizedWorkspace,
    historyEntry,
  )
  const historyPath = getRuntimeTurnCheckpointHistoryPath(normalizedWorkspace, parsed.sessionId)
  emitRuntimeTurnCheckpointUpdate({
    event: 'snapshot',
    checkpoint: parsed,
    workspacePath: normalizedWorkspace,
    checkpointPath,
    historyPath,
  })
  return {
    checkpoint: parsed,
    checkpointPath,
    historyPath,
    historyLedger,
    relativePath: path.join(RUNTIME_TURN_CHECKPOINT_RELATIVE_DIR, checkpointFileName(parsed.sessionId)),
    historyRelativePath: path.join(RUNTIME_TURN_CHECKPOINT_HISTORY_RELATIVE_DIR, checkpointFileName(parsed.sessionId)),
  }
}
