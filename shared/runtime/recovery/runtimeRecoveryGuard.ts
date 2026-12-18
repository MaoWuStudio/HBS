// SPDX-License-Identifier: MPL-2.0
export type RuntimeRecoveryGuardAction =
  | 'retry'
  | 'compact'
  | 'fallback'
  | 'resume'
  | 'reobserve'
  | 'reload_mount'
  | 'ask_user'
  | 'stop'
export type RuntimeRecoveryGuardRepeatPolicy = 'side_effecting' | 'idempotent_read'
