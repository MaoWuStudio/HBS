// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { resolveAgentProfileFromIdentity } from '@shared/agents/agentAssetAssembly'
import { patchMainSessionMetadataFieldsInDatabase } from './database/session-metadata-write'
import { MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE } from './database/session-read-indexes'

/** Raw future values remain intact; resolution into a supported enum is a separate operation. */
export function inheritSessionWebSearchExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.webSearchExecution !== undefined) return metadata.webSearchExecution
  const config = metadata?.agentConfig
  const identity = config && typeof config === 'object' && !Array.isArray(config)
    ? config as { id?: string; name?: string }
    : { id: typeof metadata?.agentId === 'string' ? metadata.agentId : undefined }
  const profile = resolveAgentProfileFromIdentity(profiles, identity)
  return profile?.webSearchExecution !== undefined ? profile.webSearchExecution : globalDefault === undefined ? 'auto' : globalDefault
}

/** Upgrade once, before settings become editable, so changing defaults cannot alter existing sessions. */
export function migrateSessionWebSearchPreferences(
  database: Database.Database,
  profiles: AgentProfile[],
  globalDefault: unknown,
): void {
  const hasPending = database
    .prepare(`SELECT 1 AS present FROM sessions WHERE ${MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE} LIMIT 1`)
    .get()
  if (!hasPending) return

  const sessions = database
    .prepare(`SELECT id, CASE WHEN json_valid(metadata) THEN json_object(
      'agentId', CASE WHEN json_type(metadata, '$.agentId') = 'text' THEN json_extract(metadata, '$.agentId') END,
      'agentConfig', CASE WHEN json_type(metadata, '$.agentConfig') = 'object' THEN json_object(
        'id', CASE WHEN json_type(metadata, '$.agentConfig.id') = 'text' THEN json_extract(metadata, '$.agentConfig.id') END,
        'name', CASE WHEN json_type(metadata, '$.agentConfig.name') = 'text' THEN json_extract(metadata, '$.agentConfig.name') END
      ) END
    ) END AS identity FROM sessions WHERE ${MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE}`)
    .all() as Array<{ id: string; identity: string | null }>
  const migrateOne = database.transaction((session: typeof sessions[number]) => {
    const metadata = session.identity === null ? null : JSON.parse(session.identity) as Record<string, unknown>
    patchMainSessionMetadataFieldsInDatabase(database, session.id, {
      set: { webSearchExecution: inheritSessionWebSearchExecution(metadata, profiles, globalDefault) },
    })
  })
  for (const session of sessions) {
    try {
      migrateOne.immediate(session)
    } catch (error) {
      console.warn(`[DB] Skipping web search preference migration for session "${session.id}":`, error)
    }
  }
}
