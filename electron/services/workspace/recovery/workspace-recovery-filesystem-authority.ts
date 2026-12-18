// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'

import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  getWorkspaceFilesystemAuthorityPort,
  type HostAuthorizedPathIdentity,
  type HostReadableDirectorySnapshot,
  type WorkspaceFilesystemAuthorityPort,
} from '../files/workspace-filesystem-authority-port'
import {
  resolveWorkspaceSidecarMutationPath,
  resolveWorkspaceSidecarReadPath,
} from '../sidecars/workspace-sidecar-authority'

type RecoveryTransfer =
  | { directory: Parameters<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>[0] }
  | { yieldToMain: true }
  | { write: Parameters<WorkspaceFilesystemAuthorityPort['writeHostAuthorizedFile']>[0]; committed?: (identity: HostAuthorizedPathIdentity) => void }
  | { copy: Parameters<WorkspaceFilesystemAuthorityPort['copyHostAuthorizedFile']>[0] }
export type RecoveryTransfers<T> = Generator<RecoveryTransfer, T, HostReadableDirectorySnapshot | undefined>

// Synchronous Documents callers and async IPC use the same CAS, mode and cleanup sequence.
export function runRecoveryTransfers<T>(steps: RecoveryTransfers<T>): T {
  const port = getWorkspaceFilesystemAuthorityPort()
  let step = steps.next()
  while (!step.done) {
    let directory: HostReadableDirectorySnapshot | undefined
    try {
      if ('directory' in step.value) directory = port.readHostReadableDirectorySnapshot(step.value.directory)
      else if ('yieldToMain' in step.value) { /* Synchronous callers retain their ordering. */ }
      else if ('copy' in step.value) port.copyHostAuthorizedFile(step.value.copy)
      else {
        const result = port.writeHostAuthorizedFile(step.value.write)
        step.value.committed?.(result.committedIdentity)
      }
    } catch (error) { step = steps.throw(error); continue }
    step = steps.next(directory)
  }
  return step.value
}

export async function runRecoveryTransfersAsync<T>(steps: RecoveryTransfers<T>): Promise<T> {
  const port = getWorkspaceFilesystemAuthorityPort()
  let step = steps.next()
  let checks = 0
  while (!step.done) {
    let directory: HostReadableDirectorySnapshot | undefined
    try {
      if ('directory' in step.value) directory = await port.readHostReadableDirectorySnapshotAsync(step.value.directory)
      else if ('yieldToMain' in step.value) {
        if (++checks % 16 === 0) await yieldToEventLoop()
      }
      else if ('copy' in step.value) await port.copyHostAuthorizedFileAsync(step.value.copy)
      else {
        const result = await port.writeHostAuthorizedFileAsync(step.value.write)
        step.value.committed?.(result.committedIdentity)
      }
    } catch (error) { step = steps.throw(error); continue }
    step = steps.next(directory)
  }
  return step.value
}

interface WorkspaceRecoverySourceEntry {
  relativePath: string
  target: ResolvedToolExecutionPath
  identity: HostAuthorizedPathIdentity
}

export interface WorkspaceRecoverySourceCapture {
  context: ToolExecutionContext
  source: ResolvedToolExecutionPath
  identity: HostAuthorizedPathIdentity
  kind: 'file' | 'folder'
  byteLength: number
  fileCount: number
  entries: readonly WorkspaceRecoverySourceEntry[]
}

function normalizeForCompare(value: string): string {
  return getWorkspaceFilesystemAuthorityPort().normalizeFilesystemPathForComparison(value)
}

function sameStableIdentity(
  left: HostAuthorizedPathIdentity,
  right: HostAuthorizedPathIdentity,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.mode === right.mode
    && left.kind === right.kind
}

export function requireSameStableIdentity(
  expected: HostAuthorizedPathIdentity,
  actual: HostAuthorizedPathIdentity,
  reason: string,
): void {
  if (!sameStableIdentity(expected, actual)) throw new Error(reason)
}

function resolveExactPath(
  context: ToolExecutionContext,
  requestedPath: string,
  mode: 'read' | 'write',
  reason: string,
): ResolvedToolExecutionPath {
  const requested = path.resolve(requestedPath)
  const resolved = getWorkspaceFilesystemAuthorityPort()
    .resolvePathWithinToolExecutionContext(context, requested, mode)
  if (normalizeForCompare(requested) !== normalizeForCompare(resolved.absolutePath)) {
    throw new Error(reason)
  }
  return resolved
}

function safeIdentityByteLength(identity: HostAuthorizedPathIdentity): number {
  const value = Number(identity.byteLength)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('workspace_recovery_source_size_invalid')
  }
  return value
}

export function captureWorkspaceRecoverySource(input: Parameters<typeof captureWorkspaceRecoverySourceSteps>[0]): WorkspaceRecoverySourceCapture {
  return runRecoveryTransfers(captureWorkspaceRecoverySourceSteps(input))
}

export function* captureWorkspaceRecoverySourceSteps(input: {
  context: ToolExecutionContext
  sourceAbsolutePath: string
}): RecoveryTransfers<WorkspaceRecoverySourceCapture> {
  const port = getWorkspaceFilesystemAuthorityPort()
  const source = resolveExactPath(
    input.context,
    input.sourceAbsolutePath,
    'read',
    'workspace_recovery_source_reparse_rejected',
  )
  const identity = port.captureHostReadablePathIdentity({
    context: input.context,
    target: source,
    allowedKinds: ['file', 'directory'],
  })
  const entries: WorkspaceRecoverySourceEntry[] = []
  let byteLength = 0
  let fileCount = 0

  function* visit(
    target: ResolvedToolExecutionPath,
    relativePath: string,
    expectedIdentity: HostAuthorizedPathIdentity,
  ): RecoveryTransfers<void> {
    yield { yieldToMain: true }
    const current = resolveExactPath(
      input.context,
      target.absolutePath,
      'read',
      'workspace_recovery_source_child_reparse_rejected',
    )
    const currentIdentity = port.captureHostReadablePathIdentity({
      context: input.context,
      target: current,
      allowedKinds: [expectedIdentity.kind],
    })
    requireSameStableIdentity(
      expectedIdentity,
      currentIdentity,
      'workspace_recovery_source_changed_during_capture',
    )
    entries.push({ relativePath, target: current, identity: currentIdentity })

    if (currentIdentity.kind === 'file') {
      fileCount += 1
      byteLength += safeIdentityByteLength(currentIdentity)
      return
    }

    const directorySnapshot = yield { directory: {
      context: input.context,
      target: current,
      expectedIdentity: currentIdentity,
      maxEntries: null,
    } }
    if (!directorySnapshot || directorySnapshot.truncated) {
      throw new Error('workspace_recovery_source_directory_incomplete')
    }
    for (const child of directorySnapshot.entries) {
      yield* visit(
        child.target,
        relativePath ? path.join(relativePath, child.name) : child.name,
        child.identity,
      )
    }
    const finalIdentity = port.captureHostReadablePathIdentity({
      context: input.context,
      target: current,
      allowedKinds: ['directory'],
    })
    requireSameStableIdentity(
      currentIdentity,
      finalIdentity,
      'workspace_recovery_source_directory_changed_during_capture',
    )
  }

  yield* visit(source, '', identity)
  return {
    context: input.context,
    source,
    identity,
    kind: identity.kind === 'directory' ? 'folder' : 'file',
    byteLength,
    fileCount,
    entries: Object.freeze(entries),
  }
}

function* verifyCapturedSource(capture: WorkspaceRecoverySourceCapture): RecoveryTransfers<void> {
  const port = getWorkspaceFilesystemAuthorityPort()
  for (const entry of capture.entries) {
    yield { yieldToMain: true }
    const current = resolveExactPath(
      capture.context,
      entry.target.absolutePath,
      'read',
      'workspace_recovery_source_reparse_rejected',
    )
    const identity = port.captureHostReadablePathIdentity({
      context: capture.context,
      target: current,
      allowedKinds: [entry.identity.kind],
    })
    requireSameStableIdentity(
      entry.identity,
      identity,
      'workspace_recovery_source_changed_before_snapshot_commit',
    )
  }
}

function resolveSnapshotTarget(
  context: ToolExecutionContext,
  snapshotRoot: ResolvedToolExecutionPath,
  relativePath: string,
): ResolvedToolExecutionPath {
  const requestedPath = relativePath
    ? path.join(snapshotRoot.absolutePath, relativePath)
    : snapshotRoot.absolutePath
  const relative = path.relative(snapshotRoot.absolutePath, requestedPath)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('workspace_recovery_snapshot_target_escape_rejected')
  }
  return resolveExactPath(
    context,
    requestedPath,
    'write',
    'workspace_recovery_snapshot_target_reparse_rejected',
  )
}

export function resolveRecoveryModeManifestRelativePath(snapshotRelativePath: string): string | null {
  const segments = snapshotRelativePath.replace(/\\/gu, '/').split('/').filter(Boolean)
  if (
    segments.length !== 6
    || segments[0] !== '.hongbaoshu'
    || segments[1] !== 'file-recovery'
    || segments[2] !== 'items'
    || !segments[3]
    || (segments[4] !== 'payload' && segments[4] !== 'payload-after')
    || !segments[5]
  ) {
    return null
  }
  return `.hongbaoshu/file-recovery/items/${segments[3]}/${segments[4]}-modes.json`
}

function* writeWorkspaceRecoverySnapshotModes(input: {
  workspacePath: string
  snapshotRelativePath: string
  context: ToolExecutionContext
  entries: Readonly<Record<string, string>>
}): RecoveryTransfers<void> {
  const manifestRelativePath = resolveRecoveryModeManifestRelativePath(input.snapshotRelativePath)
  if (!manifestRelativePath || Object.keys(input.entries).length === 0) return
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: manifestRelativePath,
    context: input.context,
  })
  const port = getWorkspaceFilesystemAuthorityPort()
  const expectedIdentity = target.identity.exists
    ? port.captureHostAuthorizedPathIdentity({
        context: input.context,
        target: target.resolved,
        allowedKinds: ['file'],
      })
    : null
  yield { write: {
    context: input.context,
    target: target.resolved,
    expectedIdentity,
    newFileModePolicy: 'private',
    content: JSON.stringify({ version: 1, entries: input.entries }),
  } }
}

export function readWorkspaceRecoverySnapshotModes(input: {
  workspacePath: string
  snapshotRelativePath: string
  context?: ToolExecutionContext
}): ReadonlyMap<string, string> | null {
  const manifestRelativePath = resolveRecoveryModeManifestRelativePath(input.snapshotRelativePath)
  if (!manifestRelativePath) return null
  let target: ReturnType<typeof resolveWorkspaceSidecarReadPath>
  try {
    target = resolveWorkspaceSidecarReadPath({
      workspacePath: input.workspacePath,
      relativePath: manifestRelativePath,
      context: input.context,
    })
  } catch {
    return null
  }
  if (!target.identity.exists || !target.identity.isFile) return null
  try {
    const port = getWorkspaceFilesystemAuthorityPort()
    const expectedIdentity = port.captureHostReadableFileIdentity({
      context: target.context,
      target: target.resolved,
    })
    const raw = port.readHostReadableFile({
      context: target.context,
      target: target.resolved,
      expectedIdentity,
      maxBytes: Math.max(1, Number(expectedIdentity.byteLength)),
    }).toString('utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const entries = (parsed as { entries?: unknown }).entries
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null
    const map = new Map<string, string>()
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof value === 'string' && /^\d+$/u.test(value)) {
        map.set(key.replace(/\\/gu, '/'), value)
      }
    }
    return map.size > 0 ? map : null
  } catch {
    return null
  }
}

export function* copyWorkspaceRecoverySource(input: {
  workspacePath: string
  snapshotRelativePath: string
  context: ToolExecutionContext
  capture: WorkspaceRecoverySourceCapture
}): RecoveryTransfers<void> {
  if (input.capture.context !== input.context) {
    throw new Error('workspace_recovery_context_mismatch')
  }
  const port = getWorkspaceFilesystemAuthorityPort()
  const snapshot = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: input.snapshotRelativePath,
    context: input.context,
  })
  if (snapshot.identity.exists) {
    throw new Error('workspace_recovery_snapshot_target_already_exists')
  }

  // Complete source preflight before the first target directory or file is created.
  yield* verifyCapturedSource(input.capture)
  const recordedModes: Record<string, string> = {}
  for (const entry of input.capture.entries) {
    if (typeof entry.identity.mode === 'string' && /^\d+$/u.test(entry.identity.mode)) {
      recordedModes[entry.relativePath.replace(/\\/gu, '/')] = entry.identity.mode
    }
  }
  const modes = writeWorkspaceRecoverySnapshotModes({
    workspacePath: input.workspacePath, snapshotRelativePath: input.snapshotRelativePath,
    context: input.context, entries: recordedModes,
  })
  const fileReceipt = input.capture.kind === 'file' && path.basename(path.dirname(input.snapshotRelativePath)) === 'payload-after'
  if (fileReceipt) yield* modes
  for (const entry of input.capture.entries) {
    yield { yieldToMain: true }
    const target = resolveSnapshotTarget(input.context, snapshot.resolved, entry.relativePath)
    if (entry.identity.kind === 'directory') {
      port.createHostAuthorizedDirectory({ context: input.context, target })
    } else {
      yield { copy: {
        context: input.context,
        sourceContext: input.capture.context,
        source: entry.target,
        target,
        expectedSourceIdentity: entry.identity,
        expectedTargetIdentity: null,
      } }
    }
  }
  yield* verifyCapturedSource(input.capture)
  if (!fileReceipt) yield* modes
}

export function* writePinnedWorkspaceRecoveryFile(input: {
  workspacePath: string
  snapshotRelativePath: string
  context: ToolExecutionContext
  content: Buffer
  preservedSourceIdentity?: HostAuthorizedPathIdentity | null
}): RecoveryTransfers<void> {
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: input.snapshotRelativePath,
    context: input.context,
  })
  if (target.identity.exists) {
    throw new Error('workspace_recovery_snapshot_target_already_exists')
  }
  if (typeof input.preservedSourceIdentity?.mode === 'string' && /^\d+$/u.test(input.preservedSourceIdentity.mode)) {
    yield* writeWorkspaceRecoverySnapshotModes({
      workspacePath: input.workspacePath,
      snapshotRelativePath: input.snapshotRelativePath,
      context: input.context,
      entries: { '': input.preservedSourceIdentity.mode },
    })
  }
  yield { write: {
    context: input.context,
    target: target.resolved,
    expectedIdentity: null,
    newFileModePolicy: 'private',
    content: input.content,
  } }
}

export function readWorkspaceRecoveryIndex(input: {
  workspacePath: string
  context?: ToolExecutionContext
}): string | null {
  const target = resolveWorkspaceSidecarReadPath({
    workspacePath: input.workspacePath,
    relativePath: '.hongbaoshu/file-recovery/index.json',
    context: input.context,
  })
  if (!target.identity.exists) return null
  if (!target.identity.isFile) throw new Error('workspace_file_recovery_index_not_regular')
  const port = getWorkspaceFilesystemAuthorityPort()
  const expectedIdentity = port.captureHostReadableFileIdentity({
    context: target.context,
    target: target.resolved,
  })
  return port.readHostReadableFile({
    context: target.context,
    target: target.resolved,
    expectedIdentity,
    maxBytes: Math.max(1, Number(expectedIdentity.byteLength)),
  }).toString('utf8')
}

export function* writeWorkspaceRecoveryIndex(input: {
  workspacePath: string
  context: ToolExecutionContext
  content: string
  expectedContent: string | null
}): RecoveryTransfers<void> {
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: '.hongbaoshu/file-recovery/index.json',
    context: input.context,
  })
  const port = getWorkspaceFilesystemAuthorityPort()
  const expectedIdentity = target.identity.exists
    ? port.captureHostAuthorizedPathIdentity({
        context: input.context,
        target: target.resolved,
        allowedKinds: ['file'],
      })
    : null
  const current = expectedIdentity ? port.readHostReadableFile({
    context: input.context,
    target: target.resolved,
    expectedIdentity,
    maxBytes: Math.max(1, Number(expectedIdentity.byteLength)),
  }).toString('utf8') : null
  if (current !== input.expectedContent) throw new Error('workspace_file_recovery_index_changed')
  yield { write: {
    context: input.context,
    target: target.resolved,
    expectedIdentity,
    newFileModePolicy: 'private',
    content: input.content,
  } }
}

export function removeWorkspaceRecoveryTree(input: {
  workspacePath: string
  relativePath: string
  context: ToolExecutionContext
  expectedToken?: string
}): boolean {
  const target = resolveWorkspaceSidecarMutationPath({
    workspacePath: input.workspacePath,
    relativePath: input.relativePath,
    context: input.context,
  })
  if (!target.identity.exists) return false
  const port = getWorkspaceFilesystemAuthorityPort()
  const expectedIdentity = port.captureHostAuthorizedPathIdentity({
    context: input.context,
    target: target.resolved,
    allowedKinds: ['file', 'directory'],
  })
  if (
    input.expectedToken !== undefined
    && !matchesRecoveryTreeIdentityToken(input.expectedToken, expectedIdentity)
  ) {
    throw new Error('workspace_file_recovery_prune_target_changed')
  }
  port.removeHostAuthorizedPath({
    context: input.context,
    target: target.resolved,
    expectedIdentity,
  })
  return true
}

function recoveryTreeIdentityToken(identity: HostAuthorizedPathIdentity): string {
  return JSON.stringify([
    identity.deviceId, identity.fileId, identity.birthtimeNs, identity.modifiedAtNs,
    identity.byteLength, identity.linkCount, identity.kind, identity.mode ?? null,
  ])
}

function matchesRecoveryTreeIdentityToken(
  expectedToken: string,
  actual: HostAuthorizedPathIdentity,
): boolean {
  if (recoveryTreeIdentityToken(actual) === expectedToken) return true
  const legacyToken = JSON.stringify([
    actual.deviceId, actual.fileId, actual.birthtimeNs, actual.modifiedAtNs,
    actual.byteLength, actual.linkCount, actual.kind,
  ])
  return legacyToken === expectedToken
}

export function captureWorkspaceRecoveryTreeIdentity(input: {
  workspacePath: string
  relativePath: string
  context: ToolExecutionContext
}): string | null {
  const target = resolveWorkspaceSidecarMutationPath(input)
  if (!target.identity.exists) return null
  return recoveryTreeIdentityToken(getWorkspaceFilesystemAuthorityPort().captureHostAuthorizedPathIdentity({
    context: input.context,
    target: target.resolved,
    allowedKinds: ['directory'],
  }))
}

export function cleanupWorkspaceRecoverySnapshotItem(input: {
  workspacePath: string
  snapshotRelativePath: string
  context: ToolExecutionContext
}): void {
  const segments = input.snapshotRelativePath.replace(/\\/g, '/').split('/').filter(Boolean)
  if (
    segments.length < 4
    || segments[0] !== '.hongbaoshu'
    || segments[1] !== 'file-recovery'
    || segments[2] !== 'items'
    || !segments[3]
  ) return
  try {
    removeWorkspaceRecoveryTree({
      workspacePath: input.workspacePath,
      relativePath: segments.slice(0, 4).join('/'),
      context: input.context,
    })
  } catch {
    // Never chase a recovery path that no longer retains its checked identity.
  }
}

export function pruneWorkspaceRecoveryItems(input: {
  workspacePath: string
  removedIds: ReadonlySet<string>
  context: ToolExecutionContext
}): void {
  // Only records retired by this index update are eligible for deletion. An
  // unindexed payload may be recovery material from an interrupted update.
  for (const id of input.removedIds) {
    removeWorkspaceRecoveryTree({
      workspacePath: input.workspacePath,
      relativePath: `.hongbaoshu/file-recovery/items/${id}`,
      context: input.context,
    })
  }
}
