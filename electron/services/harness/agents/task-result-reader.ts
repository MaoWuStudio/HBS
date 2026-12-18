// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'

export const ASYNC_RESULT_CONTEXT_TOKEN_BUDGET = 10_000
const DEFAULT_PAGE_TOKENS = 2_500
const INLINE_SINGLE_NOTICE_MAX_BYTES = 12_000

export interface AsyncResultManifest {
  readonly result_ref: string
  readonly media_type: string
  readonly content_hash: string
  readonly byte_length: number
  readonly token_estimate?: number
  readonly summary?: string
}

export interface AsyncResultPageMeta {
  readonly has_more: boolean
  readonly next_cursor?: string
  readonly snapshot_ref: string
}

export type AsyncResultNoticeDelivery =
  | {
      readonly mode: 'inline'
      readonly text?: string
      readonly structured?: Record<string, unknown>
      readonly manifest: AsyncResultManifest
    }
  | {
      readonly mode: 'indexed'
      readonly manifest: AsyncResultManifest
    }

export interface AsyncResultNotice {
  readonly event_ref: string
  readonly source_ref: string
  readonly kind: string
  readonly status: string
  readonly trust: 'task_data'
  readonly delivery: AsyncResultNoticeDelivery
}

export interface StoredAsyncResultRecord {
  readonly resultRef: string
  readonly rootSessionId: string
  readonly ownerSessionId: string
  readonly sourceKind: 'agent_execution' | 'workflow' | 'command' | 'worktree' | 'fork_receipt'
  readonly sourceId: string
  readonly sourceTurnId?: string
  readonly revision: number
  readonly mediaType: string
  readonly encoding: 'utf8' | 'base64'
  readonly contentHash: string
  readonly byteLength: number
  readonly tokenEstimate: number
  readonly summary?: string
  readonly rawBytes: Buffer
  readonly structuredJson?: string
  readonly createdAt: number
}

export type AsyncResultReadOutcome =
  | {
      readonly ok: true
      readonly manifest: AsyncResultManifest
      readonly page: AsyncResultPageMeta
      readonly offset: number
      readonly next_offset: number
      readonly encoding: 'utf8' | 'base64'
      readonly content: string
    }
  | {
      readonly ok: false
      readonly code: 'unavailable' | 'stale_scope' | 'invalid_cursor'
      readonly message: string
      readonly effect: 'none'
      readonly retry: 'never' | 'after_change'
    }

export function ensureAsyncTaskResultSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS async_task_results (
      result_ref TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL,
      owner_session_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_turn_id TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      media_type TEXT NOT NULL,
      encoding TEXT NOT NULL CHECK (encoding IN ('utf8', 'base64')),
      content_hash TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      token_estimate INTEGER NOT NULL,
      summary TEXT,
      raw_bytes BLOB NOT NULL,
      structured_json TEXT,
      removed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS async_task_results_source
      ON async_task_results(source_kind, source_id);
    CREATE TABLE IF NOT EXISTS async_task_result_reads (
      result_ref TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      read_kind TEXT NOT NULL CHECK (read_kind IN ('presented', 'tool_read', 'user_seen')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(result_ref, session_id, turn_id, read_kind)
    );
    CREATE INDEX IF NOT EXISTS async_task_result_reads_lookup
      ON async_task_result_reads(session_id, result_ref, read_kind);
  `)
}

export function estimateUtf8Tokens(bytesOrText: Buffer | string): number {
  const byteLength = typeof bytesOrText === 'string'
    ? Buffer.byteLength(bytesOrText, 'utf8')
    : bytesOrText.byteLength
  if (byteLength === 0) return 0
  return Math.max(1, Math.ceil(byteLength / 3.5))
}

function summarizeUtf8(text: string, maxChars = 240): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars)}…`
}

export function putImmutableAsyncResult(
  database: Database.Database,
  input: Readonly<{
    resultRef: string
    rootSessionId: string
    ownerSessionId: string
    sourceKind: StoredAsyncResultRecord['sourceKind']
    sourceId: string
    sourceTurnId?: string
    revision?: number
    mediaType?: string
    text?: string
    binaryBytes?: Buffer
    structured?: Record<string, unknown>
    summary?: string
    createdAt?: number
  }>,
): AsyncResultManifest {
  ensureAsyncTaskResultSchema(database)
  const structuredJson = input.structured !== undefined ? JSON.stringify(input.structured) : undefined
  const encoding: 'utf8' | 'base64' = input.binaryBytes ? 'base64' : 'utf8'
  const textBody = input.text ?? (structuredJson ?? '')
  const rawBytes = input.binaryBytes ?? Buffer.from(textBody, 'utf8')
  const mediaType = input.mediaType ?? (
    input.binaryBytes
      ? 'application/octet-stream'
      : structuredJson !== undefined && input.text === undefined
        ? 'application/json'
        : 'text/plain; charset=utf-8'
  )
  const contentHash = `sha256:${createHash('sha256').update(rawBytes).digest('hex')}`
  const byteLength = rawBytes.byteLength
  const tokenEstimate = estimateUtf8Tokens(rawBytes)
  const summary = input.summary ?? (encoding === 'utf8' ? summarizeUtf8(textBody) : undefined)
  const createdAt = input.createdAt ?? Date.now()
  const revision = input.revision ?? 0

  const inserted = database.prepare(`
    INSERT INTO async_task_results (
      result_ref, root_session_id, owner_session_id, source_kind, source_id, source_turn_id,
      revision, media_type, encoding, content_hash, byte_length, token_estimate,
      summary, raw_bytes, structured_json, removed, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(result_ref) DO NOTHING
  `).run(
    input.resultRef,
    input.rootSessionId,
    input.ownerSessionId,
    input.sourceKind,
    input.sourceId,
    input.sourceTurnId ?? null,
    revision,
    mediaType,
    encoding,
    contentHash,
    byteLength,
    tokenEstimate,
    summary ?? null,
    rawBytes,
    structuredJson ?? null,
    createdAt,
  )

  if (inserted.changes === 0) {
    const row: unknown = database.prepare(`
      SELECT media_type AS mediaType, content_hash AS contentHash,
             byte_length AS byteLength, token_estimate AS tokenEstimate, summary
      FROM async_task_results WHERE result_ref = ? AND root_session_id = ? AND owner_session_id = ?
    `).get(input.resultRef, input.rootSessionId, input.ownerSessionId)
    const previous = row && typeof row === 'object' ? row as Record<string, unknown> : undefined
    if (!previous || typeof previous.mediaType !== 'string' || typeof previous.contentHash !== 'string'
      || typeof previous.byteLength !== 'number' || typeof previous.tokenEstimate !== 'number') throw new Error('async_task_result_conflict')
    return toManifest({ resultRef: input.resultRef, mediaType: previous.mediaType, contentHash: previous.contentHash,
      byteLength: previous.byteLength, tokenEstimate: previous.tokenEstimate, ...(typeof previous.summary === 'string' ? { summary: previous.summary } : {}) })
  }
  return toManifest({
    resultRef: input.resultRef,
    mediaType,
    contentHash,
    byteLength,
    tokenEstimate,
    summary,
  })
}

function toManifest(input: {
  resultRef: string
  mediaType: string
  contentHash: string
  byteLength: number
  tokenEstimate?: number
  summary?: string
}): AsyncResultManifest {
  return Object.freeze({
    result_ref: input.resultRef,
    media_type: input.mediaType,
    content_hash: input.contentHash,
    byte_length: input.byteLength,
    ...(input.tokenEstimate !== undefined ? { token_estimate: input.tokenEstimate } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
  })
}

export function getStoredAsyncResult(
  database: Database.Database,
  resultRef: string,
): (StoredAsyncResultRecord & { readonly removed: boolean }) | undefined {
  ensureAsyncTaskResultSchema(database)
  const row = database.prepare(`
    SELECT result_ref AS resultRef, root_session_id AS rootSessionId, owner_session_id AS ownerSessionId,
           source_kind AS sourceKind, source_id AS sourceId, source_turn_id AS sourceTurnId,
           revision, media_type AS mediaType, encoding, content_hash AS contentHash,
           byte_length AS byteLength, token_estimate AS tokenEstimate, summary,
           raw_bytes AS rawBytes, structured_json AS structuredJson, removed, created_at AS createdAt
    FROM async_task_results WHERE result_ref = ?
  `).get(resultRef) as Record<string, unknown> | undefined
  if (!row || typeof row.resultRef !== 'string') return undefined
  const rawBytes = Buffer.isBuffer(row.rawBytes)
    ? row.rawBytes
    : Buffer.from(row.rawBytes as Uint8Array)
  return Object.freeze({
    resultRef: row.resultRef,
    rootSessionId: String(row.rootSessionId),
    ownerSessionId: String(row.ownerSessionId),
    sourceKind: row.sourceKind as StoredAsyncResultRecord['sourceKind'],
    sourceId: String(row.sourceId),
    ...(typeof row.sourceTurnId === 'string' && row.sourceTurnId ? { sourceTurnId: row.sourceTurnId } : {}),
    revision: Number(row.revision ?? 0),
    mediaType: String(row.mediaType),
    encoding: row.encoding === 'base64' ? 'base64' : 'utf8',
    contentHash: String(row.contentHash),
    byteLength: Number(row.byteLength),
    tokenEstimate: Number(row.tokenEstimate),
    ...(typeof row.summary === 'string' && row.summary ? { summary: row.summary } : {}),
    rawBytes,
    ...(typeof row.structuredJson === 'string' && row.structuredJson ? { structuredJson: row.structuredJson } : {}),
    removed: row.removed === 1,
    createdAt: Number(row.createdAt),
  })
}

export function markAsyncResultRemoved(database: Database.Database, resultRef: string): void {
  ensureAsyncTaskResultSchema(database)
  database.prepare('UPDATE async_task_results SET removed = 1 WHERE result_ref = ?').run(resultRef)
}

export function recordAsyncResultRead(
  database: Database.Database,
  input: Readonly<{
    resultRef: string
    sessionId: string
    turnId: string
    readKind: 'presented' | 'tool_read' | 'user_seen'
    now?: number
  }>,
): void {
  ensureAsyncTaskResultSchema(database)
  database.prepare(`
    INSERT INTO async_task_result_reads (result_ref, session_id, turn_id, read_kind, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(result_ref, session_id, turn_id, read_kind) DO UPDATE SET
      updated_at = excluded.updated_at
  `).run(input.resultRef, input.sessionId, input.turnId, input.readKind, input.now ?? Date.now())
}

export function hasActiveBranchAsyncResultRead(
  database: Database.Database,
  input: Readonly<{
    resultRef: string
    sessionId: string
    readKinds: readonly ('presented' | 'tool_read' | 'user_seen')[]
    isTurnActive?: (turnId: string) => boolean
  }>,
): boolean {
  ensureAsyncTaskResultSchema(database)
  if (!input.readKinds.length) return false
  const placeholders = input.readKinds.map(() => '?').join(', ')
  const rows = database.prepare(`
    SELECT turn_id AS turnId FROM async_task_result_reads
    WHERE result_ref = ? AND session_id = ? AND read_kind IN (${placeholders})
  `).all(input.resultRef, input.sessionId, ...input.readKinds) as Array<{ turnId?: unknown }>
  const turns = rows.flatMap((row) => typeof row.turnId === 'string' && row.turnId ? [row.turnId] : [])
  if (!turns.length) return false
  if (!input.isTurnActive) return true
  return turns.some((turnId) => input.isTurnActive!(turnId))
}

function encodeResultCursor(payload: {
  sessionId: string
  resultRef: string
  contentHash: string
  offset: number
}): string {
  const body = JSON.stringify([payload.sessionId, payload.resultRef, payload.contentHash, payload.offset])
  const sig = createHash('sha256').update(`hbs-result-cursor:v1:${body}`).digest('hex').slice(0, 16)
  return Buffer.from(`${sig}.${body}`, 'utf8').toString('base64url')
}

function decodeResultCursor(cursor: string): {
  sessionId: string
  resultRef: string
  contentHash: string
  offset: number
} | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const dot = raw.indexOf('.')
    if (dot !== 16) return null
    const sig = raw.slice(0, 16)
    const body = raw.slice(17)
    const expected = createHash('sha256').update(`hbs-result-cursor:v1:${body}`).digest('hex').slice(0, 16)
    if (sig !== expected) return null
    const parsed: unknown = JSON.parse(body)
    if (
      !Array.isArray(parsed)
      || parsed.length !== 4
      || typeof parsed[0] !== 'string'
      || typeof parsed[1] !== 'string'
      || typeof parsed[2] !== 'string'
      || !Number.isSafeInteger(parsed[3])
      || parsed[3] < 0
    ) {
      return null
    }
    return {
      sessionId: parsed[0],
      resultRef: parsed[1],
      contentHash: parsed[2],
      offset: parsed[3],
    }
  } catch {
    return null
  }
}

/**
 * Finds the largest byte index `<= candidateEnd` (> `start`) that does not
 * split a multi-byte UTF-8 codepoint in `buffer`.
 */
export function alignUtf8PageEnd(buffer: Buffer, start: number, candidateEnd: number): number {
  if (candidateEnd >= buffer.byteLength) return buffer.byteLength
  let end = candidateEnd
  // Step back over UTF-8 continuation bytes (10xxxxxx).
  while (end > start && (buffer[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1
  }
  if (end <= start) {
    // Pathological invalid byte sequence: advance up to 4 bytes so pagination always progresses.
    return Math.min(buffer.byteLength, start + 4)
  }
  return end
}

export function readTaskResultPage(
  database: Database.Database,
  input: Readonly<{
    callerSessionId: string
    callerRootSessionId: string
    callerTurnId?: string
    ref: string
    cursor?: string
    pageTokens?: number
    isSourceAuthorized?: (record: StoredAsyncResultRecord) => boolean
  }>,
): AsyncResultReadOutcome {
  const stored = getStoredAsyncResult(database, input.ref)
  if (!stored || stored.removed) {
    return {
      ok: false,
      code: 'unavailable',
      message: `Task result "${input.ref}" is unavailable.`,
      effect: 'none',
      retry: 'never',
    }
  }
  if (
    stored.rootSessionId !== input.callerRootSessionId
    || (input.isSourceAuthorized && !input.isSourceAuthorized(stored))
  ) {
    return {
      ok: false,
      code: 'stale_scope',
      message: `Task result "${input.ref}" is outside the current active branch or session authority.`,
      effect: 'none',
      retry: 'never',
    }
  }

  let offset = 0
  if (input.cursor !== undefined) {
    const decoded = decodeResultCursor(input.cursor)
    if (!decoded || decoded.resultRef !== input.ref) {
      return {
        ok: false,
        code: 'invalid_cursor',
        message: 'Result cursor is malformed or targets a different result_ref.',
        effect: 'none',
        retry: 'after_change',
      }
    }
    if (decoded.sessionId !== input.callerSessionId || decoded.contentHash !== stored.contentHash) {
      return {
        ok: false,
        code: 'stale_scope',
        message: 'Result cursor belongs to a different session scope or snapshot hash.',
        effect: 'none',
        retry: 'after_change',
      }
    }
    offset = Math.min(decoded.offset, stored.byteLength)
  }

  const pageTokens = Math.max(1, Math.floor(input.pageTokens ?? DEFAULT_PAGE_TOKENS))
  const maxWindowBytes = Math.max(4, pageTokens * 4)
  const rawCandidateEnd = Math.min(stored.byteLength, offset + maxWindowBytes)
  const nextOffset = stored.encoding === 'utf8'
    ? alignUtf8PageEnd(stored.rawBytes, offset, rawCandidateEnd)
    : rawCandidateEnd
  const slice = stored.rawBytes.subarray(offset, nextOffset)
  const content = stored.encoding === 'utf8'
    ? slice.toString('utf8')
    : slice.toString('base64')
  const hasMore = nextOffset < stored.byteLength
  const page: AsyncResultPageMeta = hasMore
    ? {
        has_more: true,
        next_cursor: encodeResultCursor({
          sessionId: input.callerSessionId,
          resultRef: stored.resultRef,
          contentHash: stored.contentHash,
          offset: nextOffset,
        }),
        snapshot_ref: stored.contentHash,
      }
    : {
        has_more: false,
        snapshot_ref: stored.contentHash,
      }

  if (input.callerTurnId && !hasMore && offset === 0) {
    // Full body read in a single call counts as tool_read for this turn.
    recordAsyncResultRead(database, {
      resultRef: stored.resultRef,
      sessionId: input.callerSessionId,
      turnId: input.callerTurnId,
      readKind: 'tool_read',
    })
  } else if (input.callerTurnId && !hasMore) {
    // Reaching the final page also marks tool_read on the consuming turn.
    recordAsyncResultRead(database, {
      resultRef: stored.resultRef,
      sessionId: input.callerSessionId,
      turnId: input.callerTurnId,
      readKind: 'tool_read',
    })
  }

  return {
    ok: true,
    manifest: toManifest(stored),
    page,
    offset,
    next_offset: nextOffset,
    encoding: stored.encoding,
    content,
  }
}

export interface PendingNoticeCandidate {
  readonly eventRef: string
  readonly sourceRef: string
  readonly kind: string
  readonly status: string
  readonly manifest: AsyncResultManifest
  readonly inlineText?: string
  readonly inlineStructured?: Record<string, unknown>
}

export function projectAsyncNoticesWithinBudget(
  candidates: readonly PendingNoticeCandidate[],
  tokenBudget = ASYNC_RESULT_CONTEXT_TOKEN_BUDGET,
): {
  readonly notices: readonly AsyncResultNotice[]
  readonly includedEventRefs: readonly string[]
  readonly hasRemainingItems: boolean
} {
  const notices: AsyncResultNotice[] = []
  const includedEventRefs: string[] = []
  // Reserve 400 tokens for the Host wrapper header/instructions.
  let remainingTokens = Math.max(200, tokenBudget - 400)
  const allowInline = candidates.length <= 4

  for (const candidate of candidates) {
    const indexedNotice: AsyncResultNotice = {
      event_ref: candidate.eventRef,
      source_ref: candidate.sourceRef,
      kind: candidate.kind,
      status: candidate.status,
      trust: 'task_data',
      delivery: {
        mode: 'indexed',
        manifest: candidate.manifest,
      },
    }
    const indexedTokens = estimateUtf8Tokens(JSON.stringify(indexedNotice))

    if (
      allowInline
      && candidate.manifest.byte_length <= INLINE_SINGLE_NOTICE_MAX_BYTES
      && (candidate.inlineText !== undefined || candidate.inlineStructured !== undefined)
    ) {
      const inlineNotice: AsyncResultNotice = {
        event_ref: candidate.eventRef,
        source_ref: candidate.sourceRef,
        kind: candidate.kind,
        status: candidate.status,
        trust: 'task_data',
        delivery: {
          mode: 'inline',
          ...(candidate.inlineText !== undefined ? { text: candidate.inlineText } : {}),
          ...(candidate.inlineStructured !== undefined ? { structured: candidate.inlineStructured } : {}),
          manifest: candidate.manifest,
        },
      }
      const inlineTokens = estimateUtf8Tokens(JSON.stringify(inlineNotice))
      if (inlineTokens <= remainingTokens) {
        notices.push(inlineNotice)
        includedEventRefs.push(candidate.eventRef)
        remainingTokens -= inlineTokens
        continue
      }
    }

    if (indexedTokens <= remainingTokens || notices.length === 0) {
      notices.push(indexedNotice)
      includedEventRefs.push(candidate.eventRef)
      remainingTokens = Math.max(0, remainingTokens - indexedTokens)
    } else {
      break
    }
  }

  return Object.freeze({
    notices: Object.freeze(notices),
    includedEventRefs: Object.freeze(includedEventRefs),
    hasRemainingItems: includedEventRefs.length < candidates.length,
  })
}
