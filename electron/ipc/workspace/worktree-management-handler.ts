// SPDX-License-Identifier: MPL-2.0
import type { IpcMainInvokeEvent } from 'electron'
import { WORKTREE_CHANNELS, type WorktreePreferences } from '@shared/workspace/worktreeManagement'
import { getWorktreeLifecyclePort } from '../../services/workspace/registry/worktree-lifecycle-port'

const object = (value: unknown, keys: readonly string[]) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('worktree_request_invalid')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => record[key] !== undefined && !keys.includes(key))) throw new Error('worktree_request_key_invalid')
  return record
}
const text = (value: unknown) => { if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('worktree_request_text_invalid'); return value }
export function registerWorktreeManagementHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  resolveWorkspace(input: { folderPath: string }): { path: string }
}) {
  const service = () => { const value = getWorktreeLifecyclePort(); if (!value) throw new Error('worktree_service_unavailable'); return value }
  const workspace = (record: Record<string, unknown>) => host.resolveWorkspace({ folderPath: text(record.workspacePath) }).path
  host.handle(WORKTREE_CHANNELS.preferences, () => service().preferences())
  host.handle(WORKTREE_CHANNELS.openConfiguration, () => service().openConfiguration())
  host.handle(WORKTREE_CHANNELS.savePreferences, (event, payload) => {
    const record = object(payload, ['rootPath', 'fetchBeforeCreate', 'autoCleanup', 'keepCount'])
    if (record.rootPath !== undefined && record.rootPath !== null && typeof record.rootPath !== 'string' || record.fetchBeforeCreate !== undefined && typeof record.fetchBeforeCreate !== 'boolean' || record.autoCleanup !== undefined && typeof record.autoCleanup !== 'boolean' || record.keepCount !== undefined && typeof record.keepCount !== 'number') throw new Error('worktree_preferences_invalid')
    const result = service().setPreferences(record as Partial<WorktreePreferences>)
    event.sender.send(WORKTREE_CHANNELS.changed)
    return result
  })
  host.handle(WORKTREE_CHANNELS.read, (_event, payload) => { const record = object(payload, ['workspacePath']); return service().list(workspace(record)) })
  host.handle(WORKTREE_CHANNELS.create, (_event, payload) => { const record = object(payload, ['workspacePath', 'branch', 'baseRef']); const branch = text(record.branch); const base = record.baseRef == null ? undefined : text(record.baseRef); if (branch.startsWith('-') || base?.startsWith('-')) throw new Error('worktree_ref_invalid'); return service().create(workspace(record), branch, base) })
  host.handle(WORKTREE_CHANNELS.remove, (_event, payload) => { const record = object(payload, ['workspacePath', 'worktreeId']); return service().remove(workspace(record), text(record.worktreeId)) })
  host.handle(WORKTREE_CHANNELS.restore, (_event, payload) => { const record = object(payload, ['snapshotId']); return service().restore(text(record.snapshotId)) })
}
