// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { issueMainSessionDirectoryContext, resolveMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'

import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceEntry } from '../registry/workspace-registry-service'
import {
  isCurrentMainWorkspaceToolExecutionContext,
  issueMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  revalidateResolvedToolExecutionMutationPath,
  resolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import {
  captureHostAuthorizedPathIdentity,
  captureHostReadableFileIdentity,
  captureHostReadablePathIdentity,
  copyHostAuthorizedFile,
  copyHostAuthorizedFileAsync,
  copyHostAuthorizedTree,
  createHostAuthorizedDirectory,
  removeHostAuthorizedPath,
  removeHostAuthorizedPathAsync,
  renameHostAuthorizedPath,
  trashHostAuthorizedPath,
  writeHostAuthorizedFile,
  writeHostAuthorizedFileAsync,
} from '../../sandbox/filesystem/host-authorized-file-mutation'
import {
  withCheckedHostReadableFile,
  withCheckedHostReadableFileAsync,
} from '../../sandbox/filesystem/host-authorized-file-read'
import type { HostReadableDirectoryCursor, HostReadableDirectorySnapshot, WorkspaceFilesystemAuthorityPort } from './workspace-filesystem-authority-port'
import type { WorkspaceSidecarAuthorityHost } from '../sidecars/workspace-sidecar-authority-port'
import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import {
  isCurrentMainProvisionedSessionWorktreeBinding,
  resolveCurrentMainProvisionedSessionWorktreeBinding,
} from '../../tools/permissions/session-workspace-root-selection'

export interface MainOwnedWorkspaceAuthorityDependencies {
  readonly loadWorkspaces: () => readonly WorkspaceEntry[]
}

function normalizedId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim() : ''
  return id && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id) ? id : null
}

function canonicalRealDirectory(value: unknown): string | null {
  const candidate = typeof value === 'string' ? value.trim() : ''
  if (!candidate || !path.isAbsolute(candidate)) return null
  try {
    const lexicalPath = path.resolve(candidate)
    const linkStats = fs.lstatSync(lexicalPath)
    const canonicalPath = fs.realpathSync.native(lexicalPath)
    if (
      !linkStats.isDirectory()
      || linkStats.isSymbolicLink()
      || normalizeFilesystemPathForComparison(lexicalPath)
        !== normalizeFilesystemPathForComparison(canonicalPath)
    ) return null
    return canonicalPath
  } catch {
    return null
  }
}

function lexicalAbsolutePath(value: unknown): string | null {
  const candidate = typeof value === 'string' ? value.trim() : ''
  if (!candidate || !path.isAbsolute(candidate) || /[\u0000-\u001f\u007f]/u.test(candidate)) {
    return null
  }
  return path.resolve(candidate)
}

export function resolveMainOwnedRegisteredWorkspace(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
  selector: Readonly<{ workspaceId?: unknown; folderPath?: unknown }>,
): WorkspaceEntry & { path: string } {
  const workspaceId = normalizedId(selector.workspaceId)
  const folderPath = selector.folderPath == null
    ? null
    : canonicalRealDirectory(selector.folderPath)
  if (!workspaceId && !folderPath) throw new Error('workspace_selector_invalid')
  const matches = dependencies.loadWorkspaces().filter((workspace) => {
    const candidateId = normalizedId(workspace.id)
    if (!candidateId || workspaceId && candidateId !== workspaceId) return false
    const candidatePath = canonicalRealDirectory(workspace.path)
    if (!candidateId || !candidatePath) return false
    return (!workspaceId || candidateId === workspaceId)
      && (!folderPath || normalizeFilesystemPathForComparison(candidatePath)
        === normalizeFilesystemPathForComparison(folderPath))
  })
  if (matches.length !== 1) {
    throw new Error(matches.length > 1
      ? 'workspace_selector_ambiguous'
      : 'workspace_selector_not_registered')
  }
  const canonicalPath = canonicalRealDirectory(matches[0].path)
  if (!canonicalPath) throw new Error('workspace_selector_identity_unavailable')
  return Object.freeze({ ...matches[0], path: canonicalPath })
}

/**
 * Status reads may report an exact Main-registered workspace as offline even
 * when its directory is currently disconnected. This deliberately does not
 * grant filesystem authority: every operation that can touch files continues
 * to use resolveMainOwnedRegisteredWorkspace and requires a live canonical
 * directory identity.
 */
export function resolveMainOwnedRegisteredWorkspaceForStatus(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
  selector: Readonly<{ workspaceId?: unknown; folderPath?: unknown }>,
): WorkspaceEntry & { path: string } {
  try {
    return resolveMainOwnedRegisteredWorkspace(dependencies, selector)
  } catch (error) {
    const workspaceId = normalizedId(selector.workspaceId)
    const folderPath = selector.folderPath == null
      ? null
      : lexicalAbsolutePath(selector.folderPath)
    if (!workspaceId && !folderPath) throw error

    const matches = dependencies.loadWorkspaces().filter((workspace) => {
      const candidateId = normalizedId(workspace.id)
      const candidatePath = lexicalAbsolutePath(workspace.path)
      if (!candidateId || !candidatePath) return false
      return (!workspaceId || candidateId === workspaceId)
        && (!folderPath || normalizeFilesystemPathForComparison(candidatePath)
          === normalizeFilesystemPathForComparison(folderPath))
    })
    if (matches.length !== 1) throw error

    const registeredPath = lexicalAbsolutePath(matches[0].path)
    // Existing files, reparse aliases, and unreadable identities must stay on
    // the strict fail-closed path. Only a genuinely absent registered target
    // is softened into an offline status response.
    if (!registeredPath || fs.existsSync(registeredPath)) throw error
    return Object.freeze({ ...matches[0], path: registeredPath })
  }
}

function sameRegisteredWorkspace(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
  workspaceId: string,
  rootPath: string,
): boolean {
  try {
    const paths = dependencies.loadWorkspaces().filter(workspace => normalizedId(workspace.id) === workspaceId)
      .map(workspace => canonicalRealDirectory(workspace.path)).filter((value): value is string => value !== null)
    return paths.length === 1 && normalizeFilesystemPathForComparison(paths[0])
      === normalizeFilesystemPathForComparison(rootPath)
  } catch {
    return false
  }
}

function sameStablePathIdentity(
  left: ReturnType<typeof captureHostReadablePathIdentity>,
  right: ReturnType<typeof captureHostReadablePathIdentity>,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.kind === right.kind
}

function requireStablePathIdentity(
  expected: ReturnType<typeof captureHostReadablePathIdentity>,
  actual: ReturnType<typeof captureHostReadablePathIdentity>,
  reasonCode: string,
): void {
  if (!sameStablePathIdentity(expected, actual)) throw new Error(reasonCode)
}

function readHostReadableFile(input: Parameters<
  WorkspaceFilesystemAuthorityPort['readHostReadableFile']
>[0]): Buffer {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) {
    throw new Error('host_readable_file_byte_limit_invalid')
  }
  return withCheckedHostReadableFile({
    context: input.context,
    target: input.target,
    expectedIdentity: input.expectedIdentity,
    read: ({ descriptor, stats }) => {
      if (input.prefix) {
        const buffer = Buffer.alloc(Math.min(stats.size, input.maxBytes))
        let offset = 0
        while (offset < buffer.length) {
          const count = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset)
          if (count === 0) break
          offset += count
        }
        return buffer.subarray(0, offset)
      }
      if (stats.size > input.maxBytes) throw new Error('host_readable_file_bytes_exceeded')
      return fs.readFileSync(descriptor)
    },
  })
}

type DirectorySnapshotInput = Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>[0]

function beginDirectorySnapshot(input: DirectorySnapshotInput) {
  if (input.maxEntries !== null && (!Number.isSafeInteger(input.maxEntries) || input.maxEntries <= 0)) {
    throw new Error('host_readable_directory_entry_limit_invalid')
  }
  const offset = input.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('host_readable_directory_offset_invalid')
  const current = resolvePathWithinToolExecutionContext(
    input.context,
    input.target.absolutePath,
    'read',
  )
  if (
    normalizeFilesystemPathForComparison(current.absolutePath)
      !== normalizeFilesystemPathForComparison(input.target.absolutePath)
    || current.scopeRelativePath !== input.target.scopeRelativePath
  ) throw new Error('host_readable_directory_path_changed')
  const initialIdentity = captureHostReadablePathIdentity({
    context: input.context,
    target: current,
    allowedKinds: ['directory'],
  })
  requireStablePathIdentity(
    input.expectedIdentity,
    initialIdentity,
    'host_readable_directory_identity_changed',
  )
  return { current, initialIdentity, offset }
}

function checkedDirectoryEntry(
  context: ToolExecutionContext,
  current: ResolvedToolExecutionPath,
  entry: fs.Dirent,
) {
  if (
    !entry.name
    || entry.name === '.'
    || entry.name === '..'
    || entry.name.includes('/')
    || entry.name.includes('\\')
    || entry.isSymbolicLink()
    || (!entry.isFile() && !entry.isDirectory())
  ) throw new Error('host_readable_directory_entry_unsupported')
  const lexicalChildPath = path.join(current.absolutePath, entry.name)
  const target = resolvePathWithinToolExecutionContext(context, lexicalChildPath, 'read')
  if (
    normalizeFilesystemPathForComparison(target.absolutePath)
      !== normalizeFilesystemPathForComparison(lexicalChildPath)
  ) throw new Error('host_readable_directory_child_reparse_rejected')
  const identity = captureHostReadablePathIdentity({
    context,
    target,
    allowedKinds: [entry.isDirectory() ? 'directory' : 'file'],
  })
  return Object.freeze({ name: entry.name, target, identity })
}

function finishDirectorySnapshot(
  context: ToolExecutionContext,
  current: ResolvedToolExecutionPath,
  initialIdentity: ReturnType<typeof captureHostReadablePathIdentity>,
  entries: HostReadableDirectorySnapshot['entries'],
  truncated: boolean,
  nextOffset?: number,
  skippedEntryCount?: number,
  unreadableEntryNames?: readonly string[],
): HostReadableDirectorySnapshot {
  const finalTarget = resolvePathWithinToolExecutionContext(context, current.absolutePath, 'read')
  const finalIdentity = captureHostReadablePathIdentity({
    context,
    target: finalTarget,
    allowedKinds: ['directory'],
  })
  requireStablePathIdentity(initialIdentity, finalIdentity, 'host_readable_directory_changed_during_snapshot')
  return Object.freeze({ entries: Object.freeze(entries), truncated, ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(skippedEntryCount ? { skippedEntryCount } : {}), ...(unreadableEntryNames?.length ? { unreadableEntryNames: Object.freeze(unreadableEntryNames) } : {}) })
}

function readHostReadableDirectorySnapshot(input: DirectorySnapshotInput): HostReadableDirectorySnapshot {
  const { current, initialIdentity, offset } = beginDirectorySnapshot(input)
  const directory = fs.opendirSync(current.absolutePath)
  const directoryEntries: fs.Dirent[] = []
  let truncated = false
  try {
    for (let skipped = 0; skipped < offset; skipped += 1) {
      if (!directory.readSync()) break
    }
    while (input.maxEntries === null || directoryEntries.length < input.maxEntries) {
      const entry = directory.readSync()
      if (!entry) break
      directoryEntries.push(entry)
    }
    truncated = directoryEntries.length === input.maxEntries && directory.readSync() !== null
  } finally {
    directory.closeSync()
  }
  const entries: HostReadableDirectorySnapshot['entries'][number][] = []
  let skippedEntries = 0
  const unreadableEntryNames: string[] = []
  for (const entry of directoryEntries) {
    if (input.skipUnsupportedEntries && (entry.isSymbolicLink() || !entry.isFile() && !entry.isDirectory())) {
      skippedEntries += 1
      if (input.reportUnsupportedEntries) unreadableEntryNames.push(entry.name)
      continue
    }
    try { entries.push(checkedDirectoryEntry(input.context, current, entry)) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      const message = error instanceof Error ? error.message : ''
      const unsupportedEntryError = Boolean(input.skipUnsupportedEntries) && (
        message === 'host_readable_directory_entry_unsupported'
        || message === 'host_readable_directory_child_reparse_rejected'
        || message.includes('reparse')
      )
      const unreadableEntryError = Boolean(input.isolateUnreadableEntries) && (
        code === 'EACCES' || code === 'EPERM' || code === 'EBUSY'
      )
      if (!unsupportedEntryError && !unreadableEntryError) throw error
      skippedEntries += 1
      if (unreadableEntryError || input.reportUnsupportedEntries) unreadableEntryNames.push(entry.name)
    }
  }
  return finishDirectorySnapshot(input.context, current, initialIdentity, entries, truncated,
    truncated ? offset + directoryEntries.length : undefined, skippedEntries, unreadableEntryNames)
}

interface DirectoryReadState {
  closed: boolean
  directory?: fs.Dir
  nextEntry?: fs.Dirent
  offset?: number
  binding?: string
  busy?: boolean
  closing?: Promise<void>
}

const directoryReadStates = new WeakMap<HostReadableDirectoryCursor, DirectoryReadState>()
function createDirectoryReadCursor(): HostReadableDirectoryCursor {
  const state: DirectoryReadState = { closed: false }
  const cursor: HostReadableDirectoryCursor = { async close() {
    state.closed = true
    if (state.directory && !state.closing) state.closing = state.directory.close()
    await state.closing
    state.directory = undefined
    state.nextEntry = undefined
  } }
  directoryReadStates.set(cursor, state)
  return cursor
}

async function readHostReadableDirectorySnapshotAsync(input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshotAsync']>[0]): Promise<HostReadableDirectorySnapshot> {
  const { current, initialIdentity, offset } = beginDirectorySnapshot(input)
  const state = input.cursor && directoryReadStates.get(input.cursor)
  const binding = JSON.stringify([normalizeFilesystemPathForComparison(current.absolutePath), initialIdentity, input.context.workspaceId,
    input.context.workspaceRoot && normalizeFilesystemPathForComparison(input.context.workspaceRoot),
    input.context.sessionId, input.context.actor, input.context.ownerRef])
  if (input.cursor && (!state || state.closed || state.busy || state.directory && (state.binding !== binding || state.offset !== offset))) {
    throw new Error('workspace_directory_cursor_invalid')
  }
  if (state) state.busy = true
  let directory: fs.Dir | undefined
  let retained = false
  try {
    if (state?.directory) {
      // The suspended handle records a position, never authority. Recheck that
      // the current caller may still open this directory before resuming it.
      const probe = await fs.promises.opendir(current.absolutePath)
      await probe.close()
      directory = state.directory
    } else {
      directory = await fs.promises.opendir(current.absolutePath)
      if (state) { state.directory = directory; state.binding = binding }
    }
    if (!directory || state?.closed) throw new Error('workspace_directory_cursor_closed')
    const entries: HostReadableDirectorySnapshot['entries'][number][] = []
    let truncated = false
    let scanned = 0
    let skippedEntries = 0
    const unreadableEntryNames: string[] = []
    // This is a scheduling batch, not a result limit. Keep Main's authority checks
    // between async reads without letting a cached directory buffer monopolize it.
    const authorizationBatchSize = 16
    if (!state || state.offset === undefined) {
      // Stateless clients and replayed historical offsets retain compatibility.
      for (let skipped = 0; skipped < offset; skipped++) {
        if (!await directory.read()) break
        if ((skipped + 1) % authorizationBatchSize === 0) await yieldToEventLoop()
      }
    }
    while (input.maxEntries === null || scanned < input.maxEntries) {
      const entry = state?.nextEntry ?? await directory.read()
      if (state) state.nextEntry = undefined
      if (!entry) break
      scanned += 1
      if (!input.skipUnsupportedEntries || (!entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))) {
        try { entries.push(checkedDirectoryEntry(input.context, current, entry)) }
        catch (error) {
          // A vanished or replaced child can invalidate pagination. Only a
          // definite per-entry access denial can be omitted here.
          const code = (error as NodeJS.ErrnoException | null)?.code
          const message = error instanceof Error ? error.message : ''
          const unsupportedEntryError = Boolean(input.skipUnsupportedEntries) && (
            message === 'host_readable_directory_entry_unsupported'
            || message === 'host_readable_directory_child_reparse_rejected'
            || message.includes('reparse')
          )
          const unreadableEntryError = Boolean(input.isolateUnreadableEntries) && (
            code === 'EACCES' || code === 'EPERM' || code === 'EBUSY'
          )
          if (!unsupportedEntryError && !unreadableEntryError) throw error
          if (unreadableEntryError || input.isolateUnreadableEntries) skippedEntries += 1
          if (unreadableEntryError || input.reportUnsupportedEntries) unreadableEntryNames.push(entry.name)
        }
      } else {
        if (input.isolateUnreadableEntries) skippedEntries += 1
        if (input.reportUnsupportedEntries) unreadableEntryNames.push(entry.name)
      }
      if (scanned % authorizationBatchSize === 0) await yieldToEventLoop()
    }
    const lookahead = scanned === input.maxEntries ? await directory.read() : null
    truncated = lookahead !== null
    if (state?.closed) throw new Error('workspace_directory_cursor_closed')
    if (!state || !truncated) {
      if (input.cursor) await input.cursor.close()
      else { await directory.close(); directory = undefined }
    }
    const result = finishDirectorySnapshot(input.context, current, initialIdentity, entries, truncated,
      truncated ? offset + scanned : undefined, skippedEntries, unreadableEntryNames)
    if (state && lookahead) {
      state.nextEntry = lookahead
      state.offset = offset + scanned
      retained = true
    }
    return result
  } finally {
    if (state) state.busy = false
    if (!retained) {
      if (input.cursor) await input.cursor.close()
      else if (directory) await directory.close()
    }
  }
}

function normalizeSnapshotExtension(value: unknown): string {
  const extension = typeof value === 'string' ? value.trim().toLocaleLowerCase() : ''
  return /^\.[a-z0-9]{1,16}$/u.test(extension) ? extension : ''
}

function normalizeSnapshotByteLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('host_readable_snapshot_byte_limit_invalid')
  }
  return value
}

async function readDescriptorChunk(
  descriptor: number,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    fs.read(descriptor, buffer, 0, length, position, (error, bytesRead) => {
      if (error) reject(error)
      else resolve(bytesRead)
    })
  })
}

async function writeDescriptorChunk(
  descriptor: number,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let written = 0
  while (written < length) {
    const bytesWritten = await new Promise<number>((resolve, reject) => {
      fs.write(
        descriptor,
        buffer,
        written,
        length - written,
        position + written,
        (error, count) => {
          if (error) reject(error)
          else resolve(count)
        },
      )
    })
    if (bytesWritten <= 0) throw new Error('host_readable_snapshot_write_stalled')
    written += bytesWritten
  }
}

async function createHostReadableFileSnapshot(input: Parameters<
  WorkspaceFilesystemAuthorityPort['createHostReadableFileSnapshot']
>[0]) {
  if (input.expectedSourceIdentity.kind !== 'file') {
    throw new Error('host_readable_snapshot_source_kind_invalid')
  }
  const maxBytes = normalizeSnapshotByteLimit(input.maxBytes)
  input.signal?.throwIfAborted()
  const extension = normalizeSnapshotExtension(input.fileExtension)
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-media-source-'))
  fs.chmodSync(temporaryDirectory, 0o700)
  const snapshotPath = path.join(temporaryDirectory, `source${extension}`)
  let disposed = false
  const dispose = () => {
    if (disposed) return
    try {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true })
      disposed = true
    } catch (error) { console.warn('[workspace media] Source snapshot cleanup failed:', error) }
  }

  try {
    const byteLength = await withCheckedHostReadableFileAsync({
      context: input.context,
      target: input.source,
      expectedIdentity: input.expectedSourceIdentity,
      read: async ({ descriptor, stats }) => {
        if (!Number.isSafeInteger(stats.size) || stats.size < 0 || stats.size > maxBytes) {
          throw new Error('host_readable_snapshot_bytes_exceeded')
        }
        input.signal?.throwIfAborted()

        const snapshotDescriptor = fs.openSync(
          snapshotPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        )
        try {
          const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, stats.size)))
          let position = 0
          while (position < stats.size) {
            input.signal?.throwIfAborted()
            const requested = Math.min(buffer.byteLength, stats.size - position)
            const bytesRead = await readDescriptorChunk(descriptor, buffer, requested, position)
            if (bytesRead <= 0) throw new Error('host_readable_snapshot_source_short_read')
            await writeDescriptorChunk(snapshotDescriptor, buffer, bytesRead, position)
            position += bytesRead
          }
          input.signal?.throwIfAborted()
          fs.fsyncSync(snapshotDescriptor)
        } finally {
          fs.closeSync(snapshotDescriptor)
        }

        const linkStats = fs.lstatSync(snapshotPath)
        const canonicalSnapshot = fs.realpathSync.native(snapshotPath)
        const snapshotStats = fs.statSync(canonicalSnapshot)
        if (
          linkStats.isSymbolicLink()
          || !snapshotStats.isFile()
          || snapshotStats.nlink !== 1
          || snapshotStats.size !== stats.size
          || normalizeFilesystemPathForComparison(path.dirname(canonicalSnapshot))
            !== normalizeFilesystemPathForComparison(temporaryDirectory)
        ) {
          throw new Error('host_readable_snapshot_identity_untrusted')
        }
        return snapshotStats.size
      },
    })

    return Object.freeze({
      absolutePath: snapshotPath,
      byteLength,
      dispose,
    })
  } catch (error) {
    dispose()
    throw error
  }
}

export function issueMainOwnedWorkspaceContext(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
  input: Readonly<{
    workspaceId?: unknown
    folderPath?: unknown
    accessMode: 'read-only' | 'workspace-write'
    sessionId?: string | null
    actor?: ToolExecutionContext['actor']
    persistence?: ToolExecutionContext['persistence']
  }>,
): ToolExecutionContext {
  const workspace = resolveMainOwnedRegisteredWorkspace(dependencies, input)
  return issueMainWorkspaceToolExecutionContext({
    workspaceId: workspace.id,
    rootPath: workspace.path,
    accessMode: input.accessMode,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.persistence ? { persistence: input.persistence } : {}),
    revalidateRegistration: () => sameRegisteredWorkspace(
      dependencies,
      workspace.id,
      workspace.path,
    ),
  })
}

/**
 * Issues filesystem authority from a session worktree that Main created and
 * still holds in its private binding table. It deliberately does not promote
 * the worktree into the Renderer-visible workspace registry.
 */
export function issueMainProvisionedSessionWorktreeContext(
  binding: Readonly<HbsMainWorkspaceBinding>,
  input: Readonly<{
    accessMode: 'read-only' | 'workspace-write'
    sessionId: string
    actor?: ToolExecutionContext['actor']
    persistence?: ToolExecutionContext['persistence']
  }>,
): ToolExecutionContext {
  const sessionId = input.sessionId.trim()
  const root = binding.roots[0]
  const revalidateBinding = () => {
    if (!sessionId || !root || !isCurrentMainProvisionedSessionWorktreeBinding({
      sessionId,
      binding,
    })) return false
    const currentPath = canonicalRealDirectory(root.registeredPath)
    return currentPath !== null
      && normalizeFilesystemPathForComparison(currentPath)
        === normalizeFilesystemPathForComparison(root.canonicalPath)
  }
  if (!revalidateBinding()) {
    throw new Error('workspace_session_worktree_binding_unavailable')
  }
  return issueMainWorkspaceToolExecutionContext({
    workspaceId: binding.workspaceId,
    rootPath: binding.canonicalPath,
    accessMode: input.accessMode,
    sessionId,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.persistence ? { persistence: input.persistence } : {}),
    revalidateRegistration: revalidateBinding,
  })
}

/**
 * Rebinds a Renderer file-operation selector to the exact private worktree
 * binding that Main created for the session. All redundant Renderer fields
 * must agree with that binding; none of them can create authority on its own.
 */
export function resolveMainProvisionedSessionWorktreeWorkspace(input: Readonly<{
  sessionId?: unknown
  workspaceId?: unknown
  folderPath?: unknown
  workspaceRoot?: unknown
  accessMode: 'read-only' | 'workspace-write'
  actor?: ToolExecutionContext['actor']
  persistence?: ToolExecutionContext['persistence']
}>): Readonly<{
  workspace: WorkspaceEntry & { path: string }
  context: ToolExecutionContext
}> {
  const sessionId = normalizedId(input.sessionId)
  const workspaceId = normalizedId(input.workspaceId)
  const folderPath = canonicalRealDirectory(input.folderPath)
  const workspaceRoot = canonicalRealDirectory(input.workspaceRoot)
  if (!sessionId || !workspaceId || !folderPath || !workspaceRoot) {
    throw new Error('workspace_session_worktree_selector_invalid')
  }

  const binding = resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)
  const root = binding?.roots[0]
  if (
    !binding
    || binding.roots.length !== 1
    || !root
    || binding.workspaceId !== workspaceId
    || root.workspaceId !== workspaceId
    || normalizeFilesystemPathForComparison(folderPath)
      !== normalizeFilesystemPathForComparison(binding.canonicalPath)
    || normalizeFilesystemPathForComparison(workspaceRoot)
      !== normalizeFilesystemPathForComparison(binding.canonicalPath)
  ) {
    throw new Error('workspace_session_worktree_selector_not_bound')
  }

  const context = issueMainProvisionedSessionWorktreeContext(binding, {
    accessMode: input.accessMode,
    sessionId,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.persistence ? { persistence: input.persistence } : {}),
  })
  const workspace = Object.freeze({
    id: workspaceId,
    name: workspaceId,
    path: binding.canonicalPath,
    branch: '',
    kind: 'worktree' as const,
    sessionId,
  })
  return Object.freeze({ workspace, context })
}

export function createMainOwnedWorkspaceFilesystemAuthorityPort(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
): WorkspaceFilesystemAuthorityPort {
  return Object.freeze({
    isCurrentContext: isCurrentMainWorkspaceToolExecutionContext,
    releaseContext: releaseMainWorkspaceToolExecutionContext,
    resolvePathWithinToolExecutionContext,
    revalidateResolvedToolExecutionMutationPath,
    resolveHostWorkspaceWriteContext: ({
      folderPath,
      sessionId,
      workspaceId,
      workspaceRoot,
    }: {
      folderPath: string
      sessionId?: string | null
      workspaceId?: string | null
      workspaceRoot?: string | null
    }) => {
      try {
        return issueMainOwnedWorkspaceContext(dependencies, {
          folderPath,
          accessMode: 'workspace-write',
          sessionId,
        })
      } catch {
        try {
          return resolveMainProvisionedSessionWorktreeWorkspace({
            folderPath,
            sessionId,
            workspaceId,
            workspaceRoot,
            accessMode: 'workspace-write',
            persistence: 'workspace',
          }).context
        } catch {
          try {
            if (!sessionId) return null
            const binding = resolveMainSessionExecutionDirectory(sessionId, { create: false })
            if (binding.workspaceId !== workspaceId || !workspaceRoot
              || normalizeFilesystemPathForComparison(folderPath) !== normalizeFilesystemPathForComparison(binding.canonicalPath)
              || normalizeFilesystemPathForComparison(workspaceRoot) !== normalizeFilesystemPathForComparison(binding.canonicalPath)) return null
            return issueMainSessionDirectoryContext(binding, { sessionId, accessMode: 'workspace-write', persistence: 'workspace' })
          } catch { return null }
        }
      }
    },
    normalizeFilesystemPathForComparison,
    captureHostAuthorizedPathIdentity,
    captureHostReadableFileIdentity,
    captureHostReadablePathIdentity,
    readHostReadableFile,
    async readHostReadableFileAsync(input: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableFileAsync']>[0]): Promise<Buffer> {
      if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) throw new Error('host_readable_file_byte_limit_invalid')
      return withCheckedHostReadableFileAsync({ ...input, read: async ({ descriptor, stats }) => {
        if (stats.size > input.maxBytes) throw new Error('host_readable_file_bytes_exceeded')
        return new Promise<Buffer>((resolve, reject) => fs.readFile(descriptor, (error, bytes) => error ? reject(error) : resolve(bytes)))
      } })
    },
    readHostReadableDirectorySnapshot,
    createDirectoryReadCursor,
    readHostReadableDirectorySnapshotAsync,
    createHostReadableFileSnapshot,
    copyHostAuthorizedFile,
    copyHostAuthorizedFileAsync,
    copyHostAuthorizedTree,
    createHostAuthorizedDirectory,
    removeHostAuthorizedPath,
    removeHostAuthorizedPathAsync,
    renameHostAuthorizedPath,
    trashHostAuthorizedPath,
    writeHostAuthorizedFile,
    writeHostAuthorizedFileAsync,
  })
}

export function createMainOwnedWorkspaceReadContext(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
  input: Readonly<{
    workspaceId?: unknown
    folderPath?: unknown
    sessionId?: string | null
    actor?: ToolExecutionContext['actor']
    persistence?: ToolExecutionContext['persistence']
  }>,
): ToolExecutionContext {
  return issueMainOwnedWorkspaceContext(dependencies, {
    ...input,
    accessMode: 'read-only',
  })
}

export function createMainOwnedWorkspaceSidecarAuthorityHost(
  dependencies: MainOwnedWorkspaceAuthorityDependencies,
): WorkspaceSidecarAuthorityHost {
  const host: WorkspaceSidecarAuthorityHost = {
    createReadContext: (workspaceRoot) => createMainOwnedWorkspaceReadContext(
      dependencies,
      { folderPath: workspaceRoot, actor: 'system', persistence: 'workspace' },
    ),
    resolveHostWorkspaceWriteContext: (workspaceRoot) => {
      try {
        return issueMainOwnedWorkspaceContext(dependencies, {
          folderPath: workspaceRoot,
          accessMode: 'workspace-write',
          actor: 'system',
          persistence: 'workspace',
        })
      } catch {
        return null
      }
    },
    resolvePath: resolvePathWithinToolExecutionContext,
    revalidateMutationPath: (context, resolvedPath) => (
      revalidateResolvedToolExecutionMutationPath(context, resolvedPath, 'write')
    ),
    normalizePathForComparison: normalizeFilesystemPathForComparison,
  }
  return Object.freeze(host)
}
