// SPDX-License-Identifier: MPL-2.0
export const FILE_BATCH_READ_CHANNEL = 'file-batch:read' as const
export const FILE_BATCH_UNDO_CHANNEL = 'file-batch:undo' as const
export const FILE_BATCH_CHANGED_CHANNEL = 'file-batch:changed' as const
export interface FileOperationPreview {
  readonly path: string
  readonly destinationPath?: string
  readonly kind: 'file' | 'directory'
  readonly operation: 'move' | 'rename' | 'delete'
  readonly revision: string
}
export interface FileBatchItemResult {
  readonly path: string
  readonly destinationPath?: string
  readonly operation: 'move' | 'rename' | 'delete'
  readonly state: 'pending' | 'completed' | 'failed' | 'unknown' | 'restored'
  readonly error?: string
}
export interface FileBatchResult {
  readonly schemaVersion: 1
  readonly kind: 'file-operations'
  readonly action: 'move' | 'delete' | 'undo'
  readonly status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'undone'
  readonly sessionId: string
  readonly items: readonly FileBatchItemResult[]
  readonly changeId?: string
  readonly message?: string
  readonly trash?: 'system'
}
export function readFileBatchResult(raw: unknown): FileBatchResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.schemaVersion !== 1 || value.kind !== 'file-operations' || typeof value.sessionId !== 'string'
      || !['move', 'delete', 'undo'].includes(String(value.action)) || !['completed', 'partial', 'failed', 'cancelled', 'undone'].includes(String(value.status))
      || value.changeId !== undefined && typeof value.changeId !== 'string' || value.message !== undefined && typeof value.message !== 'string'
      || !Array.isArray(value.items) || !value.items.every((item) => item && typeof item === 'object' && typeof item.path === 'string'
        && (item.destinationPath === undefined || typeof item.destinationPath === 'string') && ['move', 'rename', 'delete'].includes(item.operation)
        && ['pending', 'completed', 'failed', 'unknown', 'restored'].includes(item.state) && (item.error === undefined || typeof item.error === 'string'))) return null
  return value as unknown as FileBatchResult
}
