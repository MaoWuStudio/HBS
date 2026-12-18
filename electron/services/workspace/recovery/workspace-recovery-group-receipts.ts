// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { fstatSync } from 'node:fs'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFileRecoveryRecord } from '@shared/workspace/workspaceFiles'
import { withCheckedHostReadableFile } from '../../sandbox/filesystem/host-authorized-file-read'
import { getWorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import { ensureWorkspaceSidecarDirectorySync, resolveWorkspaceSidecarMutationPath, resolveWorkspaceSidecarReadPath } from '../sidecars/workspace-sidecar-authority'

const field = 'groupRestoreReceiptV1'
const pending = new WeakMap<WorkspaceFileRecoveryRecord, string>()
export function pendingGroupRestore(record: WorkspaceFileRecoveryRecord): string | undefined { return pending.get(record) }
type MarkedRecord = WorkspaceFileRecoveryRecord & { groupRestoreReceiptV1: string }

export function groupRestoreToken(record: WorkspaceFileRecoveryRecord): string | undefined {
  if (!(field in record)) return undefined
  const token = record[field]
  return typeof token === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(token) ? token : undefined
}

export function markGroupRestore(record: WorkspaceFileRecoveryRecord, token: string): WorkspaceFileRecoveryRecord {
  // A previously published batch keeps its claim, including across restart.
  // Future marker formats also survive a rewrite verbatim.
  if (field in record) return record
  return { ...record, [field]: token } as MarkedRecord
}

export function unmarkGroupRestore(record: WorkspaceFileRecoveryRecord): WorkspaceFileRecoveryRecord {
  const { [field]: _token, ...original } = record as MarkedRecord
  return original
}

function receiptPath(record: WorkspaceFileRecoveryRecord, token: string) {
  return `.hongbaoshu/file-recovery/items/${record.id}/restore-${token}.json`
}

const digest = (record: WorkspaceFileRecoveryRecord) => createHash('sha256').update(JSON.stringify(record)).digest('hex')

/** The adjacent receipt commits exactly one physical restore. A restart can fold it
 * over its original row even if the final index compaction never happened. */
export function projectGroupRestoreReceipt(workspacePath: string, context: ToolExecutionContext | undefined, record: WorkspaceFileRecoveryRecord): WorkspaceFileRecoveryRecord {
  const token = groupRestoreToken(record)
  if (!token) return record
  const target = resolveWorkspaceSidecarReadPath({ workspacePath, context, relativePath: receiptPath(record, token) })
  if (!target.identity.exists) return record
  const port = getWorkspaceFilesystemAuthorityPort()
  const expectedIdentity = port.captureHostReadableFileIdentity({ context: target.context, target: target.resolved })
  const raw = port.readHostReadableFile({ context: target.context, target: target.resolved, expectedIdentity, maxBytes: Math.max(1, Number(expectedIdentity.byteLength)) })
  const value: unknown = JSON.parse(raw.toString('utf8'))
  if (!value || typeof value !== 'object' || !('expected' in value) || typeof value.expected !== 'string') throw new Error('workspace_file_recovery_receipt_invalid')
  if (value.expected !== digest(record)) {
    pending.set(record, '分组恢复回执与当前历史记录不一致，请核对文件及其恢复副本。')
    return record
  }
  const action = 'action' in value ? value.action : 'restore'
  if (action !== 'restore' && action !== 'redo') throw new Error('workspace_file_recovery_receipt_invalid')
  const completed = (at: string) => ({ ...unmarkGroupRestore(record),
    restoredAt: action === 'restore' ? at : null, redoneAt: action === 'redo' ? at : null })
  if ('phase' in value && value.phase === 'intent') {
    if (!('startedAt' in value) || typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) throw new Error('workspace_file_recovery_receipt_invalid')
    // Undo-to-missing has an independently verifiable postcondition. Other
    // interrupted mutations have no proof of which copy/replacement committed.
    if (action === 'restore' ? record.beforeState === 'missing' : record.afterState === 'missing' || !record.afterState && record.operation === 'delete') {
      const targetPath = action === 'restore' ? record.path : record.destinationPath ?? record.path
      const resolved = port.resolvePathWithinToolExecutionContext(target.context, targetPath, 'read')
      try { port.captureHostReadablePathIdentity({ context: target.context, target: resolved, allowedKinds: ['file', 'directory'] }) }
      catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          return completed(value.startedAt)
        }
      }
    }
    pending.set(record, '上次分组恢复已开始，但未写入完成回执。请核对当前文件和恢复副本，已保留两者。')
    return record
  }
  const completedAt = 'completedAt' in value ? value.completedAt : !('action' in value) && 'restoredAt' in value ? value.restoredAt : undefined
  if (('phase' in value && value.phase !== 'complete') || typeof completedAt !== 'string' || !Number.isFinite(Date.parse(completedAt))) throw new Error('workspace_file_recovery_receipt_invalid')
  return completed(completedAt)
}

export function beginGroupRestoreReceipt(workspacePath: string, context: ToolExecutionContext, record: WorkspaceFileRecoveryRecord, token: string, action: 'restore' | 'redo') {
  ensureWorkspaceSidecarDirectorySync({ workspacePath, context, relativePath: `.hongbaoshu/file-recovery/items/${record.id}` })
  const target = resolveWorkspaceSidecarMutationPath({ workspacePath, context, relativePath: receiptPath(record, token) })
  return getWorkspaceFilesystemAuthorityPort().writeHostAuthorizedFile({ context, target: target.resolved, expectedIdentity: null,
    newFileModePolicy: 'private', content: JSON.stringify({ expected: digest(record), action, phase: 'intent', startedAt: new Date().toISOString() }) }).committedIdentity
}

export function commitGroupRestoreReceipt(workspacePath: string, context: ToolExecutionContext, record: WorkspaceFileRecoveryRecord, token: string, completedAt: string,
  intent: ReturnType<typeof beginGroupRestoreReceipt>, action: 'restore' | 'redo') {
  const target = resolveWorkspaceSidecarMutationPath({ workspacePath, context, relativePath: receiptPath(record, token) })
  return getWorkspaceFilesystemAuthorityPort().writeHostAuthorizedFile({ context, target: target.resolved, expectedIdentity: intent,
    newFileModePolicy: 'private', content: JSON.stringify({ expected: digest(record), action, phase: 'complete', completedAt }) }).committedIdentity
}

/** Membership may be reused only while the exact checked index has not changed.
 * Treat both a physical replacement and an in-place rewrite as a new revision. */
export function recoveryIndexVersion(workspacePath: string, context: ToolExecutionContext): string {
  const index = resolveWorkspaceSidecarReadPath({ workspacePath, context, relativePath: '.hongbaoshu/file-recovery/index.json' })
  if (!index.identity.exists) return ''
  return withCheckedHostReadableFile({ context, target: index.resolved, read: ({ descriptor }) => {
    const stats = fstatSync(descriptor, { bigint: true })
    return [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.mode, stats.size, stats.nlink].join(':')
  } })
}

export function clearGroupRestoreReceipt(workspacePath: string, context: ToolExecutionContext, id: string, token: string,
  expectedIdentity: ReturnType<typeof commitGroupRestoreReceipt>): void {
  const target = resolveWorkspaceSidecarMutationPath({ workspacePath, context, relativePath: `.hongbaoshu/file-recovery/items/${id}/restore-${token}.json` })
  getWorkspaceFilesystemAuthorityPort().removeHostAuthorizedPath({ context, target: target.resolved, expectedIdentity })
}
