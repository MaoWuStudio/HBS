// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import type { SettingValue } from '@shared/settings/settingsOperations'
import { ChatTurnControlStore } from '../persistence/database/chat-turn-control-store'
import { patchMainSessionMetadataFieldsInDatabase } from '../persistence/database/session-metadata-write'
import type { SettingsValues } from './settings-config-unit'

export class SettingsDatabaseUnit {
  private readonly turns: ChatTurnControlStore
  constructor(private readonly database: () => Database.Database) { this.turns = new ChatTurnControlStore(database) }

  read(sessionId: string, keys: readonly string[]): Record<string, SettingValue> {
    return Object.fromEntries(keys.map((key) => {
      if (key === 'conversation.runningSendMode') return [key, this.turns.defaultMode()]
      if (key !== 'appearance.thinkingDisplayMode') throw new Error(`settings_database_key_unsupported:${key}`)
      const row = this.database().prepare('SELECT metadata FROM sessions WHERE id = ?').get(sessionId) as { metadata: string | null } | undefined
      if (!row) throw new Error('settings_session_missing')
      const metadata: unknown = row.metadata === null ? {} : JSON.parse(row.metadata)
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('settings_session_metadata_invalid')
      const value = (metadata as Record<string, unknown>).preferredThinkingDisplayMode
      if (value !== undefined && value !== 'hidden' && value !== 'collapsed' && value !== 'expanded') throw new Error('settings_thinking_display_unsupported')
      return [key, value ?? null]
    }))
  }

  /** Settings rows and their commit receipt share this exact SQLite transaction. */
  commit(sessionId: string, before: SettingsValues, after: SettingsValues, committed: () => void): Record<string, SettingValue> {
    const keys = Object.keys(after), database = this.database()
    return database.transaction(() => {
      if (!isDeepStrictEqual(this.read(sessionId, keys), before)) throw new Error('settings_changed_since_review')
      for (const [key, value] of Object.entries(after)) {
        if (key === 'conversation.runningSendMode') {
          if (value !== 'queue' && value !== 'steer') throw new Error('settings_send_mode_invalid')
          this.turns.setDefaultMode(value)
        } else if (key === 'appearance.thinkingDisplayMode') {
          if (value !== null && value !== 'hidden' && value !== 'collapsed' && value !== 'expanded') throw new Error('settings_thinking_display_invalid')
          patchMainSessionMetadataFieldsInDatabase(database, sessionId, value === null
            ? { remove: ['preferredThinkingDisplayMode'] } : { set: { preferredThinkingDisplayMode: value } })
        } else throw new Error(`settings_database_key_unsupported:${key}`)
      }
      committed()
      return this.read(sessionId, keys)
    })()
  }
}
