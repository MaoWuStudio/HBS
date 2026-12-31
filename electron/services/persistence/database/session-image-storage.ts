// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { isCanonicalRuntimeImageBase64 as isCanonicalSessionImageBase64 } from '@shared/runtime/context/runtimePromptImage'
export { isCanonicalSessionImageBase64 }
import type { UnpackSessionTextsOptions } from './session-text-storage'
import {
  MANIFEST, coreContent, digest, imageSlot, ownerTable, parseJson, record,
  type ImageFields, type ImageSlot, type Owner,
} from './session-image-format'

export type PackedSessionImages = { row: ImageFields; blobs: ReadonlyMap<string, Buffer> }

const blobColumns = '(digest TEXT PRIMARY KEY NOT NULL, bytes BLOB NOT NULL)'
export function ensureSessionImageSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_image_blobs ${blobColumns};
    CREATE TABLE IF NOT EXISTS session_image_thumbnails (
      digest TEXT PRIMARY KEY NOT NULL REFERENCES session_image_blobs(digest) ON DELETE CASCADE,
      recipe TEXT NOT NULL, checksum TEXT NOT NULL, bytes BLOB NOT NULL
    ) WITHOUT ROWID;
  `)
  ensureVerifiedImageCache(db)
  for (const [table, parent, keyType] of [
    ['message_image_refs', 'messages(session_id,id)', 'TEXT'],
    ['history_image_refs', 'session_history_entries(rollout_id,entry_ordinal)', 'INTEGER'],
  ]) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        owner TEXT NOT NULL, slot_key ${keyType} NOT NULL,
        digest TEXT NOT NULL REFERENCES session_image_blobs(digest),
        PRIMARY KEY(owner,slot_key,digest),
        FOREIGN KEY(owner,slot_key) REFERENCES ${parent} ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_${table}_digest ON ${table}(digest);
    `)
  }
  for (const table of ['message_image_refs', 'history_image_refs']) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS gc_${table} AFTER DELETE ON ${table} BEGIN
        DELETE FROM session_image_blobs WHERE digest = OLD.digest
          AND NOT EXISTS (SELECT 1 FROM message_image_refs WHERE digest = OLD.digest)
          AND NOT EXISTS (SELECT 1 FROM history_image_refs WHERE digest = OLD.digest);
      END;
    `)
  }
}

/** Packs fields from the encoder before large base64 strings enter either JSON column. */
export class SessionImageWriteBatch {
  private readonly images = new Map<string, { hash: string; bytes: Buffer } | null>()

  private lookup(data: string) {
    const cached = this.images.get(data)
    if (cached !== undefined) return cached
    if (!data.length || data.length % 4 !== 0 || !isCanonicalSessionImageBase64(data)) return null
    const bytes = Buffer.from(data, 'base64')
    const image = bytes.length ? { hash: digest(bytes), bytes } : null
    this.images.set(data, image)
    return image
  }

  isCanonical(data: string): boolean {
    return Boolean(this.lookup(data))
  }

  packFields(
    envelope: { readonly content: readonly unknown[] },
    attachments: readonly unknown[],
  ) {
    const slots: ImageSlot[] = []
    const blobs = new Map<string, Buffer>()
    const pack = (items: readonly unknown[], kind: ImageSlot[0]) => items.map((item, index) => {
      const field = imageSlot(item, kind)
      if (!field || !record(item)) return item
      const data = field.object[field.key]
      if (typeof data !== 'string' || !data) return item
      const image = this.lookup(data)
      if (!image) return item
      slots.push([kind, index, image.hash])
      blobs.set(image.hash, image.bytes)
      return kind === 'content' ? { ...item, source: { ...field.object, data: '' } } : { ...item, content: '' }
    })
    const content = pack(envelope.content, 'content')
    const fields = pack(attachments, 'attachments')
    return {
      metadata: { harnessCoreMessageV1: { ...envelope, content }, ...(slots.length ? { [MANIFEST]: slots } : {}) },
      ...(fields.length ? { attachments: JSON.stringify(fields) } : {}),
      blobs,
    }
  }
}

export function projectionMayContainSessionImages(row: ImageFields): boolean {
  return typeof row.metadata === 'string'
    && (row.attachments == null || typeof row.attachments === 'string')
    && Boolean(row.attachments?.includes('"type":"image"') || row.metadata.includes('"type":"image"'))
}

/** Pack only the losslessly round-trippable Core representation. Unknown and legacy rows stay inline. */
export function packSessionImages<T extends ImageFields>(row: T) {
  const blobs = new Map<string, Buffer>()
  if (!projectionMayContainSessionImages(row)) return { row, blobs }
  const metadata = parseJson(row.metadata)
  const content = coreContent(metadata)
  if (!record(metadata) || !content || Object.hasOwn(metadata, MANIFEST)) return { row, blobs }
  const attachments = parseJson(row.attachments)
  if (row.attachments != null && !Array.isArray(attachments)) return { row, blobs }
  const slots: ImageSlot[] = []
  const known = new Map<string, string>()
  const replace = (items: unknown[], kind: ImageSlot[0]) => items.forEach((item, index) => {
    const field = imageSlot(item, kind)
    if (!field) return
    const data = field.object[field.key]
    if (typeof data !== 'string' || !data) return
    let hash = known.get(data)
    if (hash === undefined) {
      if (!isCanonicalSessionImageBase64(data)) return
      const bytes = Buffer.from(data, 'base64')
      if (!bytes.length) return
      hash = digest(bytes)
      known.set(data, hash)
      blobs.set(hash, bytes)
    }
    slots.push([kind, index, hash])
    field.object[field.key] = ''
  })
  replace(content, 'content')
  if (Array.isArray(attachments)) replace(attachments, 'attachments')
  if (!slots.length) return { row, blobs }
  metadata[MANIFEST] = slots
  const packed = { ...row, metadata: JSON.stringify(metadata),
    ...(Array.isArray(attachments) ? { attachments: JSON.stringify(attachments) } : {}) }
  // Decode the proposed columns with the actual read codec. This one full comparison
  // proves the slot bindings, digest bytes, every sibling field and the original encoding.
  const restored = restoreImageFields(packed, hash => blobs.get(hash))
  if (restored.metadata !== row.metadata || restored.attachments !== row.attachments) {
    return { row, blobs: new Map<string, Buffer>() }
  }
  return { row: packed, blobs }

}

// Verification belongs to the SQLite transaction. Rolling back a repair also
// rolls back its witness. An external commit changes data_version.
const imageGuardSchema = new WeakMap<Database.Database, string>()
function imageSchemaCookie(db: Database.Database): string {
  return `${db.pragma('main.schema_version', { simple: true })}/${db.pragma('temp.schema_version', { simple: true })}`
}

export function ensureVerifiedImageCache(db: Database.Database): void {
  if (imageGuardSchema.get(db) === imageSchemaCookie(db)) return
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS hbs_verified_images(digest TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
    DELETE FROM temp.hbs_verified_images;`)
  for (const [event, filter] of [
    ['INSERT', 'digest=NEW.digest'], ['UPDATE', 'digest IN (OLD.digest, NEW.digest)'], ['DELETE', 'digest=OLD.digest'],
  ] as const) {
    const name = `hbs_verified_image_${event.toLowerCase()}`
    const sql = `CREATE TRIGGER ${name} BEFORE ${event} ON main.session_image_blobs
      BEGIN DELETE FROM hbs_verified_images WHERE ${filter}; END`
    if (db.prepare("SELECT sql FROM temp.sqlite_schema WHERE name=? AND type='trigger'").pluck().get(name) !== sql) {
      db.exec(`DROP TRIGGER IF EXISTS temp.${name}`)
      db.exec(sql.replace('CREATE TRIGGER', 'CREATE TEMP TRIGGER'))
    }
  }
  imageGuardSchema.set(db, imageSchemaCookie(db))
}

/** Called in the parent row's transaction, after insertion and before any old references are released. */
export function retainSessionImages(db: Database.Database, owner: Owner, blobs: ReadonlyMap<string, Buffer>, replace = false): void {
  if (!blobs.size && !replace) return
  if (!db.inTransaction) throw new Error('session_image_transaction_required')
  if (blobs.size) ensureVerifiedImageCache(db)
  for (const [hash, bytes] of blobs) {
    if (digest(bytes) !== hash) throw new Error('session_image_digest_mismatch')
    const existing = db.prepare(`SELECT length(bytes) AS size, EXISTS(
      SELECT 1 FROM temp.hbs_verified_images WHERE digest=? AND version=(SELECT data_version FROM pragma_data_version)
    ) AS verified FROM session_image_blobs WHERE digest=?`).get(hash, hash) as { size: number; verified: number } | undefined
    if (!existing) db.prepare('INSERT INTO session_image_blobs(digest,bytes) VALUES (?,?)').run(hash, bytes)
    else if (existing.size !== bytes.length || (!existing.verified &&
      db.prepare('SELECT bytes = ? FROM session_image_blobs WHERE digest = ?').pluck().get(bytes, hash) !== 1)) {
      throw new Error('session_image_digest_mismatch')
    }
    if (!existing?.verified) db.prepare(`INSERT OR REPLACE INTO temp.hbs_verified_images
      SELECT ?, data_version FROM pragma_data_version`).run(hash)
  }
  linkStoredSessionImages(db, owner, blobs, replace)
}

/** Verify the complete encoded round trip outside the foreground writer's lock.
/** Attach an additional owner to bytes already verified and retained in this same transaction. */
export function linkStoredSessionImages(db: Database.Database, owner: Owner, blobs: ReadonlyMap<string, Buffer>, replace = false): void {
  if (!blobs.size && !replace) return
  if (!db.inTransaction) throw new Error('session_image_transaction_required')
  const table = ownerTable(owner)
  for (const hash of blobs.keys()) {
    db.prepare(`INSERT INTO ${table}(owner,slot_key,digest) VALUES (?,?,?) ON CONFLICT DO NOTHING`).run(...owner, hash)
  }
  if (replace) {
    const old = db.prepare(`SELECT digest FROM ${table} WHERE owner=? AND slot_key=?`).pluck().all(...owner) as string[]
    for (const hash of old) {
      if (!blobs.has(hash)) db.prepare(`DELETE FROM ${table} WHERE owner=? AND slot_key=? AND digest=?`).run(...owner, hash)
    }
  }
}

export interface UnpackSessionImagesOptions extends UnpackSessionTextsOptions {
  readonly degradeCorrupted?: boolean
  /** Text-only hydration or a disposable page/provider read. Durable callers omit this. */
  readonly imageRead?: 'text' | 'user_only' | 'references'
  /** Captured only for a scoped media read, consumed inside the same SQLite snapshot. */
  readonly captureImage?: (digest: string, source: StoredImagePreviewSource) => void
}

export interface StoredImagePreviewSource {
  /** Only packed sources can prove a live owner binding without reading the payload. */
  storedSize?(): number | undefined
  header(): { bytes: Buffer; size: number } | undefined
  read(): Buffer | undefined
}

export const CORRUPTED_SESSION_IMAGE_PLACEHOLDER = '[图片数据损坏或已丢失]'

export function releaseDeletedSessionImageRefs(
  db: Database.Database,
  deletedSessionIds: readonly string[],
): void {
  const hasTable = (name: string) => Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name),
  )
  if (deletedSessionIds.length > 0 && hasTable('message_image_refs')) {
    const deleteMessageRefs = db.prepare('DELETE FROM message_image_refs WHERE owner = ?')
    for (const sessionId of deletedSessionIds) {
      if (sessionId) deleteMessageRefs.run(sessionId)
    }
  }
  if (hasTable('history_image_refs') && hasTable('session_history_rollouts')) {
    db.prepare(`
      DELETE FROM history_image_refs
      WHERE NOT EXISTS (
        SELECT 1 FROM session_history_rollouts r WHERE r.rollout_id = history_image_refs.owner
      )
    `).run()
  }
}

function finalizeDegradedImageRow<T extends ImageFields>(
  row: T,
  metadata: Record<string, unknown>,
  content: unknown[] | undefined,
  attachments: unknown,
  damagedAttachmentIndexes: ReadonlySet<number>,
): T {
  let replacedAny = damagedAttachmentIndexes.size > 0
  if (Array.isArray(content)) {
    for (let index = 0; index < content.length; index += 1) {
      const field = imageSlot(content[index], 'content')
      if (field && field.object[field.key] === '') {
        content[index] = { type: 'text', text: CORRUPTED_SESSION_IMAGE_PLACEHOLDER }
        replacedAny = true
      }
    }
  }
  let nextAttachments: unknown[] | undefined
  if (Array.isArray(attachments)) {
    nextAttachments = attachments.filter((item, index) => {
      if (damagedAttachmentIndexes.has(index)) return false
      const field = imageSlot(item, 'attachments')
      if (field && field.object[field.key] === '') {
        replacedAny = true
        return false
      }
      return true
    })
  }
  delete metadata[MANIFEST]
  const rowContent = (row as { content?: unknown }).content
  const fallbackContentPatch = replacedAny && typeof rowContent === 'string' && !rowContent.trim()
    ? { content: CORRUPTED_SESSION_IMAGE_PLACEHOLDER }
    : {}
  return {
    ...row,
    ...fallbackContentPatch,
    metadata: JSON.stringify(metadata),
    ...(nextAttachments !== undefined
      ? { attachments: nextAttachments.length > 0 ? JSON.stringify(nextAttachments) : null }
      : {}),
  }
}

// Only read-model rows created here can issue an image readback marker. A
// literal URL in the original transcript cannot impersonate a stored slot.
const projectedRowDigests = new WeakMap<object, ReadonlyMap<number, string>>()
export function readProjectedImageDigests(row: object) { return projectedRowDigests.get(row) }

/** Build a disposable projection without reading BLOB bytes. The digest keeps
 * distinct images distinguishable during nested tool attachment forwarding. */
export function projectPackedImageReferences<T extends ImageFields>(row: T, includeLegacyInline = false,
  capture?: (digest: string, inline?: string) => void): T {
  const packed = row.metadata?.includes('"hbsStoredImageSlotsV1":')
  if (!packed && !(includeLegacyInline && row.metadata?.includes('"base64"'))) return row
  const metadata: unknown = parseJson(row.metadata)
  const content = coreContent(metadata)
  if (!record(metadata) || !content) {
    if (packed) throw new TypeError('session_image_manifest_invalid')
    return row
  }
  const slots = packed ? metadata[MANIFEST] : []
  if (!Array.isArray(slots) || packed && !slots.length) throw new TypeError('session_image_manifest_invalid')
  const attachments = parseJson(row.attachments)
  const digests = new Map<number, string>()
  for (const slot of slots) {
    if (!Array.isArray(slot) || slot.length !== 3 || !Number.isSafeInteger(slot[1]) || slot[1] < 0
      || typeof slot[2] !== 'string' || !/^[a-f0-9]{64}$/u.test(slot[2])) throw new TypeError('session_image_slot_invalid')
    const [kind, index, hash] = slot
    if (kind !== 'content' && kind !== 'attachments') throw new TypeError('session_image_slot_invalid')
    const items = kind === 'attachments' ? attachments : content
    const item = Array.isArray(items) ? items[index] : undefined
    const field = imageSlot(item, kind)
    if (!record(item) || !field || field.object[field.key] !== '') throw new TypeError('session_image_slot_invalid')
    if (kind === 'attachments') field.object[field.key] = hash
    else {
      digests.set(index, hash)
      capture?.(hash)
      item.source = { type: 'url', mediaType: field.object.mediaType, url: `hbs-stored-image:${hash}` }
    }
  }
  if (includeLegacyInline) {
    for (const [index, item] of content.entries()) {
      const field = imageSlot(item, 'content')
      const data = field?.object.data
      if (record(item) && field && typeof data === 'string' && isCanonicalSessionImageBase64(data)) {
        const hash = createHash('sha256').update(data, 'base64').digest('hex')
        digests.set(index, hash)
        capture?.(hash, data)
        item.source = { type: 'url', mediaType: field.object.mediaType, url: `hbs-stored-image:${hash}` }
      }
    }
  }
  delete metadata[MANIFEST]
  const projected = { ...row, metadata: JSON.stringify(metadata) }
  if (digests.size) projectedRowDigests.set(projected, digests)
  return projected
}

/**
 * Cold verification uses a canonical base64 stand-in for each verified digest.
 * Only comparison code may consume this view. Losslessly packable legacy images
 * participate with the same digest; unknown inline encodings keep their exact reader.
 */
export class SessionImageVerification {
  private readonly verified = new Set<string>()
  private readonly lookup?: Database.Statement
  private readonly remember?: Database.Statement
  hasUnverifiedInline = false

  constructor(db: Database.Database) {
    if (!db.inTransaction || db.readonly) return
    ensureVerifiedImageCache(db)
    this.lookup = db.prepare(`SELECT 1 FROM temp.hbs_verified_images
      WHERE digest=? AND version=(SELECT data_version FROM pragma_data_version)`)
    this.remember = db.prepare(`INSERT OR REPLACE INTO temp.hbs_verified_images
      SELECT ?, data_version FROM pragma_data_version`)
  }

  has(digest: string): boolean {
    return this.verified.has(digest) || Boolean(this.lookup?.get(digest))
  }

  add(digest: string): void {
    this.remember?.run(digest)
    this.verified.add(digest)
  }

  project<T extends ImageFields>(db: Database.Database, owner: Owner, row: T): T {
    if (!projectionMayContainSessionImages(row)) return resolveSessionImages(db, owner, row, undefined, this)
    const inline = row.metadata?.includes('"hbsStoredImageSlotsV1":') ? undefined : packSessionImages(row)
    const packed = inline?.row ?? row
    const content = coreContent(parseJson(packed.metadata)) ?? []
    const attachments = parseJson(packed.attachments)
    for (const [items, kind] of [[content, 'content'], [attachments, 'attachments']] as const) {
      if (Array.isArray(items) && items.some(item => {
        const field = imageSlot(item, kind)
        return field && Boolean(field.object[field.key])
      })) this.hasUnverifiedInline = true
    }
    return resolveSessionImages(db, owner, packed, undefined, this, inline?.blobs)
  }
}

export function unpackSessionImages<T extends ImageFields>(
  db: Database.Database,
  owner: Owner,
  row: T,
  options?: UnpackSessionImagesOptions,
): T {
  return resolveSessionImages(db, owner, row, options)
}

/** Count canonical image slots, including repeated uses, without selecting BLOB bytes. */
export function measureSessionHistoryImages(db: Database.Database, rows: readonly ImageFields[]) {
  let imageCount = 0
  let byteLength = 0
  const sizes = new Map<string, number>()
  const size = db.prepare('SELECT length(bytes) FROM session_image_blobs WHERE digest = ?').pluck()
  for (const row of rows) {
    if (!projectionMayContainSessionImages(row)) continue
    const metadata = parseJson(row.metadata)
    const content = coreContent(metadata)
    if (!record(metadata) || !content) continue
    const slots = metadata[MANIFEST]
    const packed = new Map<number, string>()
    if (Array.isArray(slots)) for (const slot of slots) {
      if (Array.isArray(slot) && slot[0] === 'content' && typeof slot[1] === 'number' && typeof slot[2] === 'string') packed.set(slot[1], slot[2])
    }
    for (const [index, item] of content.entries()) {
      const field = imageSlot(item, 'content')
      if (!field) continue
      imageCount++
      const digest = packed.get(index)
      if (digest) {
        const bytes = sizes.get(digest) ?? Number(size.get(digest) ?? 0)
        sizes.set(digest, bytes)
        byteLength += bytes
      } else if (typeof field.object.data === 'string') byteLength += Buffer.byteLength(field.object.data, 'base64')
    }
  }
  return { imageCount, byteLength }
}

export function readSessionImageEnvelope<T extends ImageFields>(
  db: Database.Database, owner: Owner, row: T,
): { metadata: unknown; digests: ReadonlyMap<number, string> } {
  const digests = new Map<number, string>()
  let metadata: unknown
  resolveSessionImages(db, owner, row, undefined, undefined, undefined, (value, slots) => {
    metadata = value
    for (const [kind, index, hash] of slots) if (kind === 'content') digests.set(index, hash)
  })
  return { metadata: metadata ?? parseJson(row.metadata), digests }
}

function resolveSessionImages<T extends ImageFields>(
  db: Database.Database, owner: Owner, row: T,
  options?: UnpackSessionImagesOptions, verified?: SessionImageVerification, inline?: ReadonlyMap<string, Buffer>,
  receive?: (metadata: unknown, slots: readonly (readonly [string, number, string])[]) => void,
): T {
  return restoreImageFields(row, (hash, checked) => db.prepare(`SELECT ${checked ? '1' : 'b.bytes'}
    FROM ${ownerTable(owner)} r JOIN session_image_blobs b USING(digest)
    WHERE r.owner=? AND r.slot_key=? AND r.digest=?`).pluck().get(...owner, hash), options, verified, inline, receive)
}

function restoreImageFields<T extends ImageFields>(
  row: T, readBytes: (hash: string, checked?: boolean) => unknown,
  options?: UnpackSessionImagesOptions, verified?: SessionImageVerification, inline?: ReadonlyMap<string, Buffer>,
  receive?: (metadata: unknown, slots: readonly (readonly [string, number, string])[]) => void,
): T {
  if (typeof row.metadata !== 'string' || !row.metadata.includes('"hbsStoredImageSlotsV1":')) return row
  const metadata = parseJson(row.metadata)
  if (!record(metadata) || !Object.hasOwn(metadata, MANIFEST) || !Object.hasOwn(metadata, 'harnessCoreMessageV1')) return row
  const degradeCorrupted = options?.degradeCorrupted === true
  const slots = metadata[MANIFEST]
  const content = coreContent(metadata)
  const attachments = parseJson(row.attachments)
  if (!Array.isArray(slots) || !slots.length || !content) {
    if (!degradeCorrupted) throw new TypeError('session_image_manifest_invalid')
    return finalizeDegradedImageRow(row, metadata, content, attachments, new Set())
  }
  const values = new Map<string, string>()
  const damagedAttachmentIndexes = new Set<number>()
  let degraded = false
  for (const slot of slots) {
    if (!Array.isArray(slot) || slot.length !== 3) {
      if (!degradeCorrupted) throw new TypeError('session_image_slot_invalid')
      degraded = true
      continue
    }
    const [kind, index, hash] = slot as unknown[]
    if ((kind !== 'content' && kind !== 'attachments') || typeof index !== 'number' || !Number.isSafeInteger(index) || typeof hash !== 'string') {
      if (!degradeCorrupted) throw new TypeError('session_image_slot_invalid')
      degraded = true
      continue
    }
    const items = kind === 'content' ? content : attachments
    const field = Array.isArray(items) ? imageSlot(items[index], kind) : undefined
    if (!field || field.object[field.key] !== '') {
      if (!degradeCorrupted) throw new TypeError('session_image_slot_invalid')
      degraded = true
      continue
    }
    // packSessionImages just hashed these inline bytes. This is independent
    // of the database BLOB verification cache and cannot attest to a CAS owner.
    let data = inline?.has(hash) ? hash : values.get(hash)
    if (data === undefined) {
      const checked = verified?.has(hash)
      const bytes = readBytes(hash, checked)
      if (checked ? bytes !== 1 : !Buffer.isBuffer(bytes) || digest(bytes) !== hash) {
        if (!degradeCorrupted) throw new TypeError('session_image_blob_invalid')
        degraded = true
        if (kind === 'content') {
          content[index] = { type: 'text', text: CORRUPTED_SESSION_IMAGE_PLACEHOLDER }
        } else {
          damagedAttachmentIndexes.add(index)
        }
        continue
      }
      if (!checked) verified?.add(hash)
      data = verified ? hash : (bytes as Buffer).toString('base64')
      values.set(hash, data)
    }
    field.object[field.key] = data
  }
  if (degraded) {
    return finalizeDegradedImageRow(row, metadata, content, attachments, damagedAttachmentIndexes)
  }
  delete metadata[MANIFEST]
  if (receive) {
    receive(metadata, slots as [string, number, string][])
    return row
  }
  return { ...row, metadata: JSON.stringify(metadata), ...(Array.isArray(attachments) ? { attachments: JSON.stringify(attachments) } : {}) }
}
