// SPDX-License-Identifier: MPL-2.0

export const APP_SHUTDOWN_CHANNELS = {
  getState: 'app:shutdown:get-state',
  action: 'app:shutdown:action',
  changed: 'app:shutdown:changed',
} as const

export type AppShutdownAction = 'cancel' | 'after-tasks' | 'now' | 'change' | 'retry' | 'discard'

/** Main keeps task identities and the update package binding private. */
export interface AppShutdownSnapshot {
  readonly revision: number
  readonly phase: 'idle' | 'confirm' | 'waiting' | 'checking' | 'saving' | 'preparing' | 'failed'
  readonly intent: 'update' | 'quit'
  readonly taskCount: number
  readonly approvals: number
  readonly updateReady: boolean
  readonly error?: string
  readonly draftFailed?: boolean
}
