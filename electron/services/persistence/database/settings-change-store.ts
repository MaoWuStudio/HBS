// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { isSettingValue, parseSettingsToolInput, type SettingsToolInput, type SettingChange, type SettingsUnitResult, type SettingValue } from '@shared/settings/settingsOperations'

export interface StoredSettingsUnit extends SettingsUnitResult {
  readonly before: Readonly<Record<string, SettingValue>>
  readonly after: Readonly<Record<string, SettingValue>>
  readonly effectiveBefore?: Readonly<Record<string, SettingValue>>
}
export interface StoredSettingsChange {
  readonly schemaVersion: 1
  readonly id: string
  readonly sessionId: string
  readonly invocationId: string
  readonly request: SettingsToolInput
  readonly createdAt: string
  readonly changes: readonly SettingChange[]
  readonly units: readonly StoredSettingsUnit[]
  readonly status: 'pending' | 'completed' | 'partial' | 'failed' | 'undone'
  readonly lastAction?: 'undo'
}

function decode(value: unknown): StoredSettingsChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('settings_change_record_invalid')
  const row = value as Record<string, unknown>
  if (row.schemaVersion !== 1) throw new Error('settings_change_record_version_unsupported')
  if (typeof row.id !== 'string' || typeof row.sessionId !== 'string' || typeof row.invocationId !== 'string'
      || typeof row.createdAt !== 'string' || !['pending', 'completed', 'partial', 'failed', 'undone'].includes(String(row.status))
      || row.lastAction !== undefined && row.lastAction !== 'undo'
      || !Array.isArray(row.changes) || !Array.isArray(row.units)
      || !isSettingValue(row)) throw new Error('settings_change_record_invalid')
  parseSettingsToolInput(row.request)
  for (const unit of row.units) {
    if (!unit || typeof unit !== 'object' || typeof unit.id !== 'string' || !Array.isArray(unit.keys)
        || !unit.keys.every((key: unknown) => typeof key === 'string')
        || !unit.before || typeof unit.before !== 'object' || Array.isArray(unit.before)
        || !unit.after || typeof unit.after !== 'object' || Array.isArray(unit.after)
        || !['pending', 'committed', 'failed', 'unknown'].includes(unit.persistence)
        || !['pending', 'applied', 'failed'].includes(unit.application)
        || unit.undoState !== undefined && unit.undoState !== 'unknown' && unit.undoState !== 'restored'
        || new Set(unit.keys).size !== unit.keys.length
        || Object.keys(unit.before).length !== unit.keys.length || Object.keys(unit.after).length !== unit.keys.length
        || unit.keys.some((key: string) => !Object.hasOwn(unit.before, key) || !Object.hasOwn(unit.after, key))
        || unit.effectiveBefore !== undefined && (!unit.effectiveBefore || typeof unit.effectiveBefore !== 'object' || Array.isArray(unit.effectiveBefore))) throw new Error('settings_change_record_invalid')
  }
  for (const change of row.changes) {
    if (!change || typeof change !== 'object' || typeof change.key !== 'string' || typeof change.label !== 'string'
        || !isSettingValue(change.before) || !isSettingValue(change.after)) throw new Error('settings_change_record_invalid')
  }
  return value as StoredSettingsChange
}

/** Receipt data belongs to its conversation and is removed with that conversation, not on application restart. */
export class SettingsChangeStore {
  constructor(private readonly database: () => Database.Database) {}
  initialize(): void {
    this.database().exec(`CREATE TABLE IF NOT EXISTS settings_changes (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      invocation_id TEXT NOT NULL, document_json TEXT NOT NULL, UNIQUE(session_id, invocation_id)
    )`)
  }
  get(id: string): StoredSettingsChange | undefined {
    const row = this.database().prepare('SELECT document_json AS json FROM settings_changes WHERE id = ?').get(id) as { json: string } | undefined
    if (!row) return undefined
    const value = decode(JSON.parse(row.json) as unknown)
    if (value.id !== id) throw new Error('settings_change_record_identity_changed')
    return value
  }
  find(sessionId: string, invocationId: string): StoredSettingsChange | undefined {
    const row = this.database().prepare('SELECT document_json AS json FROM settings_changes WHERE session_id = ? AND invocation_id = ?')
      .get(sessionId, invocationId) as { json: string } | undefined
    if (!row) return undefined
    const value = decode(JSON.parse(row.json) as unknown)
    if (value.sessionId !== sessionId || value.invocationId !== invocationId) throw new Error('settings_change_record_identity_changed')
    return value
  }
  create(record: StoredSettingsChange): void {
    decode(record)
    this.database().prepare('INSERT INTO settings_changes (id, session_id, invocation_id, document_json) VALUES (?, ?, ?, ?)')
      .run(record.id, record.sessionId, record.invocationId, JSON.stringify(record))
  }
  save(record: StoredSettingsChange): void {
    const previous = this.get(record.id)
    if (!previous || previous.sessionId !== record.sessionId || previous.invocationId !== record.invocationId) throw new Error('settings_change_record_identity_changed')
    const next = decode({ ...previous, ...record })
    this.database().prepare('UPDATE settings_changes SET document_json = ? WHERE id = ?').run(JSON.stringify(next), record.id)
  }
}
