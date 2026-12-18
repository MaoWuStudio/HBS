// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import type Database from 'better-sqlite3'
import {
  COLD_TEXT_ZSTD_MIN_BYTES,
  compressTextBlobZstd,
  HISTORY_TEXT_REFS_TABLE,
  MESSAGE_TEXT_REFS_TABLE,
  SESSION_TEXT_BLOBS_TABLE,
  SESSION_TEXT_COMPRESSION_SKIP_TABLE,
  TEXT_BLOB_ENCODING_RAW,
  TEXT_BLOB_ENCODING_ZSTD,
} from './session-text-storage'
import { HBS_HARNESS_CORE_TURNS_TABLE } from './hbs-harness-storage-schema'
import { SESSION_HISTORY_ROLLOUTS_TABLE } from './session-history-lineage-schema'

export const DEFAULT_COLD_TEXT_AGE_MS = 10 * 60 * 1000

const COLD_COMPRESS_BATCH_LIMIT = 8
const COLD_COMPRESS_MIN_SAVINGS_BYTES = 128
const COLD_COMPRESS_MAX_RATIO = 0.85

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name))
}

export interface ColdTextCompressionOptions {
  /** Minimum idle age before a referenced session's text blobs are compressed. Defaults to 10 minutes. */
  readonly coldAgeMs?: number
  /** Reference wall-clock timestamp (ms). Defaults to Date.now(). */
  readonly nowMs?: number
  /** Maximum blobs inspected in one grant. */
  readonly batchLimit?: number
}

function buildColdBlobPredicate(db: Database.Database): { sql: string; params: (cutoff: number) => unknown[] } {
  const hasSkip = tableExists(db, SESSION_TEXT_COMPRESSION_SKIP_TABLE)
  const hasMessageRefs = tableExists(db, MESSAGE_TEXT_REFS_TABLE) && tableExists(db, 'sessions')
  const hasHistoryRefs = tableExists(db, HISTORY_TEXT_REFS_TABLE)
    && tableExists(db, SESSION_HISTORY_ROLLOUTS_TABLE)
    && tableExists(db, 'sessions')
  const hasTurns = hasMessageRefs && tableExists(db, HBS_HARNESS_CORE_TURNS_TABLE)

  const clauses: string[] = [
    `b.encoding = ${TEXT_BLOB_ENCODING_RAW}`,
    `b.raw_byte_length >= ${COLD_TEXT_ZSTD_MIN_BYTES}`,
  ]
  if (hasSkip) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM main.${SESSION_TEXT_COMPRESSION_SKIP_TABLE} sk WHERE sk.digest = b.digest)`)
  }
  if (hasMessageRefs) {
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM main.${MESSAGE_TEXT_REFS_TABLE} r
      JOIN main.sessions s ON s.id = r.owner
      WHERE r.digest = b.digest AND s.updated_at > ?
    )`)
  }
  if (hasHistoryRefs) {
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM main.${HISTORY_TEXT_REFS_TABLE} r
      JOIN main.${SESSION_HISTORY_ROLLOUTS_TABLE} ro ON ro.rollout_id = r.owner
      JOIN main.sessions s ON s.id = ro.session_id
      WHERE r.digest = b.digest AND ro.sealed_at IS NULL AND s.updated_at > ?
    )`)
  }
  if (hasTurns) {
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM main.${MESSAGE_TEXT_REFS_TABLE} r
      JOIN main.${HBS_HARNESS_CORE_TURNS_TABLE} t ON t.session_id = r.owner
      WHERE r.digest = b.digest AND t.status = 'running'
    )`)
    if (hasHistoryRefs) clauses.push(`NOT EXISTS (
      SELECT 1 FROM main.${HISTORY_TEXT_REFS_TABLE} r
      JOIN main.${SESSION_HISTORY_ROLLOUTS_TABLE} ro ON ro.rollout_id = r.owner
      JOIN main.${HBS_HARNESS_CORE_TURNS_TABLE} t ON t.session_id = ro.session_id
      WHERE r.digest = b.digest AND t.status = 'running'
    )`)
  }

  return {
    sql: clauses.join(' AND '),
    params: (cutoff: number) => {
      const bound: unknown[] = []
      if (hasMessageRefs) bound.push(cutoff)
      if (hasHistoryRefs) bound.push(cutoff)
      return bound
    },
  }
}

export function hasColdCompressibleSessionTextBlobs(
  db: Database.Database,
  options?: ColdTextCompressionOptions,
): boolean {
  if (!tableExists(db, SESSION_TEXT_BLOBS_TABLE)) return false
  const now = options?.nowMs ?? Date.now()
  const coldAgeMs = options?.coldAgeMs ?? DEFAULT_COLD_TEXT_AGE_MS
  const cutoff = now - coldAgeMs
  const predicate = buildColdBlobPredicate(db)
  return Boolean(
    db.prepare(`SELECT 1 FROM main.${SESSION_TEXT_BLOBS_TABLE} b WHERE ${predicate.sql} LIMIT 1`)
      .get(...predicate.params(cutoff)),
  )
}

interface ColdCandidate {
  readonly digest: string
  readonly rawByteLength: number
  readonly bytes: Buffer
}

/**
 * Losslessly compresses one small batch of cold uncompressed blobs in
 * `session_text_blobs` with zstd. Compression and round-trip verification run
 * outside SQLite's writer lock; each blob is updated with an atomic CAS so
 * concurrent readers or writers never observe partial state.
 */
export function compressColdSessionTextBlobBatch(
  db: Database.Database,
  options?: ColdTextCompressionOptions,
): boolean {
  if (!tableExists(db, SESSION_TEXT_BLOBS_TABLE)) return false
  const now = options?.nowMs ?? Date.now()
  const coldAgeMs = options?.coldAgeMs ?? DEFAULT_COLD_TEXT_AGE_MS
  const cutoff = now - coldAgeMs
  const limit = Math.max(1, Math.min(32, Math.trunc(options?.batchLimit ?? COLD_COMPRESS_BATCH_LIMIT)))
  const predicate = buildColdBlobPredicate(db)

  const candidates = db.prepare(`
    SELECT b.digest, b.raw_byte_length AS rawByteLength, b.bytes
    FROM main.${SESSION_TEXT_BLOBS_TABLE} b
    WHERE ${predicate.sql}
    ORDER BY b.rowid ASC
    LIMIT ?
  `).all(...predicate.params(cutoff), limit) as ColdCandidate[]

  if (candidates.length === 0) return false

  const prepared: Array<
    | { readonly kind: 'compress'; readonly digest: string; readonly rawByteLength: number; readonly original: Buffer; readonly compressed: Buffer }
    | { readonly kind: 'skip'; readonly digest: string }
  > = []

  for (const candidate of candidates) {
    if (
      !Buffer.isBuffer(candidate.bytes)
      || candidate.bytes.length !== candidate.rawByteLength
      || createHash('sha256').update(candidate.bytes).digest('hex') !== candidate.digest
    ) {
      console.warn('[Database] Skipped cold zstd compression for unreadable text blob', candidate.digest)
      prepared.push({ kind: 'skip', digest: candidate.digest })
      continue
    }
    try {
      const compressed = compressTextBlobZstd(candidate.bytes)
      const worthCompressing =
        compressed.length + COLD_COMPRESS_MIN_SAVINGS_BYTES <= candidate.bytes.length
        && compressed.length <= Math.floor(candidate.bytes.length * COLD_COMPRESS_MAX_RATIO)
      if (!worthCompressing) {
        prepared.push({ kind: 'skip', digest: candidate.digest })
        continue
      }
      const roundTripped = zstdDecompressSync(compressed)
      if (!roundTripped.equals(candidate.bytes)) {
        console.warn('[Database] Rejected cold zstd round-trip mismatch for text blob', candidate.digest)
        prepared.push({ kind: 'skip', digest: candidate.digest })
        continue
      }
      prepared.push({
        kind: 'compress',
        digest: candidate.digest,
        rawByteLength: candidate.rawByteLength,
        original: candidate.bytes,
        compressed,
      })
    } catch (error) {
      console.warn('[Database] Deferred cold zstd compression for text blob', candidate.digest, error)
      prepared.push({ kind: 'skip', digest: candidate.digest })
    }
  }

  const hasSkipTable = tableExists(db, SESSION_TEXT_COMPRESSION_SKIP_TABLE)
  db.transaction(() => {
    const updateBlob = db.prepare(`
      UPDATE main.${SESSION_TEXT_BLOBS_TABLE} AS b
      SET encoding = ${TEXT_BLOB_ENCODING_ZSTD}, bytes = ?
      WHERE digest = ? AND raw_byte_length = ? AND bytes = ? AND ${predicate.sql}
    `)
    const markSkip = hasSkipTable
      ? db.prepare(`
          INSERT OR IGNORE INTO main.${SESSION_TEXT_COMPRESSION_SKIP_TABLE}(digest)
          SELECT digest FROM main.${SESSION_TEXT_BLOBS_TABLE} WHERE digest = ?
        `)
      : undefined
    for (const action of prepared) {
      if (action.kind === 'compress') {
        // A foreground turn can start while the worker compresses outside the lock.
        updateBlob.run(action.compressed, action.digest, action.rawByteLength, action.original, ...predicate.params(cutoff))
      } else {
        markSkip?.run(action.digest)
      }
    }
  }).immediate()

  if (!hasSkipTable && !prepared.some((action) => action.kind === 'compress')) return false
  return candidates.length === limit
    && hasColdCompressibleSessionTextBlobs(db, { coldAgeMs, nowMs: now })
}
