// SPDX-License-Identifier: MPL-2.0
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { serializeJson, type JsonValue } from '@hongbaoshu/harness-core'
import type Database from 'better-sqlite3'
import { hashRendererToolResult, preservesRendererToolResultShape, splitRendererToolResult } from '../renderer-tool-result-text'

export const SESSION_TEXT_BLOBS_TABLE = 'session_text_blobs' as const
export const MESSAGE_TEXT_REFS_TABLE = 'message_text_refs' as const
export const HISTORY_TEXT_REFS_TABLE = 'history_text_refs' as const
export const SESSION_TEXT_COMPRESSION_SKIP_TABLE = 'session_text_compression_skip' as const
export const STORED_TEXT_SLOTS_MANIFEST_KEY = 'hbsStoredTextSlotsV1' as const
export const TEXT_BLOB_ENCODING_RAW = 0 as const
export const TEXT_BLOB_ENCODING_ZSTD = 1 as const
const TEXT_CAS_MIN_BYTES = 256 as const
export const COLD_TEXT_ZSTD_MIN_BYTES = 1024 as const
export const CORRUPTED_SESSION_TEXT_PLACEHOLDER = '[历史正文数据损坏或已丢失]'

const MANIFEST_MARKER = `"${STORED_TEXT_SLOTS_MANIFEST_KEY}":`
const DIGEST_RE = /^[a-f0-9]{64}$/u
// Lower bound in UTF-16 code units: max 3 UTF-8 bytes per BMP unit, 86 * 3 = 258 >= 256.
const MIN_PACKABLE_UTF16_CHARS = Math.ceil(TEXT_CAS_MIN_BYTES / 3)
const SQLITE_DIGEST_CHUNK_SIZE = 400

type TextOwner = readonly [sessionOrRolloutId: string, messageIdOrEntryOrdinal: string | number]

export interface TextFields {
  readonly id?: string
  readonly role?: string
  readonly content: string
  readonly thinking?: string | null
  readonly segments?: string | null
  readonly toolCalls?: string | null
  readonly metadata?: string | null
}

interface StoredTextManifestV1 {
  /** Packed row.content digest (64-hex). Only set when content.trim() !== ''. */
  c?: string
  /** Packed row.thinking digest (64-hex). */
  t?: string
  /** Packed segments[index].content slots: [index, digest][]. */
  s?: readonly (readonly [number, string])[]
  /** Packed toolCalls[index].result slots: [index, digest][]. */
  tc?: readonly (readonly [number, string])[]
  /** Packed harnessCoreMessageV1.content[index].text slots: [index, digest][]. */
  mc?: readonly (readonly [number, string])[]
  /** Packed harnessCoreMessageV1.reasoning digest (64-hex). */
  mr?: string
  /** Packed harnessCoreMessageV1.assistantParts[index].text slots: [index, digest][]. */
  ma?: readonly (readonly [number, string])[]
  /**
   * Serialization mask for restoring exact JSON byte representation:
   * bit 1 = metadata uses serializeJson; bit 2 = toolCalls uses serializeJson.
   */
  k?: number
  /**
   * Precomputed deferred renderer preview for a deferrable role='tool' row:
   * [toolName, resultReadbackVersion, previewJson].
   */
  dp?: readonly [string, string, string]
}

type PackedSessionTexts<T extends TextFields = TextFields> = {
  readonly row: T
  readonly blobs: ReadonlyMap<string, Buffer>
  readonly deferred?: ProjectedDeferredToolResult
}

export interface UnpackSessionTextsOptions {
  readonly degradeCorrupted?: boolean
  readonly textRead?: 'full' | 'skip_tool_calls' | 'defer_tool_results'
}

export interface ProjectedDeferredToolResult {
  readonly toolName: string
  readonly preview: string
  readonly resultReadbackVersion: string
}

// Only read-model rows constructed here carry an attested deferred tool preview.
const projectedDeferredToolRows = new WeakMap<object, ProjectedDeferredToolResult>()

export function readProjectedDeferredToolResult(row: object): ProjectedDeferredToolResult | undefined {
  return projectedDeferredToolRows.get(row)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function ownerTable([, key]: TextOwner): typeof MESSAGE_TEXT_REFS_TABLE | typeof HISTORY_TEXT_REFS_TABLE {
  return typeof key === 'number' ? HISTORY_TEXT_REFS_TABLE : MESSAGE_TEXT_REFS_TABLE
}

function parseJson(text: string | null | undefined): unknown {
  if (!text) return undefined
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST_RE.test(value)
}

function isIndexDigestPairs(value: unknown): value is readonly (readonly [number, string])[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => (
    Array.isArray(entry)
    && entry.length === 2
    && typeof entry[0] === 'number'
    && Number.isSafeInteger(entry[0])
    && entry[0] >= 0
    && isDigest(entry[1])
  ))
}

function isDeferredPreviewTuple(value: unknown): value is readonly [string, string, string] {
  return Array.isArray(value)
    && value.length === 3
    && typeof value[0] === 'string' && value[0].length > 0
    && isDigest(value[1])
    && typeof value[2] === 'string'
}

export function hasStoredTextSlots(metadata: string | null | undefined): boolean {
  return typeof metadata === 'string' && metadata.includes(MANIFEST_MARKER)
}

function isPackableText(value: unknown, isContentColumn: boolean, isToolRow: boolean): value is string {
  if (typeof value !== 'string' || value.length < MIN_PACKABLE_UTF16_CHARS) return false
  // Keep GenUI bundleDigest strings inline so CAS bundle GC SQL scans see them directly.
  if (value.includes('bundleDigest')) return false
  if (isContentColumn) {
    if (!value.trim()) return false
    if (isToolRow && value.includes('data:image/')) return false
  }
  return Buffer.byteLength(value, 'utf8') >= TEXT_CAS_MIN_BYTES
}

function serializeWithFlag(value: unknown, canonical: boolean): string {
  return canonical ? serializeJson(value as JsonValue) : JSON.stringify(value)
}

function matchJsonSerializer(raw: string, parsed: unknown): { ok: true; canonical: boolean } | { ok: false } {
  if (JSON.stringify(parsed) === raw) return { ok: true, canonical: false }
  try {
    if (serializeJson(parsed as JsonValue) === raw) return { ok: true, canonical: true }
  } catch {
    return { ok: false }
  }
  return { ok: false }
}

function decodeStoredTextBlob(
  expectedDigest: string,
  encoding: number,
  rawByteLength: number,
  bytes: unknown,
): string {
  if (!Buffer.isBuffer(bytes) || !Number.isSafeInteger(rawByteLength) || rawByteLength < 0) {
    throw new TypeError('session_text_blob_invalid')
  }
  let raw: Buffer
  if (encoding === TEXT_BLOB_ENCODING_RAW) {
    raw = bytes
  } else if (encoding === TEXT_BLOB_ENCODING_ZSTD) {
    try {
      raw = zstdDecompressSync(bytes)
    } catch {
      throw new TypeError('session_text_blob_invalid')
    }
  } else {
    throw new TypeError('session_text_blob_invalid')
  }
  if (raw.length !== rawByteLength || !isUtf8(raw) || sha256Hex(raw) !== expectedDigest) {
    throw new TypeError('session_text_blob_invalid')
  }
  return raw.toString('utf8')
}

export function compressTextBlobZstd(rawUtf8Bytes: Buffer): Buffer {
  return zstdCompressSync(rawUtf8Bytes)
}

export function ensureSessionTextSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${SESSION_TEXT_BLOBS_TABLE} (
      digest TEXT PRIMARY KEY NOT NULL,
      encoding INTEGER NOT NULL DEFAULT 0 CHECK (encoding IN (0, 1)),
      raw_byte_length INTEGER NOT NULL CHECK (raw_byte_length >= 0),
      bytes BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_text_blobs_raw_large
      ON ${SESSION_TEXT_BLOBS_TABLE}(raw_byte_length)
      WHERE encoding = 0 AND raw_byte_length >= ${COLD_TEXT_ZSTD_MIN_BYTES};
    CREATE TABLE IF NOT EXISTS ${SESSION_TEXT_COMPRESSION_SKIP_TABLE} (
      digest TEXT PRIMARY KEY NOT NULL REFERENCES ${SESSION_TEXT_BLOBS_TABLE}(digest) ON DELETE CASCADE
    ) WITHOUT ROWID;
  `)
  ensureVerifiedTextCache(db)
  for (const [table, parent, keyType] of [
    [MESSAGE_TEXT_REFS_TABLE, 'messages(session_id,id)', 'TEXT'],
    [HISTORY_TEXT_REFS_TABLE, 'session_history_entries(rollout_id,entry_ordinal)', 'INTEGER'],
  ] as const) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        owner TEXT NOT NULL,
        slot_key ${keyType} NOT NULL,
        digest TEXT NOT NULL REFERENCES ${SESSION_TEXT_BLOBS_TABLE}(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES ${parent} ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_${table}_digest ON ${table}(digest);
    `)
  }
  for (const table of [MESSAGE_TEXT_REFS_TABLE, HISTORY_TEXT_REFS_TABLE] as const) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS gc_${table} AFTER DELETE ON ${table} BEGIN
        DELETE FROM ${SESSION_TEXT_BLOBS_TABLE} WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM ${MESSAGE_TEXT_REFS_TABLE} WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM ${HISTORY_TEXT_REFS_TABLE} WHERE digest = OLD.digest);
      END;
    `)
  }
}

const textGuardSchema = new WeakMap<Database.Database, string>()
function textSchemaCookie(db: Database.Database): string {
  return `${db.pragma('main.schema_version', { simple: true })}/${db.pragma('temp.schema_version', { simple: true })}`
}

export function ensureVerifiedTextCache(db: Database.Database): void {
  if (db.readonly) return
  if (textGuardSchema.get(db) === textSchemaCookie(db)) return
  if (!db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?`).get(SESSION_TEXT_BLOBS_TABLE)) return
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS hbs_verified_texts(digest TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
    DELETE FROM temp.hbs_verified_texts;`)
  for (const [event, filter] of [
    ['INSERT', 'digest=NEW.digest'],
    ['UPDATE', 'digest IN (OLD.digest, NEW.digest)'],
    ['DELETE', 'digest=OLD.digest'],
  ] as const) {
    const name = `hbs_verified_text_${event.toLowerCase()}`
    const sql = `CREATE TRIGGER ${name} BEFORE ${event} ON main.${SESSION_TEXT_BLOBS_TABLE}
      BEGIN DELETE FROM hbs_verified_texts WHERE ${filter}; END`
    if (db.prepare("SELECT sql FROM temp.sqlite_schema WHERE name=? AND type='trigger'").pluck().get(name) !== sql) {
      db.exec(`DROP TRIGGER IF EXISTS temp.${name}`)
      db.exec(sql.replace('CREATE TRIGGER', 'CREATE TEMP TRIGGER'))
    }
  }
  textGuardSchema.set(db, textSchemaCookie(db))
}

function projectionMayContainPackableTexts(row: TextFields): boolean {
  if (typeof row.metadata !== 'string' || !row.metadata.includes('"harnessCoreMessageV1":')) return false
  if (row.metadata.includes(MANIFEST_MARKER)) return false
  return row.content.length >= MIN_PACKABLE_UTF16_CHARS
    || (typeof row.thinking === 'string' && row.thinking.length >= MIN_PACKABLE_UTF16_CHARS)
    || (typeof row.segments === 'string' && row.segments.length >= MIN_PACKABLE_UTF16_CHARS + 32)
    || (typeof row.toolCalls === 'string' && row.toolCalls.length >= MIN_PACKABLE_UTF16_CHARS + 32)
    || row.metadata.length >= MIN_PACKABLE_UTF16_CHARS + 64
}

/**
 * Losslessly packs eligible immutable text slots (>= TEXT_CAS_MIN_BYTES) into
 * SHA-256 content-addressed UTF-8 buffers. Any row whose JSON representation
 * would not round-trip byte-for-byte identically stays untouched inline.
 */
export function packSessionTexts<T extends TextFields>(row: T): PackedSessionTexts<T> {
  const emptyBlobs = new Map<string, Buffer>()
  if (!projectionMayContainPackableTexts(row)) return { row, blobs: emptyBlobs }
  const metadata = parseJson(row.metadata)
  if (!record(metadata) || Object.hasOwn(metadata, STORED_TEXT_SLOTS_MANIFEST_KEY)) {
    return { row, blobs: emptyBlobs }
  }
  const envelope = metadata.harnessCoreMessageV1
  if (!record(envelope) || envelope.schemaVersion !== 1 || !Array.isArray(envelope.content)) {
    return { row, blobs: emptyBlobs }
  }
  const metadataMode = matchJsonSerializer(row.metadata!, metadata)
  if (!metadataMode.ok) return { row, blobs: emptyBlobs }

  const isToolRow = row.role === 'tool'
  const blobs = new Map<string, Buffer>()
  const known = new Map<string, string>()
  const intern = (text: string): string => {
    const existing = known.get(text)
    if (existing !== undefined) return existing
    const rawBytes = Buffer.from(text, 'utf8')
    const hash = sha256Hex(rawBytes)
    known.set(text, hash)
    blobs.set(hash, rawBytes)
    return hash
  }

  // Capture full joined tool text before clearing envelope.content text parts so
  // deferrable tool rows can record a precomputed preview for O(1) history paging.
  let toolJoinedText: string | undefined
  let toolNameForPreview: string | undefined
  const toolResult = record(envelope.toolResult) ? envelope.toolResult : undefined
  const coreMetadata = record(envelope.metadata) ? envelope.metadata : undefined
  if (
    isToolRow
    && toolResult?.status === 'completed'
    && typeof toolResult.toolName === 'string'
    && toolResult.toolName.length > 0
    && coreMetadata?.harnessNestedToolV1 === undefined
  ) {
    toolNameForPreview = toolResult.toolName
    toolJoinedText = (envelope.content as unknown[])
      .filter((part): part is Record<string, unknown> & { text: string } => (
        record(part) && part.type === 'text' && typeof part.text === 'string'
      ))
      .map((part) => part.text)
      .join('')
  }

  const manifest: StoredTextManifestV1 = {}
  let serializationMask = metadataMode.canonical ? 1 : 0
  let packedAny = false

  // 1. row.content
  let nextContent = row.content
  if (isPackableText(row.content, true, isToolRow)) {
    manifest.c = intern(row.content)
    nextContent = ''
    packedAny = true
  }

  // 2. row.thinking
  let nextThinking = row.thinking
  if (isPackableText(row.thinking, false, isToolRow)) {
    manifest.t = intern(row.thinking)
    nextThinking = ''
    packedAny = true
  }

  // 3. row.segments
  let nextSegments = row.segments
  if (typeof row.segments === 'string' && row.segments.length >= MIN_PACKABLE_UTF16_CHARS + 32) {
    const parsedSegments = parseJson(row.segments)
    if (Array.isArray(parsedSegments) && JSON.stringify(parsedSegments) === row.segments) {
      const segmentSlots: [number, string][] = []
      for (let index = 0; index < parsedSegments.length; index += 1) {
        const segment = parsedSegments[index]
        if (!record(segment)) continue
        if ((segment.type === 'text' || segment.type === 'thinking') && isPackableText(segment.content, false, isToolRow)) {
          segmentSlots.push([index, intern(segment.content)])
          segment.content = ''
        }
      }
      if (segmentSlots.length > 0) {
        manifest.s = segmentSlots
        nextSegments = JSON.stringify(parsedSegments)
        packedAny = true
      }
    }
  }

  // 4. row.toolCalls
  let nextToolCalls = row.toolCalls
  if (typeof row.toolCalls === 'string' && row.toolCalls.length >= MIN_PACKABLE_UTF16_CHARS + 32) {
    const parsedCalls = parseJson(row.toolCalls)
    if (Array.isArray(parsedCalls)) {
      const toolCallsMode = matchJsonSerializer(row.toolCalls, parsedCalls)
      if (toolCallsMode.ok) {
        const callSlots: [number, string][] = []
        for (let index = 0; index < parsedCalls.length; index += 1) {
          const call = parsedCalls[index]
          if (!record(call)) continue
          if (isPackableText(call.result, false, false)) {
            callSlots.push([index, intern(call.result)])
            call.result = ''
          }
        }
        if (callSlots.length > 0) {
          manifest.tc = callSlots
          if (toolCallsMode.canonical) serializationMask |= 2
          nextToolCalls = serializeWithFlag(parsedCalls, toolCallsMode.canonical)
          packedAny = true
        }
      }
    }
  }

  // 5. metadata.harnessCoreMessageV1.content[].text
  const mcSlots: [number, string][] = []
  for (let index = 0; index < envelope.content.length; index += 1) {
    const part = envelope.content[index]
    if (record(part) && part.type === 'text' && isPackableText(part.text, false, isToolRow)) {
      mcSlots.push([index, intern(part.text)])
      part.text = ''
    }
  }
  if (mcSlots.length > 0) {
    manifest.mc = mcSlots
    packedAny = true
  }

  // 6. metadata.harnessCoreMessageV1.reasoning
  if (isPackableText(envelope.reasoning, false, isToolRow)) {
    manifest.mr = intern(envelope.reasoning)
    envelope.reasoning = ''
    packedAny = true
  }

  // 7. metadata.harnessCoreMessageV1.assistantParts[].text
  if (Array.isArray(envelope.assistantParts)) {
    const maSlots: [number, string][] = []
    for (let index = 0; index < envelope.assistantParts.length; index += 1) {
      const part = envelope.assistantParts[index]
      if (
        record(part)
        && (part.type === 'text' || part.type === 'reasoning')
        && isPackableText(part.text, false, isToolRow)
      ) {
        maSlots.push([index, intern(part.text)])
        part.text = ''
      }
    }
    if (maSlots.length > 0) {
      manifest.ma = maSlots
      packedAny = true
    }
  }

  if (!packedAny || blobs.size === 0) return { row, blobs: emptyBlobs }

  if (serializationMask !== 0) manifest.k = serializationMask

  // Attach precomputed deferred preview when this tool result is deferrable and packed.
  if (toolNameForPreview && toolJoinedText && mcSlots.length > 0) {
    const split = splitRendererToolResult(toolNameForPreview, toolJoinedText)
    const preview = split?.preview()
    if (preview && preservesRendererToolResultShape(preview)) {
      manifest.dp = [
        toolNameForPreview,
        hashRendererToolResult(toolNameForPreview, toolJoinedText),
        preview,
      ]
    }
  }

  metadata[STORED_TEXT_SLOTS_MANIFEST_KEY] = manifest
  const packed: T = {
    ...row,
    content: nextContent,
    ...(row.thinking !== undefined ? { thinking: nextThinking } : {}),
    ...(row.segments !== undefined ? { segments: nextSegments } : {}),
    ...(row.toolCalls !== undefined ? { toolCalls: nextToolCalls } : {}),
    metadata: JSON.stringify(metadata),
  }

  // Verify exact lossless byte-for-byte round trip with the actual read codec.
  const restored = restoreTextFields(packed, (hash) => {
    const raw = blobs.get(hash)
    return raw ? raw.toString('utf8') : undefined
  })
  if (
    restored.content !== row.content
    || restored.thinking !== row.thinking
    || restored.segments !== row.segments
    || restored.toolCalls !== row.toolCalls
    || restored.metadata !== row.metadata
  ) {
    return { row, blobs: emptyBlobs }
  }
  if (!manifest.dp) return { row: packed, blobs }
  const [toolName, resultReadbackVersion, preview] = manifest.dp
  return { row: packed, blobs, deferred: { toolName, resultReadbackVersion, preview } }
}

interface TextWriteStatements {
  readonly cookie: string
  readonly selectExisting: Database.Statement<[string, string], { encoding: number; rawByteLength: number; verified: number } | undefined>
  readonly insertBlob: Database.Statement<[string, number, Buffer]>
  readonly compareRaw: Database.Statement<[Buffer, string], number | undefined>
  readonly selectCompressed: Database.Statement<[string], unknown>
  readonly markVerified: Database.Statement<[string]>
  readonly insertMessageRef: Database.Statement<[string, string | number, string]>
  readonly selectMessageRefs: Database.Statement<[string, string | number], string>
  readonly deleteMessageRef: Database.Statement<[string, string | number, string]>
  readonly insertHistoryRef: Database.Statement<[string, string | number, string]>
  readonly selectHistoryRefs: Database.Statement<[string, string | number], string>
  readonly deleteHistoryRef: Database.Statement<[string, string | number, string]>
}

const writeStatementsCache = new WeakMap<Database.Database, TextWriteStatements>()

function getTextWriteStatements(db: Database.Database): TextWriteStatements {
  const cookie = textSchemaCookie(db)
  const cached = writeStatementsCache.get(db)
  if (cached && cached.cookie === cookie) return cached
  const statements: TextWriteStatements = {
    cookie,
    selectExisting: db.prepare(`
      SELECT encoding, raw_byte_length AS rawByteLength, EXISTS(
        SELECT 1 FROM temp.hbs_verified_texts
        WHERE digest=? AND version=(SELECT data_version FROM pragma_data_version)
      ) AS verified
      FROM ${SESSION_TEXT_BLOBS_TABLE}
      WHERE digest=?
    `),
    insertBlob: db.prepare(`INSERT INTO ${SESSION_TEXT_BLOBS_TABLE}(digest,encoding,raw_byte_length,bytes) VALUES (?,0,?,?)`),
    compareRaw: db.prepare(`SELECT bytes = ? FROM ${SESSION_TEXT_BLOBS_TABLE} WHERE digest = ?`).pluck() as Database.Statement<[Buffer, string], number | undefined>,
    selectCompressed: db.prepare(`SELECT bytes FROM ${SESSION_TEXT_BLOBS_TABLE} WHERE digest = ?`).pluck() as Database.Statement<[string], unknown>,
    markVerified: db.prepare(`INSERT OR REPLACE INTO temp.hbs_verified_texts
      SELECT ?, data_version FROM pragma_data_version`),
    insertMessageRef: db.prepare(`INSERT INTO ${MESSAGE_TEXT_REFS_TABLE}(owner,slot_key,digest) VALUES (?,?,?) ON CONFLICT DO NOTHING`),
    selectMessageRefs: db.prepare(`SELECT digest FROM ${MESSAGE_TEXT_REFS_TABLE} WHERE owner=? AND slot_key=?`).pluck() as Database.Statement<[string, string | number], string>,
    deleteMessageRef: db.prepare(`DELETE FROM ${MESSAGE_TEXT_REFS_TABLE} WHERE owner=? AND slot_key=? AND digest=?`),
    insertHistoryRef: db.prepare(`INSERT INTO ${HISTORY_TEXT_REFS_TABLE}(owner,slot_key,digest) VALUES (?,?,?) ON CONFLICT DO NOTHING`),
    selectHistoryRefs: db.prepare(`SELECT digest FROM ${HISTORY_TEXT_REFS_TABLE} WHERE owner=? AND slot_key=?`).pluck() as Database.Statement<[string, string | number], string>,
    deleteHistoryRef: db.prepare(`DELETE FROM ${HISTORY_TEXT_REFS_TABLE} WHERE owner=? AND slot_key=? AND digest=?`),
  }
  writeStatementsCache.set(db, statements)
  return statements
}

/** Called in the parent row's transaction after insertion and before releasing old refs. */
export function retainSessionTexts(
  db: Database.Database,
  owner: TextOwner,
  blobs: ReadonlyMap<string, Buffer>,
  replace = false,
): void {
  if (!blobs.size && !replace) return
  if (!db.inTransaction) throw new Error('session_text_transaction_required')
  if (blobs.size) ensureVerifiedTextCache(db)
  const stmts = getTextWriteStatements(db)
  for (const [hash, rawBytes] of blobs) {
    if (sha256Hex(rawBytes) !== hash) throw new Error('session_text_digest_mismatch')
    const existing = stmts.selectExisting.get(hash, hash)
    if (!existing) {
      stmts.insertBlob.run(hash, rawBytes.length, rawBytes)
    } else if (existing.rawByteLength !== rawBytes.length) {
      throw new Error('session_text_digest_mismatch')
    } else if (!existing.verified) {
      if (existing.encoding === TEXT_BLOB_ENCODING_RAW) {
        if (stmts.compareRaw.get(rawBytes, hash) !== 1) {
          throw new Error('session_text_digest_mismatch')
        }
      } else if (existing.encoding === TEXT_BLOB_ENCODING_ZSTD) {
        const compressed = stmts.selectCompressed.get(hash)
        let decompressed: Buffer
        try {
          if (!Buffer.isBuffer(compressed)) throw new Error('invalid')
          decompressed = zstdDecompressSync(compressed)
        } catch {
          throw new Error('session_text_digest_mismatch')
        }
        if (!decompressed.equals(rawBytes)) throw new Error('session_text_digest_mismatch')
      } else {
        throw new Error('session_text_digest_mismatch')
      }
    }
    if (!existing?.verified) {
      stmts.markVerified.run(hash)
    }
  }
  linkStoredSessionTexts(db, owner, blobs, replace)
}

/** Attach an additional owner to text bytes already verified and retained in this transaction. */
export function linkStoredSessionTexts(
  db: Database.Database,
  owner: TextOwner,
  blobs: ReadonlyMap<string, Buffer>,
  replace = false,
): void {
  if (!blobs.size && !replace) return
  if (!db.inTransaction) throw new Error('session_text_transaction_required')
  const stmts = getTextWriteStatements(db)
  const isHistory = typeof owner[1] === 'number'
  const insertRef = isHistory ? stmts.insertHistoryRef : stmts.insertMessageRef
  for (const hash of blobs.keys()) {
    insertRef.run(owner[0], owner[1], hash)
  }
  if (replace) {
    const selectRefs = isHistory ? stmts.selectHistoryRefs : stmts.selectMessageRefs
    const deleteRef = isHistory ? stmts.deleteHistoryRef : stmts.deleteMessageRef
    const old = selectRefs.all(owner[0], owner[1])
    for (const hash of old) {
      if (!blobs.has(hash)) {
        deleteRef.run(owner[0], owner[1], hash)
      }
    }
  }
}

export function releaseDeletedSessionTextRefs(
  db: Database.Database,
  deletedSessionIds: readonly string[],
): void {
  const hasTable = (name: string) => Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name),
  )
  if (deletedSessionIds.length > 0 && hasTable(MESSAGE_TEXT_REFS_TABLE)) {
    const deleteMessageRefs = db.prepare(`DELETE FROM ${MESSAGE_TEXT_REFS_TABLE} WHERE owner = ?`)
    for (const sessionId of deletedSessionIds) {
      if (sessionId) deleteMessageRefs.run(sessionId)
    }
  }
  if (hasTable(HISTORY_TEXT_REFS_TABLE) && hasTable('session_history_rollouts')) {
    db.prepare(`
      DELETE FROM ${HISTORY_TEXT_REFS_TABLE}
      WHERE NOT EXISTS (
        SELECT 1 FROM session_history_rollouts r WHERE r.rollout_id = ${HISTORY_TEXT_REFS_TABLE}.owner
      )
    `).run()
  }
}

function parseManifest(raw: unknown): StoredTextManifestV1 | null {
  if (!record(raw)) return null
  const keys = Object.keys(raw)
  if (keys.length === 0) return null
  const allowed = new Set(['c', 't', 's', 'tc', 'mc', 'mr', 'ma', 'k', 'dp'])
  if (keys.some((key) => !allowed.has(key))) return null
  if (raw.c !== undefined && !isDigest(raw.c)) return null
  if (raw.t !== undefined && !isDigest(raw.t)) return null
  if (raw.mr !== undefined && !isDigest(raw.mr)) return null
  if (raw.s !== undefined && !isIndexDigestPairs(raw.s)) return null
  if (raw.tc !== undefined && !isIndexDigestPairs(raw.tc)) return null
  if (raw.mc !== undefined && !isIndexDigestPairs(raw.mc)) return null
  if (raw.ma !== undefined && !isIndexDigestPairs(raw.ma)) return null
  if (raw.k !== undefined && (typeof raw.k !== 'number' || !Number.isSafeInteger(raw.k) || raw.k < 0 || raw.k > 3)) return null
  if (raw.dp !== undefined && !isDeferredPreviewTuple(raw.dp)) return null
  if (
    raw.c === undefined && raw.t === undefined && raw.s === undefined && raw.tc === undefined
    && raw.mc === undefined && raw.mr === undefined && raw.ma === undefined
  ) return null
  return raw as StoredTextManifestV1
}

function canProjectDeferredToolPreview(
  row: TextFields,
  envelope: Record<string, unknown>,
  manifest: StoredTextManifestV1,
  options?: UnpackSessionTextsOptions,
): manifest is StoredTextManifestV1 & { dp: readonly [string, string, string] } {
  if (options?.textRead !== 'defer_tool_results') return false
  if (row.role !== 'tool') return false
  if (!manifest.dp || !manifest.mc?.length) return false
  const [toolName, , preview] = manifest.dp
  if (!preservesRendererToolResultShape(preview)) return false
  const toolResult = record(envelope.toolResult) ? envelope.toolResult : undefined
  const coreMetadata = record(envelope.metadata) ? envelope.metadata : undefined
  return toolResult?.status === 'completed'
    && toolResult.toolName === toolName
    && coreMetadata?.harnessNestedToolV1 === undefined
}

function collectManifestDigests(
  row: TextFields,
  metadata: Record<string, unknown>,
  manifest: StoredTextManifestV1,
  options?: UnpackSessionTextsOptions,
): { deferred: boolean; digests: Set<string> } {
  const digests = new Set<string>()
  const envelope = record(metadata.harnessCoreMessageV1) ? metadata.harnessCoreMessageV1 : undefined
  if (envelope && canProjectDeferredToolPreview(row, envelope, manifest, options)) {
    return { deferred: true, digests }
  }
  const skipToolCalls = options?.textRead === 'skip_tool_calls' || options?.textRead === 'defer_tool_results'
  if (manifest.c) digests.add(manifest.c)
  if (manifest.t) digests.add(manifest.t)
  if (manifest.mr) digests.add(manifest.mr)
  if (manifest.s) for (const [, hash] of manifest.s) digests.add(hash)
  if (manifest.tc && !skipToolCalls) for (const [, hash] of manifest.tc) digests.add(hash)
  if (manifest.mc) for (const [, hash] of manifest.mc) digests.add(hash)
  if (manifest.ma) for (const [, hash] of manifest.ma) digests.add(hash)
  return { deferred: false, digests }
}

function restoreTextFields<T extends TextFields>(
  row: T,
  lookup: (hash: string) => string | undefined,
  options?: UnpackSessionTextsOptions,
): T {
  if (!hasStoredTextSlots(row.metadata)) return row
  const metadata = parseJson(row.metadata)
  if (!record(metadata) || !Object.hasOwn(metadata, STORED_TEXT_SLOTS_MANIFEST_KEY)) return row
  const degradeCorrupted = options?.degradeCorrupted === true
  const envelope = metadata.harnessCoreMessageV1
  const manifest = parseManifest(metadata[STORED_TEXT_SLOTS_MANIFEST_KEY])
  if (!manifest || !record(envelope) || envelope.schemaVersion !== 1 || !Array.isArray(envelope.content)) {
    if (!degradeCorrupted) throw new TypeError('session_text_manifest_invalid')
    delete metadata[STORED_TEXT_SLOTS_MANIFEST_KEY]
    return {
      ...row,
      content: row.content || CORRUPTED_SESSION_TEXT_PLACEHOLDER,
      metadata: JSON.stringify(metadata),
    }
  }

  // Hot-path deferred tool result: project the precomputed preview without reading BLOBs.
  if (canProjectDeferredToolPreview(row, envelope, manifest, options)) {
    const [toolName, resultReadbackVersion, preview] = manifest.dp
    const firstMcIndex = manifest.mc![0]![0]
    let valid = true
    for (const [index] of manifest.mc!) {
      const part = envelope.content[index]
      if (!record(part) || part.type !== 'text' || part.text !== '') {
        valid = false
        break
      }
      part.text = index === firstMcIndex ? preview : ''
    }
    if (valid) {
      const serializationMask = manifest.k ?? 0
      delete metadata[STORED_TEXT_SLOTS_MANIFEST_KEY]
      const projected: T = {
        ...row,
        content: manifest.c ? preview : row.content,
        metadata: serializeWithFlag(metadata, Boolean(serializationMask & 1)),
      }
      projectedDeferredToolRows.set(projected, { toolName, preview, resultReadbackVersion })
      return projected
    }
    if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
  }

  const skipToolCalls = options?.textRead === 'skip_tool_calls' || options?.textRead === 'defer_tool_results'
  const serializationMask = manifest.k ?? 0
  const resolveSlot = (hash: string): string => {
    const value = lookup(hash)
    if (value !== undefined) return value
    if (!degradeCorrupted) throw new TypeError('session_text_blob_invalid')
    return CORRUPTED_SESSION_TEXT_PLACEHOLDER
  }

  let nextContent = row.content
  if (manifest.c !== undefined) {
    if (row.content !== '') {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      nextContent = resolveSlot(manifest.c)
    }
  }

  let nextThinking = row.thinking
  if (manifest.t !== undefined) {
    if (row.thinking !== '') {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      nextThinking = resolveSlot(manifest.t)
    }
  }

  let nextSegments = row.segments
  if (manifest.s !== undefined) {
    const parsedSegments = parseJson(row.segments)
    if (!Array.isArray(parsedSegments)) {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      for (const [index, hash] of manifest.s) {
        const segment = parsedSegments[index]
        if (!record(segment) || (segment.type !== 'text' && segment.type !== 'thinking') || segment.content !== '') {
          if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
          continue
        }
        segment.content = resolveSlot(hash)
      }
      nextSegments = JSON.stringify(parsedSegments)
    }
  }

  let nextToolCalls = row.toolCalls
  if (manifest.tc !== undefined && !skipToolCalls) {
    const parsedCalls = parseJson(row.toolCalls)
    if (!Array.isArray(parsedCalls)) {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      for (const [index, hash] of manifest.tc) {
        const call = parsedCalls[index]
        if (!record(call) || call.result !== '') {
          if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
          continue
        }
        call.result = resolveSlot(hash)
      }
      nextToolCalls = serializeWithFlag(parsedCalls, Boolean(serializationMask & 2))
    }
  }

  if (manifest.mc !== undefined) {
    for (const [index, hash] of manifest.mc) {
      const part = envelope.content[index]
      if (!record(part) || part.type !== 'text' || part.text !== '') {
        if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
        continue
      }
      part.text = resolveSlot(hash)
    }
  }

  if (manifest.mr !== undefined) {
    if (envelope.reasoning !== '') {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      envelope.reasoning = resolveSlot(manifest.mr)
    }
  }

  if (manifest.ma !== undefined) {
    if (!Array.isArray(envelope.assistantParts)) {
      if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
    } else {
      for (const [index, hash] of manifest.ma) {
        const part = envelope.assistantParts[index]
        if (!record(part) || (part.type !== 'text' && part.type !== 'reasoning') || part.text !== '') {
          if (!degradeCorrupted) throw new TypeError('session_text_slot_invalid')
          continue
        }
        part.text = resolveSlot(hash)
      }
    }
  }

  delete metadata[STORED_TEXT_SLOTS_MANIFEST_KEY]
  return {
    ...row,
    content: nextContent,
    ...(row.thinking !== undefined ? { thinking: nextThinking } : {}),
    ...(row.segments !== undefined ? { segments: nextSegments } : {}),
    ...(row.toolCalls !== undefined ? { toolCalls: nextToolCalls } : {}),
    metadata: serializeWithFlag(metadata, Boolean(serializationMask & 1)),
  }
}

interface StoredTextBlobRow {
  readonly digest: string
  readonly encoding: number
  readonly rawByteLength: number
  readonly bytes: Buffer
}

function readOwnedTextBlobs(
  db: Database.Database,
  owner: TextOwner,
  digests: readonly string[],
  decodedCache: Map<string, string>,
  degradeCorrupted: boolean,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  if (digests.length === 0) return result
  const table = ownerTable(owner)
  for (let offset = 0; offset < digests.length; offset += SQLITE_DIGEST_CHUNK_SIZE) {
    const chunk = digests.slice(offset, offset + SQLITE_DIGEST_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(',')
    // Verify exact owner link even when the text value is already decoded in this batch.
    const linked = db.prepare(`
      SELECT r.digest, b.encoding, b.raw_byte_length AS rawByteLength, b.bytes
      FROM ${table} r
      JOIN ${SESSION_TEXT_BLOBS_TABLE} b USING(digest)
      WHERE r.owner = ? AND r.slot_key = ? AND r.digest IN (${placeholders})
    `).all(...owner, ...chunk) as StoredTextBlobRow[]
    for (const blob of linked) {
      const cached = decodedCache.get(blob.digest)
      if (cached !== undefined) {
        result.set(blob.digest, cached)
        continue
      }
      try {
        const text = decodeStoredTextBlob(blob.digest, blob.encoding, blob.rawByteLength, blob.bytes)
        decodedCache.set(blob.digest, text)
        result.set(blob.digest, text)
      } catch (error) {
        if (!degradeCorrupted) throw error
      }
    }
  }
  return result
}

export function unpackSessionTexts<T extends TextFields>(
  db: Database.Database,
  owner: TextOwner,
  row: T,
  options?: UnpackSessionTextsOptions,
): T {
  if (!hasStoredTextSlots(row.metadata)) return row
  const metadata = parseJson(row.metadata)
  if (!record(metadata) || !Object.hasOwn(metadata, STORED_TEXT_SLOTS_MANIFEST_KEY)) return row
  const manifest = parseManifest(metadata[STORED_TEXT_SLOTS_MANIFEST_KEY])
  if (!manifest) return restoreTextFields(row, () => undefined, options)
  const { deferred, digests } = collectManifestDigests(row, metadata, manifest, options)
  if (deferred || digests.size === 0) return restoreTextFields(row, () => undefined, options)
  const decodedCache = new Map<string, string>()
  const values = readOwnedTextBlobs(db, owner, [...digests], decodedCache, options?.degradeCorrupted === true)
  return restoreTextFields(row, (hash) => values.get(hash), options)
}

/**
 * Batch-unpacks text slots across multiple rows while verifying each owner's
 * ref links and decompressing/hashing each unique digest at most once.
 */
export function unpackSessionTextRows<T extends TextFields>(
  db: Database.Database,
  rows: readonly T[],
  ownerForRow: (row: T, index: number) => TextOwner,
  options?: UnpackSessionTextsOptions,
  sharedDecodedCache?: Map<string, string>,
): T[] {
  if (rows.length === 0) return []
  let anyPacked = false
  for (const row of rows) {
    if (hasStoredTextSlots(row.metadata)) { anyPacked = true; break }
  }
  if (!anyPacked) return [...rows]

  const degradeCorrupted = options?.degradeCorrupted === true
  const decodedCache = sharedDecodedCache ?? new Map<string, string>()
  const result = new Array<T>(rows.length)

  // Group requests by ref table + owner to minimize SQLite round-trips while keeping exact owner verification.
  type PendingRow = {
    readonly index: number
    readonly row: T
    readonly owner: TextOwner
    readonly digests: readonly string[]
  }
  const messageOwnerGroups = new Map<string, PendingRow[]>()
  const historyOwnerGroups = new Map<string, PendingRow[]>()

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!
    if (!hasStoredTextSlots(row.metadata)) {
      result[index] = row
      continue
    }
    const metadata = parseJson(row.metadata)
    if (!record(metadata) || !Object.hasOwn(metadata, STORED_TEXT_SLOTS_MANIFEST_KEY)) {
      result[index] = row
      continue
    }
    const manifest = parseManifest(metadata[STORED_TEXT_SLOTS_MANIFEST_KEY])
    if (!manifest) {
      result[index] = restoreTextFields(row, () => undefined, options)
      continue
    }
    const { deferred, digests } = collectManifestDigests(row, metadata, manifest, options)
    if (deferred || digests.size === 0) {
      result[index] = restoreTextFields(row, () => undefined, options)
      continue
    }
    const owner = ownerForRow(row, index)
    const entry: PendingRow = { index, row, owner, digests: [...digests] }
    const groups = typeof owner[1] === 'number' ? historyOwnerGroups : messageOwnerGroups
    const bucket = groups.get(owner[0])
    if (bucket) bucket.push(entry)
    else groups.set(owner[0], [entry])
  }

  const processGroups = (
    table: typeof MESSAGE_TEXT_REFS_TABLE | typeof HISTORY_TEXT_REFS_TABLE,
    groups: Map<string, PendingRow[]>,
  ) => {
    for (const [ownerId, pending] of groups) {
      // Collect verified links for this owner (one session or rollout) in a single chunked query.
      const neededBySlot = new Map<string, Set<string>>()
      const slotKeys: (string | number)[] = []
      const seenSlots = new Set<string>()
      for (const item of pending) {
        const slotKeyStr = String(item.owner[1])
        if (!seenSlots.has(slotKeyStr)) {
          seenSlots.add(slotKeyStr)
          slotKeys.push(item.owner[1])
        }
      }
      for (let offset = 0; offset < slotKeys.length; offset += SQLITE_DIGEST_CHUNK_SIZE) {
        const chunk = slotKeys.slice(offset, offset + SQLITE_DIGEST_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(',')
        const linked = db.prepare(`
          SELECT slot_key AS slotKey, digest
          FROM ${table}
          WHERE owner = ? AND slot_key IN (${placeholders})
        `).all(ownerId, ...chunk) as { slotKey: string | number; digest: string }[]
        for (const link of linked) {
          const key = String(link.slotKey)
          let set = neededBySlot.get(key)
          if (!set) { set = new Set(); neededBySlot.set(key, set) }
          set.add(link.digest)
        }
      }
      // Fetch only uncached digests referenced by at least one pending row with a verified owner link.
      const uncachedDigests = new Set<string>()
      for (const item of pending) {
        const allowed = neededBySlot.get(String(item.owner[1]))
        if (!allowed) continue
        for (const hash of item.digests) {
          if (allowed.has(hash) && !decodedCache.has(hash)) uncachedDigests.add(hash)
        }
      }
      if (uncachedDigests.size > 0) {
        const list = [...uncachedDigests]
        for (let offset = 0; offset < list.length; offset += SQLITE_DIGEST_CHUNK_SIZE) {
          const chunk = list.slice(offset, offset + SQLITE_DIGEST_CHUNK_SIZE)
          const placeholders = chunk.map(() => '?').join(',')
          const blobs = db.prepare(`
            SELECT digest, encoding, raw_byte_length AS rawByteLength, bytes
            FROM ${SESSION_TEXT_BLOBS_TABLE}
            WHERE digest IN (${placeholders})
          `).all(...chunk) as StoredTextBlobRow[]
          for (const blob of blobs) {
            try {
              const text = decodeStoredTextBlob(blob.digest, blob.encoding, blob.rawByteLength, blob.bytes)
              decodedCache.set(blob.digest, text)
            } catch (error) {
              if (!degradeCorrupted) throw error
            }
          }
        }
      }
      for (const item of pending) {
        const allowed = neededBySlot.get(String(item.owner[1]))
        result[item.index] = restoreTextFields(
          item.row,
          (hash) => (allowed?.has(hash) ? decodedCache.get(hash) : undefined),
          options,
        )
      }
    }
  }

  processGroups(MESSAGE_TEXT_REFS_TABLE, messageOwnerGroups)
  processGroups(HISTORY_TEXT_REFS_TABLE, historyOwnerGroups)
  return result
}

/**
 * Reads and verifies one packed tool call result (`tc` slot) for on-demand
 * readback without hydrating sibling tool results or message text slots.
 */
export function readSinglePackedToolCallResult(
  db: Database.Database,
  owner: TextOwner,
  metadataJson: string | null | undefined,
  toolCallIndex: number,
): string | undefined {
  if (!hasStoredTextSlots(metadataJson)) return undefined
  const metadata = parseJson(metadataJson)
  if (!record(metadata)) return undefined
  const manifest = parseManifest(metadata[STORED_TEXT_SLOTS_MANIFEST_KEY])
  const slot = manifest?.tc?.find(([index]) => index === toolCallIndex)
  if (!slot) return undefined
  const digest = slot[1]
  const table = ownerTable(owner)
  const row = db.prepare(`
    SELECT b.encoding, b.raw_byte_length AS rawByteLength, b.bytes
    FROM ${table} r
    JOIN ${SESSION_TEXT_BLOBS_TABLE} b USING(digest)
    WHERE r.owner = ? AND r.slot_key = ? AND r.digest = ?
  `).get(...owner, digest) as { encoding: number; rawByteLength: number; bytes: Buffer } | undefined
  if (!row) return undefined
  return decodeStoredTextBlob(digest, row.encoding, row.rawByteLength, row.bytes)
}

/**
 * Resolves only `row.content` (`c` slot) for lightweight direct SQL consumers
 * such as outline previews, secretary previews, and live-voice search.
 */
export function resolveStoredMessageContent(
  db: Database.Database,
  owner: TextOwner,
  content: string,
  metadataJson: string | null | undefined,
): string {
  if (content !== '' || !hasStoredTextSlots(metadataJson)) return content
  const metadata = parseJson(metadataJson)
  if (!record(metadata)) return content
  const manifest = parseManifest(metadata[STORED_TEXT_SLOTS_MANIFEST_KEY])
  if (!manifest?.c) return content
  const table = ownerTable(owner)
  const row = db.prepare(`
    SELECT b.encoding, b.raw_byte_length AS rawByteLength, b.bytes
    FROM ${table} r
    JOIN ${SESSION_TEXT_BLOBS_TABLE} b USING(digest)
    WHERE r.owner = ? AND r.slot_key = ? AND r.digest = ?
  `).get(...owner, manifest.c) as { encoding: number; rawByteLength: number; bytes: Buffer } | undefined
  if (!row) return content
  try {
    return decodeStoredTextBlob(manifest.c, row.encoding, row.rawByteLength, row.bytes)
  } catch {
    return content
  }
}

/** Extracts the packed `c` (content) digest from metadata if present. */
/**
 * Batch-resolves content excerpts (up to maxChars) from `session_text_blobs`
 * for navigation outlines without decoding non-content text slots.
 */
export function readStoredContentExcerptsByDigest(
  db: Database.Database,
  digests: readonly string[],
  maxChars: number,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  const unique = [...new Set(digests.filter(isDigest))]
  if (unique.length === 0) return result
  for (let offset = 0; offset < unique.length; offset += SQLITE_DIGEST_CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + SQLITE_DIGEST_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(',')
    const rows = db.prepare(`
      SELECT digest, encoding, raw_byte_length AS rawByteLength, bytes
      FROM ${SESSION_TEXT_BLOBS_TABLE}
      WHERE digest IN (${placeholders})
    `).all(...chunk) as StoredTextBlobRow[]
    for (const row of rows) {
      try {
        const text = decodeStoredTextBlob(row.digest, row.encoding, row.rawByteLength, row.bytes)
        result.set(row.digest, text.length <= maxChars ? text : text.slice(0, maxChars))
      } catch {
        // Isolate a damaged blob without breaking the rest of the session outline.
      }
    }
  }
  return result
}
