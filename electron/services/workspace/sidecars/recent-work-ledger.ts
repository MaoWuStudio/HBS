// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { WorkspaceRecentWorkEntry, WorkspaceRecentWorkEntryKind } from '@shared/workspace/workspaceFiles'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { getWorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import { ensureWorkspaceSidecarDirectorySync, resolveWorkspaceSidecarReadPath, type WorkspaceSidecarReadPath } from './workspace-sidecar-authority'
import { readBoundedWorkspaceSidecarJsonSync } from './bounded-workspace-sidecar-json'

const LEGACY_LEDGER = '.hongbaoshu/recent-work/ledger.json'
const RECORDS_DIRECTORY = '.hongbaoshu/recent-work/entries'
const ENTRY_KINDS = new Set<WorkspaceRecentWorkEntryKind>([
  'file-operation', 'file-recovery-snapshot', 'file-recovery-restore', 'file-recovery-redo', 'file-recovery-clear',
])

function auditRead(reasonCode: string): void {
  console.warn('[RecentWorkLedger] Record unavailable; original retained', { reasonCode })
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isEntry(value: unknown): value is WorkspaceRecentWorkEntry {
  if (!record(value) || typeof value.id !== 'string' || !value.id || typeof value.createdAt !== 'string'
    || typeof value.workspacePath !== 'string' || !ENTRY_KINDS.has(value.kind as WorkspaceRecentWorkEntryKind)) return false
  const textFields = ['actor', 'source', 'sessionId', 'workspaceId', 'operationGroupId', 'toolCallId', 'operation',
    'path', 'absolutePath', 'entryKind', 'previousPath', 'previousAbsolutePath', 'recoveryId', 'summary']
  if (textFields.some(key => value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string')) return false
  return value.affectedPaths === undefined || Array.isArray(value.affectedPaths) && value.affectedPaths.every(item =>
    record(item) && typeof item.path === 'string'
      && (item.previousPath === undefined || item.previousPath === null || typeof item.previousPath === 'string'))
}

function readValue(authorized: WorkspaceSidecarReadPath): unknown {
  const result = readBoundedWorkspaceSidecarJsonSync(authorized, null)
  if (result.ok) return result.value
  if (result.reasonCode !== 'workspace_sidecar_not_found') auditRead(result.reasonCode)
  return undefined
}

export function createRecentWorkEntryId(kind: WorkspaceRecentWorkEntryKind): string {
  return `${kind}-${randomUUID()}`
}

/** The old array remains read-only. New records never depend on rewriting it. */
export function loadRecentWorkLedger(folderPath: string, context?: ToolExecutionContext | null): WorkspaceRecentWorkEntry[] {
  const entries: WorkspaceRecentWorkEntry[] = []
  const root = resolveWorkspaceSidecarReadPath({ workspacePath: folderPath, relativePath: RECORDS_DIRECTORY, context })
  if (root.identity.exists) {
    const authority = getWorkspaceFilesystemAuthorityPort()
    const expectedIdentity = authority.captureHostReadablePathIdentity({ context: root.context, target: root.resolved, allowedKinds: ['directory'] })
    const snapshot = authority.readHostReadableDirectorySnapshot({ context: root.context, target: root.resolved,
      expectedIdentity, maxEntries: null, skipUnsupportedEntries: true, isolateUnreadableEntries: true })
    if (snapshot.skippedEntryCount) auditRead('recent_work_entries_unreadable')
    for (const entry of [...snapshot.entries].sort((left, right) => right.name.localeCompare(left.name))) {
      if (entry.identity.kind !== 'file' || !/^\d{24}-[\da-f-]{36}\.json$/u.test(entry.name)) continue
      const value = readValue(resolveWorkspaceSidecarReadPath({ workspacePath: folderPath,
        relativePath: `${RECORDS_DIRECTORY}/${entry.name}`, context: root.context }))
      if (record(value) && value.version === 1 && isEntry(value.entry)) entries.push(value.entry)
      else if (value !== undefined) auditRead('recent_work_entry_invalid')
    }
  }
  const legacy = readValue(resolveWorkspaceSidecarReadPath({ workspacePath: folderPath, relativePath: LEGACY_LEDGER, context }))
  if (Array.isArray(legacy)) {
    for (const entry of legacy) {
      if (isEntry(entry)) entries.push(entry)
      else auditRead('recent_work_entry_invalid')
    }
  } else if (legacy !== undefined) auditRead('recent_work_ledger_payload_invalid')
  return entries
}

let lastEntryOrder = 0n

export function appendRecentWorkEntry(
  folderPath: string,
  entry: WorkspaceRecentWorkEntry,
  options: { context?: ToolExecutionContext | null } = {},
): void {
  if (!isEntry(entry)) throw new Error('recent_work_entry_invalid')
  const root = ensureWorkspaceSidecarDirectorySync({ workspacePath: folderPath, relativePath: RECORDS_DIRECTORY, context: options.context })
  const clockOrder = BigInt(Date.now()) * 1_000_000n
  lastEntryOrder = clockOrder > lastEntryOrder ? clockOrder : lastEntryOrder + 1n
  const authority = getWorkspaceFilesystemAuthorityPort()
  const target = authority.resolvePathWithinToolExecutionContext(root.context,
    `${root.resolved.absolutePath}/${lastEntryOrder.toString().padStart(24, '0')}-${randomUUID()}.json`, 'write')
  authority.writeHostAuthorizedFile({ context: root.context, target, expectedIdentity: null,
    newFileModePolicy: 'private', content: JSON.stringify({ version: 1, entry }) })
}
