// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import type { RendererToolResultReadRequest, RendererToolResultTextPage } from '@shared/chat/rendererToolResultReadback'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './database/harness-session-transcript-owner'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './database/product-visible-message-count'
import { hydrateInheritedPlainMessageRow, isInheritedPlainMessageMetadata } from './database/session-branch-plain-projection'
import { hasStoredTextSlots, readSinglePackedToolCallResult } from './database/session-text-storage'
import { hashRendererToolResult, record, splitRendererToolResult, textBoundaryBefore } from './renderer-tool-result-text'

const READBACK_PAGE_CHARACTERS = 32 * 1024
type Candidate = { name?: unknown; result?: unknown; callIndex?: unknown; metadata?: unknown }
const SELECT_SETTLED_CALL = `SELECT json_extract(call.value, '$.name') AS name,
                                  json_extract(call.value, '$.result') AS result,
                                  CAST(call.key AS INTEGER) AS callIndex`
const SETTLED_CALL_PREDICATE = `call.type = 'object' AND json_extract(call.value, '$.id') = ?
  AND json_extract(call.value, '$.status') = 'completed' AND json_extract(call.value, '$.parentCallId') IS NULL`

export function parseToolResultRequest(value: unknown): RendererToolResultReadRequest {
  const input = record(value)
  if (!input || Object.keys(input).length !== 6
    || typeof input.sessionId !== 'string' || !input.sessionId.trim()
    || typeof input.messageId !== 'string' || !input.messageId.trim()
    || typeof input.toolCallId !== 'string' || !input.toolCallId.trim()
    || typeof input.resultVersion !== 'string' || !/^[a-f0-9]{64}$/u.test(input.resultVersion)
    || typeof input.historySequence !== 'number' || !Number.isSafeInteger(input.historySequence) || input.historySequence < 1
    || typeof input.offset !== 'number' || !Number.isSafeInteger(input.offset) || input.offset < 0) {
    throw new TypeError('renderer_tool_result_read_request_invalid')
  }
  return {
    sessionId: input.sessionId, messageId: input.messageId, toolCallId: input.toolCallId,
    historySequence: input.historySequence, resultVersion: input.resultVersion, offset: input.offset,
  }
}

function readText(database: Database.Database, request: RendererToolResultReadRequest, onDirect?: () => void): string {
  const unavailable = () => { throw new Error('renderer_tool_result_readback_unavailable') }
  if (resolveHarnessSessionTranscriptOwnerInDatabase(database, request.sessionId) !== 'core_v1') return unavailable()
  // Stored assistant call projections are written in the same transaction as
  // settlement. Select exactly the current visible row and call, never raw MCP
  // metadata, provider messages or archived revisions. A sparse branch row
  // resolves its retained call via the child's own verified history reference.
  let candidates = database.prepare(`
    ${SELECT_SETTLED_CALL}, messages.metadata AS metadata
    FROM messages, json_each(CASE WHEN json_valid(messages.tool_calls) THEN messages.tool_calls ELSE '[]' END) AS call
    WHERE messages.session_id = ? AND messages.id = ? AND messages.history_sequence = ?
      AND role = 'assistant' AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
      AND ${SETTLED_CALL_PREDICATE}
  `).all(request.sessionId, request.messageId, request.historySequence, request.toolCallId) as Candidate[]
  const direct = candidates.length > 0
  if (!direct) {
    const metadata = database.prepare('SELECT metadata FROM messages WHERE session_id = ? AND id = ? AND history_sequence = ?')
      .pluck().get(request.sessionId, request.messageId, request.historySequence) as string | null | undefined
    if (!isInheritedPlainMessageMetadata(metadata)) return unavailable()
    const row = database.prepare(`
      SELECT id, session_id AS sessionId, role, history_sequence AS historySequence,
        content, metadata, segments, thinking, attachments, tool_calls AS toolCalls
      FROM messages WHERE session_id = ? AND id = ? AND history_sequence = ?
        AND role = 'assistant' AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
    `).get(request.sessionId, request.messageId, request.historySequence) as Readonly<{
      id: string; sessionId: string; role: string; historySequence: number; content: string;
      metadata: string | null; segments: string | null; thinking: string | null;
      attachments: string | null; toolCalls: string | null;
    }> | undefined
    if (row && isInheritedPlainMessageMetadata(row.metadata)) {
      const resolved = hydrateInheritedPlainMessageRow(database, row)
      candidates = database.prepare(`
        ${SELECT_SETTLED_CALL} FROM json_each(?) AS call WHERE ${SETTLED_CALL_PREDICATE}
      `).all(resolved.toolCalls ?? '[]', request.toolCallId) as Candidate[]
    }
  }
  const [call] = candidates
  if (candidates.length !== 1 || typeof call?.name !== 'string' || typeof call.result !== 'string') return unavailable()
  let resolvedResult = call.result
  if (
    direct
    && resolvedResult === ''
    && typeof call.callIndex === 'number'
    && Number.isSafeInteger(call.callIndex)
    && typeof call.metadata === 'string'
    && hasStoredTextSlots(call.metadata)
  ) {
    try {
      const unpacked = readSinglePackedToolCallResult(
        database,
        [request.sessionId, request.messageId],
        call.metadata,
        call.callIndex,
      )
      if (unpacked === undefined) return unavailable()
      resolvedResult = unpacked
    } catch {
      return unavailable()
    }
  }
  if (hashRendererToolResult(call.name, resolvedResult) !== request.resultVersion) return unavailable()
  const text = splitRendererToolResult(call.name, resolvedResult)?.output
  if (!text) return unavailable()
  if (direct && !(typeof call.metadata === 'string' && hasStoredTextSlots(call.metadata))) onDirect?.()
  return text
}

function page(text: string, offset: number): RendererToolResultTextPage {
  if (offset >= text.length || textBoundaryBefore(text, offset) !== offset) {
    throw new Error('renderer_tool_result_readback_unavailable')
  }
  const end = textBoundaryBefore(text, Math.min(offset + READBACK_PAGE_CHARACTERS, text.length))
  return { text: text.slice(offset, end), offset, nextOffset: end < text.length ? end : null }
}

export function readRendererToolResultTextInDatabase(database: Database.Database, value: unknown): RendererToolResultTextPage {
  const request = parseToolResultRequest(value)
  return page(readText(database, request), request.offset)
}

function visibleToolCallDigest(db: Database.Database, request: RendererToolResultReadRequest): string | undefined {
  const raw = db.prepare(`SELECT CAST(tool_calls AS BLOB) FROM main.messages WHERE session_id=? AND id=? AND role='assistant'
    AND history_sequence=? AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}`).pluck().get(request.sessionId, request.messageId, request.historySequence)
  return Buffer.isBuffer(raw) ? createHash('sha256').update(raw).digest('hex') : undefined
}

/** The Host checks the SQLite witness both before dispatch and after delivery. */
export class OpenToolResultTexts {
  private readonly texts = new Map<string, { token: string; text: string; db: Database.Database; rawDigest?: string; version: number }>()
  release(reader: string): void { this.texts.delete(reader) }
  read(db: Database.Database, request: RendererToolResultReadRequest, reader?: string, token?: string) {
    if (!reader || !token) return page(readText(db, request), request.offset)
    const version = Number(db.pragma('main.data_version', { simple: true }))
    const cached = this.texts.get(reader)
    if (cached?.token === token && cached.db === db) {
      if (cached.version === version) return page(cached.text, request.offset)
      // External incremental writes can alter TEXT or BLOB bytes without SQL
      // triggers. Verify the original bytes, visibility and session owner in
      // this read snapshot without retaining or reparsing other tools' results.
      if (cached.rawDigest && resolveHarnessSessionTranscriptOwnerInDatabase(db, request.sessionId) === 'core_v1'
        && cached.rawDigest === visibleToolCallDigest(db, request)) {
        cached.version = version
        return page(cached.text, request.offset)
      }
    }
    this.release(reader)
    let direct = false
    const text = readText(db, request, () => { direct = true })
    const result = page(text, request.offset)
    const rawDigest = direct ? visibleToolCallDigest(db, request) : undefined
    this.texts.set(reader, { token, text, db, rawDigest, version })
    return result
  }
}
