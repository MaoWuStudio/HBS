// SPDX-License-Identifier: MPL-2.0
import { loadAgentProfiles, saveAgentProfiles } from './config-store'
import { getDb, hasInitializedDatabase } from '../persistence/database/app-database'
import { TRASHED_SESSION_SQL_PREDICATE } from '../persistence/database/session-read-indexes'
import { patchMainSessionMetadataFieldsInDatabase } from '../persistence/database/session-metadata-write'

/**
 * Removes deleted or uninstalled MCP server IDs from AgentProfile.mcpRefs and
 * persisted session metadata (`serviceMcpServerIds` / `serviceMcpExcludedServerIds`).
 * Best-effort: isolated store errors never block uninstall or deletion.
 */
export function cleanupRemovedMcpServerReferences(serverIds: readonly string[]): void {
  const removed = new Set(serverIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  if (removed.size === 0) return

  try {
    const profiles = loadAgentProfiles()
    let profilesChanged = false
    const nextProfiles = profiles.map(profile => {
      const refs = profile.mcpRefs
      if (!refs?.length || !refs.some(ref => removed.has(ref.id))) return profile
      profilesChanged = true
      return { ...profile, mcpRefs: refs.filter(ref => !removed.has(ref.id)) }
    })
    if (profilesChanged) {
      saveAgentProfiles(nextProfiles)
    }
  } catch {
    // Profile store may be unavailable in isolated unit tests or read-only runs.
  }

  try {
    if (!hasInitializedDatabase()) return
    const database = getDb()
    const fields = ['serviceMcpServerIds', 'serviceMcpExcludedServerIds'] as const
    const matches = fields.map(key => `(json_type(metadata, '$.${key}') = 'array' AND EXISTS (
      SELECT 1 FROM json_each(metadata, '$.${key}') WHERE type = 'text'
        AND value IN (SELECT value FROM json_each(@removed))))`)
    const ids = database.prepare(`SELECT id FROM sessions WHERE NOT (${TRASHED_SESSION_SQL_PREDICATE})
      AND CASE WHEN json_valid(metadata) THEN ${matches.join(' OR ')} END`)
      .pluck().all({ removed: JSON.stringify([...removed]) }) as string[]
    const arrays = fields.map(key => `CASE WHEN json_valid(metadata) THEN
      CASE WHEN json_type(metadata, '$.${key}') = 'array' THEN json_extract(metadata, '$.${key}') END END AS ${key}`)
    const latest = database.prepare(`SELECT ${arrays.join(', ')} FROM sessions WHERE id = ? AND NOT (${TRASHED_SESSION_SQL_PREDICATE})`)
    const clean = database.transaction((id: string) => {
      const row = latest.get(id) as Record<typeof fields[number], string | null> | undefined
      if (!row) return
      const set: Record<string, unknown[]> = {}
      for (const field of fields) {
        if (!row[field]) continue
        const refs = JSON.parse(row[field]) as unknown[]
        const retained = refs.filter(ref => typeof ref !== 'string' || !removed.has(ref))
        if (retained.length !== refs.length) set[field] = retained
      }
      if (Object.keys(set).length) patchMainSessionMetadataFieldsInDatabase(database, id, { set })
    })
    for (const id of ids) {
      try { clean.immediate(id) }
      catch (error) { console.warn('[MCP] Failed to clean session references', id, error) }
    }
  } catch {
    // Database may not be initialized in isolated unit tests.
  }
}
