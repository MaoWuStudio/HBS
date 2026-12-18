// SPDX-License-Identifier: MPL-2.0
import type { BuiltinSettingDefinition } from './settingsRegistry'

export const UPDATE_SETTINGS_TOOL_NAME = 'update_settings' as const
export const SETTINGS_CHANGED_CHANNEL = 'settings:changed' as const
export const SETTINGS_UNDO_CHANNEL = 'settings:undo' as const
export const SETTINGS_CHANGE_GET_CHANNEL = 'settings:change:get' as const
export const SETTINGS_CHANGE_UPDATED_CHANNEL = 'settings:change:updated' as const
export const SETTINGS_RENDERER_REQUEST_CHANNEL = 'settings:renderer-request' as const
export const SETTINGS_RENDERER_RESPONSE_CHANNEL = 'settings:renderer-response' as const
export const SETTINGS_RENDERER_READY_CHANNEL = 'settings:renderer-ready' as const

export type SettingValue = string | number | boolean | null | readonly SettingValue[] | { readonly [key: string]: SettingValue }
export interface SettingChange { readonly key: string; readonly label: string; readonly before: SettingValue; readonly after: SettingValue; readonly beforeLabel?: string; readonly afterLabel?: string }
export interface SettingsToolInput { readonly read: readonly string[]; readonly changes: readonly { readonly key: string; readonly value: SettingValue }[] }
export interface SettingsReadValue { readonly key: string; readonly value: SettingValue; readonly address: string; readonly agentAccess: BuiltinSettingDefinition['agentAccess']; readonly source?: 'configured' | 'effective' | 'inherited'; readonly choices?: readonly { extensionId: string; themeId: string; label: string }[] }
export interface SettingsUnitResult {
  readonly id: string
  readonly keys: readonly string[]
  readonly persistence: 'pending' | 'committed' | 'failed' | 'unknown'
  readonly application: 'pending' | 'applied' | 'failed'
  readonly undoState?: 'unknown' | 'restored'
  readonly error?: string
}
export interface SettingsOperationResult {
  readonly schemaVersion: 1
  readonly kind: 'settings'
  readonly action?: 'apply' | 'undo'
  readonly sessionId?: string
  readonly status: 'read' | 'changed' | 'no_change' | 'blocked' | 'partial' | 'failed' | 'cancelled' | 'undone'
  readonly values: readonly SettingsReadValue[]
  readonly changes: readonly SettingChange[]
  readonly units: readonly SettingsUnitResult[]
  readonly changeId?: string
  readonly message?: string
  readonly links?: readonly { readonly key: string; readonly address: string; readonly reason: string }[]
}
export interface SettingsChangeUpdatedEvent { readonly changeId: string; readonly sessionId: string; readonly result: SettingsOperationResult }
export interface SettingsChangedEvent { readonly keys: readonly string[]; readonly values: Readonly<Record<string, SettingValue>>; readonly effectiveValues?: Readonly<Record<string, SettingValue>>; readonly sessionId?: string }
export interface SettingsRendererRequest {
  readonly requestId: string
  readonly keys: readonly string[]
  readonly sessionId?: string
  /** Writes are issued by Main only after approval; the Renderer never decides permission. */
  readonly write?: Readonly<{ before: Readonly<Record<string, SettingValue>>; after: Readonly<Record<string, SettingValue>> }>
}
export interface SettingsRendererResponse {
  readonly requestId: string
  readonly ok: boolean
  readonly values: Readonly<Record<string, SettingValue>>
  readonly effectState: 'not_started' | 'committed' | 'unknown'
  readonly error?: string
}

export function isSettingValue(value: unknown, seen = new Set<object>()): value is SettingValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || seen.has(value)) return false
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false
  seen.add(value)
  const valid = (Array.isArray(value) ? value : Object.values(value)).every((item) => isSettingValue(item, seen))
  seen.delete(value)
  return valid
}

export function parseSettingsToolInput(value: unknown): SettingsToolInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('settings_arguments_invalid')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some((key) => key !== 'read' && key !== 'changes')) throw new TypeError('settings_arguments_invalid')
  const read = input.read ?? [], changes = input.changes ?? []
  if (!Array.isArray(read) || read.some((key) => typeof key !== 'string' || !key)
      || !Array.isArray(changes) || !read.length && !changes.length) throw new TypeError('settings_arguments_invalid')
  const keys = new Set<string>()
  const parsed = changes.map((change) => {
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw new TypeError('settings_change_invalid')
    const entry = change as Record<string, unknown>
    if (Object.keys(entry).some((key) => key !== 'key' && key !== 'value')
        || typeof entry.key !== 'string' || !entry.key || !isSettingValue(entry.value)) throw new TypeError('settings_change_invalid')
    if (keys.has(entry.key)) throw new TypeError('settings_duplicate_key')
    keys.add(entry.key)
    return { key: entry.key, value: entry.value }
  })
  return { read: [...new Set(read as string[])], changes: parsed }
}

export const ABOUT_YOU_SETTINGS_POLICY = '「关于你」只在用户明确要求时修改；不根据对话内容推断、补充或删减；不主动提议修改。任何操作模式下，修改用户资料都必须通过本次人工确认，不由自动批准代理代批。'

export function readSettingsOperationResult(value: unknown): SettingsOperationResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (row.schemaVersion !== 1 || row.kind !== 'settings' || !['read', 'changed', 'no_change', 'blocked', 'partial', 'failed', 'cancelled', 'undone'].includes(String(row.status))
      || !Array.isArray(row.values) || !Array.isArray(row.changes) || !Array.isArray(row.units)
      || row.changeId !== undefined && typeof row.changeId !== 'string'
      || row.message !== undefined && typeof row.message !== 'string'
      || row.action !== undefined && row.action !== 'apply' && row.action !== 'undo') return null
  if (row.sessionId !== undefined && typeof row.sessionId !== 'string') return null
  if (!row.changes.every((entry) => entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.label === 'string' && isSettingValue(entry.before) && isSettingValue(entry.after))) return null
  if (!row.values.every((entry) => entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.address === 'string' && isSettingValue(entry.value))) return null
  if (!row.units.every((entry) => entry && typeof entry === 'object' && typeof entry.id === 'string' && Array.isArray(entry.keys) && entry.keys.every((key: unknown) => typeof key === 'string')
      && ['pending', 'committed', 'failed', 'unknown'].includes(entry.persistence) && ['pending', 'applied', 'failed'].includes(entry.application)
      && (entry.error === undefined || typeof entry.error === 'string') && (entry.undoState === undefined || entry.undoState === 'unknown' || entry.undoState === 'restored'))) return null
  if (row.links !== undefined && (!Array.isArray(row.links) || !row.links.every((entry) => entry && typeof entry === 'object' && typeof entry.key === 'string' && typeof entry.address === 'string' && typeof entry.reason === 'string'))) return null
  return value as SettingsOperationResult
}
