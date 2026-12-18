// SPDX-License-Identifier: MPL-2.0
export const WINDOWS_COMMAND_ISOLATION_CHANNEL = 'windows-command-isolation:state'
export const WINDOWS_COMMAND_ISOLATION_ACTION_CHANNEL = 'windows-command-isolation:action'
export const WINDOWS_COMMAND_ISOLATION_CHANGED_CHANNEL = 'windows-command-isolation:changed'

export interface WindowsCommandIsolationState {
  readonly implementation: 'elevated' | 'unelevated'
  readonly privateDesktop: boolean
  readonly status: 'ready' | 'preparing' | 'failed'
  readonly revision: number
  readonly reason?: string
  readonly canRetry: boolean
}
export interface WindowsCommandIsolationScope { readonly sessionId?: string; readonly workspaceId?: string }
export interface WindowsCommandIsolationReadResult {
  readonly applicable: boolean
  readonly state: WindowsCommandIsolationState | null
  readonly implementation?: 'elevated' | 'unelevated'
  readonly privateDesktop?: boolean
}

export function projectWindowsCommandIsolationState(value: unknown): WindowsCommandIsolationState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const item = value as Record<string, unknown>
  if ((item.implementation !== 'elevated' && item.implementation !== 'unelevated') || typeof item.privateDesktop !== 'boolean'
    || !['ready', 'preparing', 'failed'].includes(String(item.status)) || !Number.isSafeInteger(item.revision) || Number(item.revision) < 0
    || typeof item.canRetry !== 'boolean' || (item.status === 'failed' && typeof item.reason !== 'string')) return undefined
  return { implementation: item.implementation, privateDesktop: item.privateDesktop, status: item.status as WindowsCommandIsolationState['status'], revision: Number(item.revision), canRetry: item.canRetry, ...(item.status === 'failed' ? { reason: item.reason as string } : {}) }
}
