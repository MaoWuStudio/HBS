// SPDX-License-Identifier: MPL-2.0
import type { FileBatchResult } from '@shared/workspace/fileBatchOperations'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
export function isFileBatchTool(name: string): boolean { return ['file_move', 'file_delete', 'delete'].includes(resolveBuiltinToolLogicalName(name)) }
export function readFileBatchSummary(raw: Record<string, unknown> | null): Pick<FileBatchResult, 'status' | 'action'> & { items: { state: unknown }[] } | null {
  if (raw?.kind !== 'file-operations' || !['completed', 'partial', 'failed', 'cancelled', 'undone'].includes(String(raw.status))
      || !['move', 'delete', 'undo'].includes(String(raw.action)) || !Array.isArray(raw.items)
      || !raw.items.every((item) => item && typeof item === 'object' && 'state' in item)) return null
  return raw as unknown as Pick<FileBatchResult, 'status' | 'action'> & { items: { state: unknown }[] }
}
export function fileBatchTitle(result: Pick<FileBatchResult, 'status' | 'action'> & { items: readonly { state: unknown }[] }, t: (key: TranslationKey, params?: TranslationParams) => string): string {
  if (result.status === 'undone') return t('files.batch.undone')
  if (result.status === 'partial') return t('files.batch.partial')
  if (result.status === 'failed') return t('files.batch.failed')
  if (result.status === 'cancelled') return t('files.batch.cancelled')
  return t(result.action === 'delete' ? 'files.batch.deleted' : 'files.batch.moved', { count: result.items.filter((item) => item.state === 'completed').length })
}
