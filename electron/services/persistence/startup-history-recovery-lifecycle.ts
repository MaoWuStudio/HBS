// SPDX-License-Identifier: MPL-2.0
type StartupHistoryRecoveryState = 'uninitialized' | 'running' | 'complete' | 'failed'

let state: StartupHistoryRecoveryState = 'uninitialized'

export function beginMainStartupHistoryRecovery(): void {
  state = 'running'
}

export function completeMainStartupHistoryRecovery(): void {
  state = 'complete'
}

export function failMainStartupHistoryRecovery(): void {
  state = 'failed'
}

export function isMainStartupHistoryRecoveryReady(): boolean {
  // Isolated unit compositions do not register the production DB surface.
  return state === 'uninitialized' || state === 'complete'
}
