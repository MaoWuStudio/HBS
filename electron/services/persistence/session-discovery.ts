// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type {
  SessionIndexCursor, SessionIndexPage, SessionIndexPageRequest, SessionSearchPage, SessionSearchRequest,
} from '@shared/chat/sessionDiscovery'
import { listLiveSessionIndexFromDatabase } from './database/session-read-model'
import { projectRendererSessionIndexCandidates } from './session-index-projection'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './database/product-visible-message-count'
import { unpackMessageRow } from './database/session-message-reader'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY, isInheritedPlainMessageMetadata } from './database/session-branch-plain-projection'
import { resolveStoredMessageContent, STORED_TEXT_SLOTS_MANIFEST_KEY } from './database/session-text-storage'

const INDEX_PAGE_SIZE = 200
const SEARCH_PAGE_SIZE = 256

function entries(db: Database.Database, ids: string[]) {
  return projectRendererSessionIndexCandidates(listLiveSessionIndexFromDatabase(db, ids))
}

// Seek by the last *visible* key. Internal rows never cross the bridge, even as cursors.
export function readSessionIndexPage(db: Database.Database, request: SessionIndexPageRequest): SessionIndexPage {
  let cursor = request.cursor
  let lastVisible: SessionIndexCursor | null = null
  const sessions: SessionIndexPage['sessions'] = []
  const included = entries(db, [...new Set(request.includeSessionIds)])
  const includedIds = new Set(included.map(item => item.id))
  const parents = included.flatMap(item => item.parentSessionId ? [item.parentSessionId] : [])
  included.push(...entries(db, [...new Set(parents)].filter(id => !includedIds.has(id))))
  for (;;) {
    const keys = db.prepare(`SELECT activity_at AS activityAt, session_id AS sessionId FROM session_activity
      ${cursor ? 'WHERE (activity_at, session_id) < (?, ?)' : ''}
      ORDER BY activity_at DESC, session_id DESC LIMIT ?`)
      .all(...(cursor ? [cursor.activityAt, cursor.sessionId] : []), INDEX_PAGE_SIZE + 1) as SessionIndexCursor[]
    const batch = new Map(entries(db, keys.map(key => key.sessionId)).map(item => [item.id, item]))
    for (const key of keys) {
      const item = batch.get(key.sessionId)
      if (!item) continue
      if (sessions.length === INDEX_PAGE_SIZE) return { sessions, included, nextCursor: lastVisible }
      lastVisible = key
      sessions.push(item)
    }
    if (keys.length <= INDEX_PAGE_SIZE) return { sessions, included, nextCursor: null }
    cursor = keys.at(-1)
  }
}

interface SearchRow {
  sessionId: string
  id: string
  historySequence: number
  role: string
  content: string
  metadata: string | null
}

// Keep attachment bytes, reasoning, tool JSON and provider context out of the scan.
// The full inherited marker is required to validate the ancestor before reading it.
const searchRows = `SELECT session_id AS sessionId, id, history_sequence AS historySequence, role, content,
  CASE WHEN content = '' AND json_valid(metadata) THEN CASE
    WHEN json_type(metadata, '$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}') IS NOT NULL THEN metadata
    WHEN json_type(metadata, '$.${STORED_TEXT_SLOTS_MANIFEST_KEY}.c') IS NOT NULL
      THEN json_object('${STORED_TEXT_SLOTS_MANIFEST_KEY}', json_extract(metadata, '$.${STORED_TEXT_SLOTS_MANIFEST_KEY}'))
  END END AS metadata
  FROM messages WHERE role IN ('user', 'assistant') AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
    AND CASE WHEN json_valid(metadata) THEN NOT (
      COALESCE(json_extract(metadata, '$.hbsLiveVoiceCallTurnV1.syntheticUserPlaceholder'), 0)
      OR COALESCE(json_extract(metadata, '$.hbsLiveVoiceCallTurnV1.syntheticAssistantPlaceholder'), 0)
    ) ELSE 1 END`

function excerpt(text: string, start: number, length: number) {
  const before = Array.from(text.slice(Math.max(0, start - 80), start)).slice(-40).join('')
  const after = Array.from(text.slice(start + length, start + length + 160)).slice(0, 80).join('')
  return ((before.length < start ? '…' : '') + before + text.slice(start, start + length) + after
    + (start + length + after.length < text.length ? '…' : '')).replace(/\s+/gu, ' ')
}

// One bounded read transaction per scan page. Search only the visible text projection,
// including inherited and compressed bodies. Tool payloads, reasoning and metadata are never searched.
export function searchSessionText(db: Database.Database, request: SessionSearchRequest): SessionSearchPage {
  const result: SessionSearchPage = { hits: [], nextCursor: null, unreadable: 0 }
  const needle = request.query.trim().toLowerCase()
  if (!needle) return result
  const ids = entries(db, [...new Set(request.sessionIds)])
    .filter(entry => entry.sessionKind === 'conversation').map(entry => entry.id)
  if (!ids.length) return result
  const { cursor } = request
  // Splitting the current session from the rest lets SQLite seek directly to
  // its sequence. A tuple predicate combined with IN rescans its prefix.
  const continued = cursor && ids.includes(cursor.sessionId)
  const rows = db.prepare(`
    ${continued ? searchRows + ' AND session_id = @id AND history_sequence > @sequence UNION ALL' : ''}
    ${searchRows} AND session_id IN (SELECT value FROM json_each(@ids) ${cursor ? 'WHERE value > @id' : ''})
    ORDER BY sessionId, historySequence LIMIT @size`)
    .iterate({ ids: JSON.stringify(ids), id: cursor?.sessionId ?? '', sequence: cursor?.sequence ?? 0,
      size: SEARCH_PAGE_SIZE + 1 }) as IterableIterator<SearchRow>
  let last: SearchRow | undefined
  let scanned = 0
  const inherited = db.prepare(`SELECT segments, thinking, tool_calls AS toolCalls, attachments
    FROM messages WHERE session_id = ? AND id = ?`)
  for (const row of rows) {
    if (++scanned > SEARCH_PAGE_SIZE && last) {
      result.nextCursor = { sessionId: last.sessionId, sequence: last.historySequence }
      break
    }
    last = row
    if (!row.content && !row.metadata) continue
    try {
      let content = row.content
      if (isInheritedPlainMessageMetadata(row.metadata)) {
        const fields = inherited.get(row.sessionId, row.id) as Record<string, string | null>
        content = unpackMessageRow(db, { ...row, ...fields }, { imageRead: 'text', textRead: 'skip_tool_calls' }).content
      } else if (row.metadata) {
        content = resolveStoredMessageContent(db, [row.sessionId, row.id], content, row.metadata)
        if (!content) result.unreadable++
      }
      const position = content.toLowerCase().indexOf(needle)
      if (position !== -1) {
        result.hits.push({ sessionId: row.sessionId, messageId: row.id, excerpt: excerpt(content, position, needle.length) })
      }
    } catch {
      result.unreadable++
    }
  }
  return result
}
