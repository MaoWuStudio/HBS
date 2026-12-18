// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  createDefaultContextAttachmentEdge,
  parseContextAttachmentEdge,
  parseContextCompactionLedgerSnapshot,
  parseContextCompactionSegment,
  type ContextAttachmentEdge,
  type ContextCompactionLedgerSnapshot,
  type ContextCompactionSegment,
} from './context-compaction'
import {
  ensureWorkspaceSidecarDirectorySync,
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
  revalidateWorkspaceSidecarMutationPath,
  type WorkspaceSidecarMutationPath,
  type WorkspaceSidecarReadPath,
} from '../../workspace/sidecars/workspace-sidecar-authority'
import {
  readBoundedWorkspaceSidecarJsonSync,
  type BoundedWorkspaceSidecarReadReason,
} from '../../workspace/sidecars/bounded-workspace-sidecar-json'

export const CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH = '.hongbaoshu/runtime/context-compaction/ledger.json'
export const DEFAULT_CONTEXT_COMPACTION_MAX_SEGMENTS = 500
export const CONTEXT_COMPACTION_SIDECAR_LIMITS = Object.freeze({
  maxBytes: 8 * 1024 * 1024,
  maxJsonDepth: 48,
  maxJsonNodes: 100_000,
  maxJsonArrayItems: 4_096,
  maxJsonObjectKeys: 4_096,
  maxJsonStringChars: 1024 * 1024,
  maxJsonKeyChars: 1_024,
})

export type ContextCompactionPersistenceHostForTest = Pick<
  typeof fs,
  'closeSync' | 'fstatSync' | 'fsyncSync' | 'openSync' | 'renameSync' | 'unlinkSync' | 'writeFileSync'
>

const DEFAULT_CONTEXT_COMPACTION_PERSISTENCE_HOST: ContextCompactionPersistenceHostForTest = {
  closeSync: fs.closeSync,
  fstatSync: fs.fstatSync,
  fsyncSync: fs.fsyncSync,
  openSync: fs.openSync,
  renameSync: fs.renameSync,
  unlinkSync: fs.unlinkSync,
  writeFileSync: fs.writeFileSync,
}

let contextCompactionPersistenceHost = DEFAULT_CONTEXT_COMPACTION_PERSISTENCE_HOST
const activeLedgerMutationPaths = new Set<string>()

/** Test-only failure-injection seam for the atomic persistence boundary. */
export function configureContextCompactionPersistenceHostForTest(
  overrides: Partial<ContextCompactionPersistenceHostForTest> | null,
): void {
  contextCompactionPersistenceHost = overrides
    ? { ...DEFAULT_CONTEXT_COMPACTION_PERSISTENCE_HOST, ...overrides }
    : DEFAULT_CONTEXT_COMPACTION_PERSISTENCE_HOST
}

export interface ContextCompactionAppendOptions {
  attachmentEdge?: ContextAttachmentEdge
  maxSegments?: number
  updatedAt?: Date | number | string
}

export interface ContextCompactionAppendResult {
  segment: ContextCompactionSegment
  attachmentEdge: ContextAttachmentEdge
  ledger: ContextCompactionLedgerSnapshot
  ledgerPath: string
  relativePath: string
}

function timestampMs(value: Date | number | string | undefined): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function emptyLedger(updatedAt = Date.now()): ContextCompactionLedgerSnapshot {
  return {
    version: 1,
    updatedAt,
    segments: [],
    attachmentEdges: [],
  }
}

type ContextCompactionSidecarReadReason =
  | BoundedWorkspaceSidecarReadReason
  | 'context_compaction_sidecar_authority_rejected'
  | 'context_compaction_ledger_payload_invalid'

function auditContextCompactionSidecarRead(reasonCode: ContextCompactionSidecarReadReason): void {
  console.warn('[ContextCompactionStore] bounded sidecar read rejected', Object.freeze({
    schemaVersion: 1,
    type: 'context_compaction_sidecar_read_rejected',
    reasonCode,
  }))
}

export function getContextCompactionRoot(folderPath: string): string {
  return path.join(path.resolve(folderPath), '.hongbaoshu', 'runtime', 'context-compaction')
}

export function getContextCompactionLedgerPath(folderPath: string): string {
  return path.join(getContextCompactionRoot(folderPath), 'ledger.json')
}

export function createContextCompactionSegmentId(prefix = 'context-compaction'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function parseAuthorizedLedger(authorized: WorkspaceSidecarReadPath): ContextCompactionLedgerSnapshot {
  const result = readBoundedWorkspaceSidecarJsonSync(authorized, CONTEXT_COMPACTION_SIDECAR_LIMITS)
  if (!result.ok) {
    if (result.reasonCode !== 'workspace_sidecar_not_found') {
      auditContextCompactionSidecarRead(result.reasonCode)
    }
    return emptyLedger()
  }
  const parsed = parseContextCompactionLedgerSnapshot(result.value)
  if (!parsed) auditContextCompactionSidecarRead('context_compaction_ledger_payload_invalid')
  return parsed ?? emptyLedger()
}

function normalizeRetentionLimit(maxSegments: number): number {
  return Number.isSafeInteger(maxSegments) && maxSegments > 0
    ? Math.min(maxSegments, DEFAULT_CONTEXT_COMPACTION_MAX_SEGMENTS)
    : DEFAULT_CONTEXT_COMPACTION_MAX_SEGMENTS
}

function prepareLedgerForPersistence(
  ledger: ContextCompactionLedgerSnapshot,
  maxSegments: number,
): { ledger: ContextCompactionLedgerSnapshot; serialized: string } {
  const retentionLimit = normalizeRetentionLimit(maxSegments)
  const retainedSegments = ledger.segments.slice(0, retentionLimit)
  const buildCandidate = (segmentCount: number) => {
    const segments = retainedSegments.slice(0, segmentCount)
    const retainedSegmentIds = new Set(segments.map((segment) => segment.id))
    const persisted: ContextCompactionLedgerSnapshot = {
      version: 1,
      updatedAt: ledger.updatedAt,
      segments,
      attachmentEdges: ledger.attachmentEdges.filter((edge) => retainedSegmentIds.has(edge.segmentId)),
    }
    const serialized = JSON.stringify(persisted, null, 2)
    return {
      ledger: persisted,
      serialized,
      bytes: Buffer.byteLength(serialized, 'utf8'),
    }
  }

  const full = buildCandidate(retainedSegments.length)
  if (full.bytes <= CONTEXT_COMPACTION_SIDECAR_LIMITS.maxBytes) {
    return { ledger: full.ledger, serialized: full.serialized }
  }

  let lower = retainedSegments.length > 0 ? 1 : 0
  let upper = Math.max(0, retainedSegments.length - 1)
  let best: ReturnType<typeof buildCandidate> | null = null
  while (lower <= upper) {
    const midpoint = Math.floor((lower + upper) / 2)
    const candidate = buildCandidate(midpoint)
    if (candidate.bytes <= CONTEXT_COMPACTION_SIDECAR_LIMITS.maxBytes) {
      best = candidate
      lower = midpoint + 1
    } else {
      upper = midpoint - 1
    }
  }
  if (!best) {
    throw new Error('context_compaction_ledger_sidecar_bytes_exceeded')
  }
  return { ledger: best.ledger, serialized: best.serialized }
}

type ContextCompactionSidecarIdentity = WorkspaceSidecarMutationPath['identity']

function identityFromStats(stats: fs.Stats): ContextCompactionSidecarIdentity {
  return {
    exists: true,
    device: String(stats.dev),
    inode: String(stats.ino),
    birthtimeMs: stats.birthtimeMs,
    linkCount: stats.nlink,
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
  }
}

function sameSidecarIdentity(
  left: ContextCompactionSidecarIdentity,
  right: ContextCompactionSidecarIdentity,
): boolean {
  return left.exists === right.exists
    && left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs
    && left.linkCount === right.linkCount
    && left.isDirectory === right.isDirectory
    && left.isFile === right.isFile
}

function samePublishedFileIdentity(
  temporary: ContextCompactionSidecarIdentity,
  published: ContextCompactionSidecarIdentity,
): boolean {
  // MoveFileEx may preserve the replaced destination's creation timestamp on
  // Windows. The volume/file ID still has to identify the staging object.
  return temporary.exists
    && temporary.isFile
    && temporary.linkCount === 1
    && published.exists
    && published.isFile
    && published.linkCount === 1
    && temporary.device === published.device
    && temporary.inode === published.inode
}

function openedFileMatchesIdentity(
  descriptor: number,
  identity: ContextCompactionSidecarIdentity,
): boolean {
  const stats = contextCompactionPersistenceHost.fstatSync(descriptor)
  return identity.exists
    && identity.isFile
    && identity.linkCount === 1
    && stats.isFile()
    && stats.nlink === 1
    && String(stats.dev) === identity.device
    && String(stats.ino) === identity.inode
    && stats.birthtimeMs === identity.birthtimeMs
}

function normalizeLedgerMutationPath(value: string): string {
  const normalized = path.normalize(path.resolve(value))
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function withLedgerMutationLock<T>(ledgerPath: string, operation: () => T): T {
  const key = normalizeLedgerMutationPath(ledgerPath)
  if (activeLedgerMutationPaths.has(key)) {
    throw new Error(`Context compaction ledger mutation is already active: ${ledgerPath}`)
  }
  activeLedgerMutationPaths.add(key)
  try {
    return operation()
  } finally {
    activeLedgerMutationPaths.delete(key)
  }
}

function fsyncParentDirectoryAfterRename(ledgerPath: string): void {
  // Directory descriptors cannot be fsynced through Node on Windows. The file
  // itself is always fsynced before the Windows atomic replacement.
  if (process.platform === 'win32') return

  let descriptor: number | undefined
  try {
    descriptor = contextCompactionPersistenceHost.openSync(path.dirname(ledgerPath), 'r')
    contextCompactionPersistenceHost.fsyncSync(descriptor)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EBADF') {
      console.warn('[ContextCompactionStore] parent directory fsync failed after atomic rename', error)
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        contextCompactionPersistenceHost.closeSync(descriptor)
      } catch {
        // The ledger was already atomically published; preserve that result.
      }
    }
  }
}

/**
 * Persist through a private, same-directory staging file. The target is never
 * truncated in place, so any pre-rename failure leaves the previous ledger
 * byte-for-byte intact.
 */
function writeContextCompactionLedgerAtomically(input: {
  folderPath: string
  target: WorkspaceSidecarMutationPath
  serialized: string
}): void {
  if (input.target.identity.exists && !input.target.identity.isFile) {
    throw new Error(`Context compaction ledger target is not a regular file: ${input.target.resolved.absolutePath}`)
  }

  const relativeDirectory = path.posix.dirname(CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH)
  let temporaryRelativePath = ''
  let temporary: WorkspaceSidecarMutationPath | null = null
  let openedIdentity: ContextCompactionSidecarIdentity | null = null
  let descriptor: number | undefined

  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      temporaryRelativePath = path.posix.join(
        relativeDirectory,
        `.ledger.json.${process.pid}.${randomUUID()}.tmp`,
      )
      const pending = resolveWorkspaceSidecarMutationPath({
        workspacePath: input.folderPath,
        relativePath: temporaryRelativePath,
        context: input.target.context,
      })
      revalidateWorkspaceSidecarMutationPath(pending)
      try {
        descriptor = contextCompactionPersistenceHost.openSync(
          pending.resolved.absolutePath,
          fs.constants.O_WRONLY
            | fs.constants.O_CREAT
            | fs.constants.O_EXCL
            | (fs.constants.O_NOFOLLOW ?? 0),
          0o600,
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') continue
        throw error
      }

      openedIdentity = identityFromStats(contextCompactionPersistenceHost.fstatSync(descriptor))
      temporary = resolveWorkspaceSidecarMutationPath({
        workspacePath: input.folderPath,
        relativePath: temporaryRelativePath,
        context: input.target.context,
      })
      revalidateWorkspaceSidecarMutationPath(temporary)
      if (
        !sameSidecarIdentity(openedIdentity, temporary.identity)
        || !openedFileMatchesIdentity(descriptor, temporary.identity)
      ) {
        throw new Error(`Context compaction temporary file identity is untrusted: ${temporary.resolved.absolutePath}`)
      }
      break
    }

    if (descriptor === undefined || !temporary || !openedIdentity) {
      throw new Error('Unable to allocate a private context compaction ledger temporary file')
    }

    contextCompactionPersistenceHost.writeFileSync(descriptor, input.serialized, 'utf8')
    contextCompactionPersistenceHost.fsyncSync(descriptor)
    if (!openedFileMatchesIdentity(descriptor, temporary.identity)) {
      throw new Error(`Context compaction temporary file changed during write: ${temporary.resolved.absolutePath}`)
    }
    contextCompactionPersistenceHost.closeSync(descriptor)
    descriptor = undefined

    revalidateWorkspaceSidecarMutationPath(input.target)
    revalidateWorkspaceSidecarMutationPath(temporary)
    contextCompactionPersistenceHost.renameSync(
      temporary.resolved.absolutePath,
      input.target.resolved.absolutePath,
    )

    const published = resolveWorkspaceSidecarMutationPath({
      workspacePath: input.folderPath,
      relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
      context: input.target.context,
    })
    if (!samePublishedFileIdentity(openedIdentity, published.identity)) {
      throw new Error(`Context compaction ledger publication could not be proven: ${published.resolved.absolutePath}`)
    }
    fsyncParentDirectoryAfterRename(published.resolved.absolutePath)
  } finally {
    if (descriptor !== undefined) {
      try {
        contextCompactionPersistenceHost.closeSync(descriptor)
      } catch {
        // Preserve the original authorization or persistence error.
      }
    }
    if (temporaryRelativePath && openedIdentity) {
      try {
        const currentTemporary = resolveWorkspaceSidecarMutationPath({
          workspacePath: input.folderPath,
          relativePath: temporaryRelativePath,
          context: input.target.context,
        })
        if (
          currentTemporary.identity.exists
          && sameSidecarIdentity(openedIdentity, currentTemporary.identity)
        ) {
          revalidateWorkspaceSidecarMutationPath(currentTemporary)
          contextCompactionPersistenceHost.unlinkSync(currentTemporary.resolved.absolutePath)
        }
      } catch {
        // Never unlink a pathname that no longer identifies our staging file.
      }
    }
  }
}

export function loadContextCompactionLedger(
  folderPath: string,
  context?: ToolExecutionContext | null,
): ContextCompactionLedgerSnapshot {
  try {
    const authorized = resolveWorkspaceSidecarReadPath({
      workspacePath: folderPath,
      relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
      context,
    })
    if (!authorized.identity.exists) {
      return emptyLedger()
    }
    if (!authorized.identity.isFile) {
      auditContextCompactionSidecarRead('workspace_sidecar_not_regular_file')
      return emptyLedger()
    }
    return parseAuthorizedLedger(authorized)
  } catch {
    auditContextCompactionSidecarRead('context_compaction_sidecar_authority_rejected')
    return emptyLedger()
  }
}

export function saveContextCompactionLedger(
  folderPath: string,
  ledger: ContextCompactionLedgerSnapshot,
  maxSegments = DEFAULT_CONTEXT_COMPACTION_MAX_SEGMENTS,
  context?: ToolExecutionContext | null,
) {
  const parsed = parseContextCompactionLedgerSnapshot(ledger)
  if (!parsed) {
    throw new Error('Invalid context compaction ledger')
  }

  const root = ensureWorkspaceSidecarDirectorySync({
    workspacePath: folderPath,
    relativePath: path.posix.dirname(CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH),
    context,
  })
  const authorized = resolveWorkspaceSidecarMutationPath({
    workspacePath: folderPath,
    relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
    context: root.context,
  })
  const prepared = prepareLedgerForPersistence(parsed, maxSegments)

  withLedgerMutationLock(authorized.resolved.absolutePath, () => {
    const currentTarget = resolveWorkspaceSidecarMutationPath({
      workspacePath: folderPath,
      relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
      context: root.context,
    })
    writeContextCompactionLedgerAtomically({
      folderPath,
      target: currentTarget,
      serialized: prepared.serialized,
    })
  })
}

export function appendContextCompactionSegment(
  folderPath: string,
  segmentInput: ContextCompactionSegment,
  options: ContextCompactionAppendOptions = {},
  context?: ToolExecutionContext | null,
): ContextCompactionAppendResult {
  const segment = parseContextCompactionSegment(segmentInput)
  if (!segment) {
    throw new Error('Invalid context compaction segment')
  }

  const attachmentEdge = options.attachmentEdge
    ? parseContextAttachmentEdge(options.attachmentEdge)
    : createDefaultContextAttachmentEdge(segment)
  if (!attachmentEdge) {
    throw new Error('Invalid context compaction attachment edge')
  }

  const root = ensureWorkspaceSidecarDirectorySync({
    workspacePath: folderPath,
    relativePath: path.posix.dirname(CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH),
    context,
  })
  const authorized = resolveWorkspaceSidecarMutationPath({
    workspacePath: folderPath,
    relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
    context: root.context,
  })
  return withLedgerMutationLock(authorized.resolved.absolutePath, () => {
    // Refresh the target identity only after entering the path critical section,
    // then keep that identity pinned through the read/merge/atomic commit.
    const currentTarget = resolveWorkspaceSidecarMutationPath({
      workspacePath: folderPath,
      relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
      context: root.context,
    })
    if (currentTarget.identity.exists && !currentTarget.identity.isFile) {
      throw new Error(`Context compaction ledger target is not a regular file: ${currentTarget.resolved.absolutePath}`)
    }

    const maxSegments = normalizeRetentionLimit(options.maxSegments ?? DEFAULT_CONTEXT_COMPACTION_MAX_SEGMENTS)
    const existing = currentTarget.identity.exists
      ? parseAuthorizedLedger(resolveWorkspaceSidecarReadPath({
          workspacePath: folderPath,
          relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
          context: root.context,
        }))
      : emptyLedger()
    const updatedSegments = [
      segment,
      ...existing.segments.filter((item) => item.id !== segment.id),
    ].slice(0, Math.max(1, maxSegments))
    const retainedSegmentIds = new Set(updatedSegments.map((item) => item.id))
    const updatedEdges = [
      attachmentEdge,
      ...existing.attachmentEdges.filter((item) => (
        item.id !== attachmentEdge.id
        && item.segmentId !== segment.id
        && retainedSegmentIds.has(item.segmentId)
      )),
    ]

    const nextLedger: ContextCompactionLedgerSnapshot = {
      version: 1,
      updatedAt: timestampMs(options.updatedAt),
      segments: updatedSegments,
      attachmentEdges: updatedEdges,
    }
    const prepared = prepareLedgerForPersistence(nextLedger, maxSegments)
    writeContextCompactionLedgerAtomically({
      folderPath,
      target: currentTarget,
      serialized: prepared.serialized,
    })

    return {
      segment,
      attachmentEdge,
      ledger: prepared.ledger,
      ledgerPath: currentTarget.resolved.absolutePath,
      relativePath: CONTEXT_COMPACTION_LEDGER_RELATIVE_PATH,
    }
  })
}
