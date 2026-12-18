// SPDX-License-Identifier: MPL-2.0
export type ProviderNeutralCommandTaskLifecycleStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'orphaned_unconfirmed'

export interface ProviderNeutralCommandTaskLifecycleSnapshot {
  readonly taskId: string
  readonly status: ProviderNeutralCommandTaskLifecycleStatus
  readonly description?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly exitCode?: number | null
  readonly reasonCode?: string
  readonly message?: string
  /** Display-only result observed by an earlier Host; never execution authority. */
  readonly historicalResult?: ProviderNeutralCommandTaskHistoricalResult
  readonly historyError?: 'task_history_read_failed' | 'task_history_write_failed'
}

export interface ProviderNeutralCommandTaskHistoricalResult {
  readonly status: 'completed' | 'failed' | 'cancelled' | 'timed_out'
  readonly createdAt: string
  readonly updatedAt: string
  readonly description?: string
  readonly exitCode?: number | null
  readonly reasonCode?: string
  readonly message?: string
}

export type ProviderNeutralCommandTaskHistoryRemoveResult =
  | Readonly<{ ok: true; removedTaskIds: readonly string[]; skippedTaskIds: readonly string[] }>
  | Readonly<{ ok: false; reasonCode: 'invalid_task_scope' | 'invalid_task_id' | 'task_history_remove_failed' }>

export const PROVIDER_NEUTRAL_COMMAND_TASK_UI_OUTPUT_PAGE_BYTES = 64 * 1024

export type ProviderNeutralCommandTaskUiOutputPageResult =
  | Readonly<{
      ok: true
      status: ProviderNeutralCommandTaskLifecycleStatus
      content: string
      nextOffset: number
      hasMore: boolean
      localEvidenceTruncated: boolean
    }>
  | Readonly<{
      ok: false
      reasonCode:
        | 'invalid_task_id'
        | 'invalid_output_offset'
        | 'task_not_found_in_scope'
        | 'task_output_unavailable'
    }>

export type ProviderNeutralCommandTaskUiCancelResult =
  | Readonly<{
      ok: true
      status: 'cancelled'
    }>
  | Readonly<{
      ok: false
      status?: ProviderNeutralCommandTaskLifecycleStatus
      reasonCode:
        | 'invalid_task_id'
        | 'task_not_found_in_scope'
        | 'task_not_running'
        | 'task_cancel_failed'
    }>

export type ProviderNeutralCommandTaskUiBackgroundResult =
  | Readonly<{
      ok: true
      status: 'backgrounded'
    }>
  | Readonly<{
      ok: false
      status?: ProviderNeutralCommandTaskLifecycleStatus
      reasonCode:
        | 'invalid_task_id'
        | 'task_not_found_in_scope'
        | 'task_not_running'
        | 'background_tasks_disabled'
        | 'task_background_failed'
    }>

export type ProviderNeutralCommandTaskHistoryClearResult =
  | Readonly<{
      ok: true
      deletedCount: number
      missingCount: number
      skippedCount: number
      failedCount: number
    }>
  | Readonly<{
      ok: false
      reasonCode: 'invalid_task_scope' | 'task_history_clear_failed'
    }>

export type ProviderNeutralCommandTaskHistoryRetentionResult =
  | Readonly<{
      status: 'completed'
      scannedScopeCount: number
      validManifestCount: number
      invalidManifestCount: number
      deletedCount: number
      partialCount: number
      failedCount: number
    }>
  | Readonly<{
      status: 'failed'
      reasonCode: 'task_history_root_unavailable' | 'task_history_live_owner_detected'
    }>
