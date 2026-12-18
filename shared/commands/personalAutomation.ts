// SPDX-License-Identifier: MPL-2.0
import type { PersonalCommandAsset } from './personalCommands'

/** Portable intent only. Actual installation, grant, schedule, data and receipts belong to this Host. */
export type PersonalAutomationAction =
  | { kind: 'capability'; name: string; version: 1 }
  | { kind: 'background' | 'automation'; packageId: string; taskId: string }

export function parsePersonalAutomationAction(value: unknown): PersonalAutomationAction {
  const id = (v: unknown): v is string =>
    typeof v === 'string' && /^[\w.-]+(?::[\w.-]+)?$/u.test(v) && !/^\.+$/u.test(v)
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 3 &&
    'kind' in value
  ) {
    if (value.kind === 'capability' && 'name' in value && id(value.name) && 'version' in value && value.version === 1)
      return { kind: 'capability', name: value.name, version: 1 }
    if (
      (value.kind === 'background' || value.kind === 'automation') &&
      'packageId' in value &&
      id(value.packageId) &&
      'taskId' in value &&
      (id(value.taskId) || (value.kind === 'automation' && value.taskId === ''))
    )
      return { kind: value.kind, packageId: value.packageId, taskId: value.taskId }
  }
  throw new Error('请指定有效的能力或任务引用')
}

export const personalEvents = ['TurnEnd', 'PostToolUse', 'PostCompact'] as const
export type PersonalEvent = (typeof personalEvents)[number]
export type PersonalPolicy = {
  option?: string
  localOnly?: boolean
  objectId?: string
  event?: PersonalEvent
  schedule?: { at: string; every_ms?: number } | { daily: { time: string; time_zone: string } }
  data?: string
}
export interface PersonalAutomationCommand {
  asset: PersonalCommandAsset
  workspacePath: string | null
  action: 'inspect' | 'bind' | 'pause' | 'resume' | 'revoke' | 'run' | 'trial'
  policy?: PersonalPolicy
  revision?: string
  input?: string
  requestId?: string
}
export interface PersonalReceipt {
  id: string
  trigger: 'manual' | 'trial' | 'event' | 'schedule'
  startedAt: number
  status: 'queued' | 'running' | 'ready' | 'failed' | 'unknown' | 'submitted' | 'cancelled'
  reason?: string
  value?: unknown
}
export interface PersonalAutomationInfo {
  revision: string
  options: { key: string; title: string; reason?: string }[]
  policy: PersonalPolicy
  effect: string
  reason?: string
  bound: boolean
  linked: boolean
  canResume: boolean
  canBind: boolean
  paused: boolean
  nextAt?: number
  receipts: PersonalReceipt[]
  result?: PersonalReceipt
}
