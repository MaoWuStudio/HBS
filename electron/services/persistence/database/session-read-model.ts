// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import type { DbSession } from './app-database'
import { parseMetadata } from './startup-interrupted-message-recovery'
import {
  AGENT_TASK_SESSION_SQL_PREDICATE,
  TRASHED_SESSION_SQL_PREDICATE,
} from './session-read-indexes'

type RawSessionRow = Omit<DbSession, 'metadata'> & { metadata?: string | null }
type RawSessionIndexRow = Omit<DbSession, 'metadata'> & {
  indexMetadata?: string | null
  hasParentSessionId?: number
}
const SQLITE_READ_BIND_CHUNK_SIZE = 400

const SESSION_SELECT_COLUMNS = `
  id, title, created_at as createdAt, updated_at as updatedAt,
  (SELECT MAX(timestamp) FROM messages WHERE messages.session_id = sessions.id) as lastMessageAt,
  message_count as messageCount, metadata
`

function sqlJsonScalar(jsonPath: string): string {
  return `CASE json_type(metadata, '${jsonPath}')
    WHEN 'text' THEN json_extract(metadata, '${jsonPath}')
    WHEN 'integer' THEN json_extract(metadata, '${jsonPath}')
    WHEN 'real' THEN json_extract(metadata, '${jsonPath}')
    WHEN 'true' THEN json('true')
    WHEN 'false' THEN json('false')
    ELSE NULL
  END`
}

function workContextPart(name: string, keys: string[], retainMetadata = false): string {
  const path = '$.workContext.' + name
  const fields = keys.map(key => `'${key}', ${sqlJsonScalar(path + '.' + key)}`)
  if (retainMetadata) fields.push(`'metadata', CASE WHEN json_type(metadata, '${path}.metadata') = 'object'
    THEN json_extract(metadata, '${path}.metadata') END`)
  return `CASE WHEN json_type(metadata, '${path}') = 'object' THEN json_object(${fields.join(', ')}) END`
}

/**
 * Extracts only the navigation and grouping fields retained by
 * compactRendererSessionIndexEntry(), avoiding copying and JSON.parse-ing
 * large prompt-assembly or provider-state blobs across hundreds of sessions.
 */
const SESSION_INDEX_SELECT_COLUMNS = `
  id, title, created_at as createdAt, updated_at as updatedAt,
  (SELECT MAX(timestamp) FROM messages WHERE messages.session_id = sessions.id) as lastMessageAt,
  message_count as messageCount,
  CASE
    WHEN json_valid(metadata) AND json_type(metadata) = 'object'
    THEN CASE WHEN json_type(metadata, '$.parentSessionId') IS NOT NULL THEN 1 ELSE 0 END
    ELSE 0
  END as hasParentSessionId,
  CASE
    WHEN json_valid(metadata) AND json_type(metadata) = 'object'
    THEN json_object(
      'extensionInstallationId', ${sqlJsonScalar('$.extensionInstallationId')},
      'sessionProfile', ${sqlJsonScalar('$.sessionProfile')},
      'workspaceContext', ${sqlJsonScalar('$.workspaceContext')},
      'preferredBackendType', ${sqlJsonScalar('$.preferredBackendType')},
      'backendType', ${sqlJsonScalar('$.backendType')},
      'preferredModelId', ${sqlJsonScalar('$.preferredModelId')},
      'model', ${sqlJsonScalar('$.model')},
      'agentConfig', CASE
        WHEN json_type(metadata, '$.agentConfig') = 'object'
        THEN json_object(
          'backendType', ${sqlJsonScalar('$.agentConfig.backendType')},
          'model', ${sqlJsonScalar('$.agentConfig.model')}
        )
        ELSE NULL
      END,
      'archivedAt', ${sqlJsonScalar('$.archivedAt')},
      'archiveReason', ${sqlJsonScalar('$.archiveReason')},
      'archiveExcluded', ${sqlJsonScalar('$.archiveExcluded')},
      'pinned', ${sqlJsonScalar('$.pinned')},
      'workContext', CASE
        WHEN json_type(metadata, '$.workContext') = 'object'
        THEN json_object(
          'runPosture', ${sqlJsonScalar('$.workContext.runPosture')},
          'localSpace', ${workContextPart('localSpace', ['id', 'kind', 'name', 'rootPath'])},
          'workspaceBinding', ${workContextPart('workspaceBinding', ['workspaceId', 'kind', 'name', 'rootPath', 'localSpaceId'])},
          'projectRef', ${workContextPart('projectRef', ['projectId', 'kind', 'name', 'rootPath', 'workspaceId'], true)},
          'workScene', ${workContextPart('workScene', ['sceneId', 'kind', 'label', 'sessionId', 'planId', 'workspaceId'], true)}
        )
        ELSE NULL
      END,
      'conversationContext', CASE
        WHEN json_type(metadata, '$.conversationContext') = 'object'
        THEN json_object(
          'lifecycle', CASE
            WHEN json_type(metadata, '$.conversationContext.lifecycle') = 'object'
            THEN json_object('kind', ${sqlJsonScalar('$.conversationContext.lifecycle.kind')})
            ELSE NULL
          END,
          'interactionKind', ${sqlJsonScalar('$.conversationContext.interactionKind')},
          'channel', ${sqlJsonScalar('$.conversationContext.channel')},
          'workspace', CASE
            WHEN json_type(metadata, '$.conversationContext.workspace') = 'object'
            THEN json_object('path', ${sqlJsonScalar('$.conversationContext.workspace.path')})
            ELSE NULL
          END
        )
        ELSE NULL
      END,
      'selectionAiRun', CASE
        WHEN json_type(metadata, '$.selectionAiRun') = 'object'
        THEN json('{}')
        ELSE NULL
      END,
      'localToolSession', ${sqlJsonScalar('$.localToolSession')},
      'localToolRun', CASE
        WHEN json_type(metadata, '$.localToolRun') = 'object'
        THEN json_object('workspacePath', ${sqlJsonScalar('$.localToolRun.workspacePath')})
        ELSE NULL
      END,
      'preferredWorkspacePath', ${sqlJsonScalar('$.preferredWorkspacePath')},
      'preferredProjectPath', ${sqlJsonScalar('$.preferredProjectPath')},
      'workspacePath', ${sqlJsonScalar('$.workspacePath')},
      'projectPath', ${sqlJsonScalar('$.projectPath')},
      'preferredWorkspaceCollectionId', ${sqlJsonScalar('$.preferredWorkspaceCollectionId')},
      'workspaceSlot', CASE
        WHEN json_type(metadata, '$.workspaceSlot') = 'object'
        THEN json_object(
          'extensionId', ${sqlJsonScalar('$.workspaceSlot.extensionId')},
          'slotId', ${sqlJsonScalar('$.workspaceSlot.slotId')}
        )
        ELSE NULL
      END,
      'extensionAssistantApp', CASE
        WHEN json_type(metadata, '$.extensionAssistantApp') = 'object'
        THEN json_object(
          'extensionId', ${sqlJsonScalar('$.extensionAssistantApp.extensionId')},
          'packageId', ${sqlJsonScalar('$.extensionAssistantApp.packageId')},
          'appId', ${sqlJsonScalar('$.extensionAssistantApp.appId')}
        )
        ELSE NULL
      END,
      'status', ${sqlJsonScalar('$.status')},
      'summary', ${sqlJsonScalar('$.summary')},
      'taskDescription', ${sqlJsonScalar('$.taskDescription')},
      'sdkSessionId', ${sqlJsonScalar('$.sdkSessionId')},
      'parentSessionId', ${sqlJsonScalar('$.parentSessionId')},
      'dependsOn', CASE
        WHEN json_type(metadata, '$.dependsOn') = 'array'
        THEN json(json_extract(metadata, '$.dependsOn'))
        ELSE NULL
      END
    )
    ELSE NULL
  END as indexMetadata
`

const trashScalarFields = [
  'trashKind', 'trashedAt', 'trashItemId', 'trashOriginalUpdatedAt', 'preferredProjectPath', 'preferredWorkspacePath',
  'projectPath', 'workspacePath', 'summary', 'taskDescription', 'status', 'parentSessionId',
  'conversationLifecycleKind', 'conversationChannel', 'conversationSurface',
  'preferredBackendType', 'preferredModelId', 'archivedAt', 'archiveReason', 'localToolSession',
]
const TRASH_SESSION_COLUMNS = `
  id, title, created_at AS createdAt, updated_at AS updatedAt, message_count AS messageCount,
  CASE WHEN json_valid(metadata) THEN json_object(
    ${trashScalarFields.map(key => `'${key}', ${sqlJsonScalar('$.' + key)}`).join(', ')},
    'localToolRun', CASE WHEN json_type(metadata, '$.localToolRun') = 'object' THEN json('{}') END,
    'selectionAiRun', CASE WHEN json_type(metadata, '$.selectionAiRun') = 'object' THEN json('{}') END,
    'workContext', json_object('parentSessionId', ${sqlJsonScalar('$.workContext.parentSessionId')}),
    'conversationContext', json_object(
      'channel', ${sqlJsonScalar('$.conversationContext.channel')},
      'surface', ${sqlJsonScalar('$.conversationContext.surface')},
      'lifecycle', json_object('kind', ${sqlJsonScalar('$.conversationContext.lifecycle.kind')})
    )
  ) END AS metadata
`

function toDbSession(row: RawSessionRow): DbSession {
  return {
    ...row,
    metadata: parseMetadata(row.metadata ?? null),
  }
}

function toDbSessionIndexCandidate(row: RawSessionIndexRow): DbSession {
  const { indexMetadata, hasParentSessionId, ...rest } = row
  const metadata = parseMetadata(indexMetadata ?? null)
  if (metadata && !hasParentSessionId) {
    delete metadata.parentSessionId
  }
  return {
    ...rest,
    metadata,
  }
}

function idChunks(ids: readonly string[]): string[][] {
  const result: string[][] = []
  for (let index = 0; index < ids.length; index += SQLITE_READ_BIND_CHUNK_SIZE) {
    result.push(ids.slice(index, index + SQLITE_READ_BIND_CHUNK_SIZE))
  }
  return result
}

export function listLiveSessionIndexFromDatabase(database: Database.Database, ids?: readonly string[]): DbSession[] {
  const visible = `NOT (${TRASHED_SESSION_SQL_PREDICATE}) AND NOT (${AGENT_TASK_SESSION_SQL_PREDICATE})`
  const select = `SELECT ${SESSION_INDEX_SELECT_COLUMNS} FROM sessions WHERE ${visible}`
  const rows = ids === undefined
    ? database.prepare(select + ' ORDER BY COALESCE(lastMessageAt, updated_at) DESC, id DESC').all()
    : idChunks(ids).flatMap(chunk => database.prepare(`${select} AND id IN (${chunk.map(() => '?')})`).all(...chunk))
  const sessions = (rows as RawSessionIndexRow[]).map(toDbSessionIndexCandidate)
  if (!ids) return sessions
  const byId = new Map(sessions.map(session => [session.id, session]))
  return ids.flatMap(id => byId.get(id) ?? [])
}

export function listTrashedSessionsFromDatabase(database: Database.Database): DbSession[] {
  return (database.prepare(`SELECT ${TRASH_SESSION_COLUMNS} FROM sessions
    WHERE ${TRASHED_SESSION_SQL_PREDICATE}
    ORDER BY json_extract(metadata, '$.trashedAt') DESC`).all() as RawSessionRow[]).map(toDbSession)
}

/** The cleanup classifier only consumes the trash display/lifecycle projection. */
export function listSessionTrashCandidatesFromDatabase(database: Database.Database, ids?: readonly string[]): DbSession[] {
  const select = `SELECT ${TRASH_SESSION_COLUMNS} FROM sessions WHERE `
  const rows = ids === undefined
    ? database.prepare(select + `NOT (${TRASHED_SESSION_SQL_PREDICATE})`).all()
    : idChunks(ids).flatMap(chunk => database.prepare(select + `id IN (${chunk.map(() => '?')})`).all(...chunk))
  return (rows as RawSessionRow[]).map(toDbSession)
}

export function getSessionsByIdsFromDatabase(
  database: Database.Database,
  normalizedIds: readonly string[],
): DbSession[] {
  if (normalizedIds.length === 0) return []
  const sessionsById = new Map<string, DbSession>()
  for (const idChunk of idChunks(normalizedIds)) {
    const placeholders = idChunk.map(() => '?').join(', ')
    const rows = database.prepare(`
      SELECT ${SESSION_SELECT_COLUMNS}
      FROM sessions
      WHERE id IN (${placeholders})
    `).all(...idChunk) as RawSessionRow[]
    for (const row of rows) sessionsById.set(row.id, toDbSession(row))
  }
  return normalizedIds.flatMap((id) => {
    const session = sessionsById.get(id)
    return session ? [session] : []
  })
}

export function listSessionWorkspacePathsInDatabase(database: Database.Database) {
  const paths = {
    preferredWorkspacePath: '$.preferredWorkspacePath', preferredProjectPath: '$.preferredProjectPath',
    workspacePath: '$.workspacePath', bindingRootPath: '$.workContext.workspaceBinding.rootPath',
  }
  const columns = Object.entries(paths).map(([name, path]) =>
    `CASE WHEN json_valid(metadata) THEN CASE WHEN json_type(metadata, '${path}') = 'text'
      THEN json_extract(metadata, '${path}') END END AS ${name}`)
  return database.prepare(`SELECT id, ${columns.join(', ')} FROM sessions`).all() as
    Array<{ id: string } & Record<keyof typeof paths, string | null>>
}
