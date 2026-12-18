// SPDX-License-Identifier: MPL-2.0
export const HBS_PERMISSION_REQUEST_HOOK_COMPLETED_CHANNEL =
  'permissions:hook:completed' as const

export type HbsPermissionRequestHookRunStatus =
  | 'completed'
  | 'failed'
  | 'blocked'

export interface HbsPermissionRequestHookOutputEntry {
  readonly kind: 'warning' | 'feedback' | 'error'
  readonly text: string
}

/** Renderer-safe projection of stable HookCompletedEvent for PermissionRequest. */
export interface HbsPermissionRequestHookCompletedEvent {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly turn_id: string
  readonly run: Readonly<{
    readonly id: string
    readonly event_name: 'permission_request'
    readonly handler_type: 'command'
    readonly execution_mode: 'sync' | 'async'
    readonly scope: 'turn'
    readonly source: 'user' | 'cloud_managed_config' | 'cloud_requirements'
    readonly display_order: number
    readonly status: HbsPermissionRequestHookRunStatus
    readonly status_message: string | null
    readonly started_at: number
    readonly completed_at: number
    readonly duration_ms: number
    readonly entries: readonly Readonly<HbsPermissionRequestHookOutputEntry>[]
  }>
}
