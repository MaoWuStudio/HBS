// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  hydrateInheritedPlainMessagePage,
  hydrateInheritedPlainMessageRow,
  storedMessageImageOwner,
} from './session-branch-plain-projection'
import { unpackSessionTextRows } from './session-text-storage'
import {
  isCanonicalSessionImageBase64, projectPackedImageReferences, projectionMayContainSessionImages, unpackSessionImages,
  type UnpackSessionImagesOptions,
} from './session-image-storage'
import {
  MANIFEST, coreContent, digest, imageSlot, ownerTable, parseJson, record,
  type ImageFields,
} from './session-image-format'

export function unpackMessageRow<T extends ImageFields & {
  sessionId: string; id: string; content: string; role: string; historySequence?: number | null
  thinking?: string | null; segments?: string | null; toolCalls?: string | null
}>(db: Database.Database, row: T, options?: UnpackSessionImagesOptions): T {
  return unpackMessageRows(db, [row], options)[0]!
}

export function unpackMessageRows<T extends ImageFields & {
  sessionId: string; id: string; content: string; role: string; historySequence?: number | null
  thinking?: string | null; segments?: string | null; toolCalls?: string | null
}>(db: Database.Database, rows: readonly T[], options?: UnpackSessionImagesOptions): T[] {
  const hydrated = hydrateInheritedPlainMessagePage(db, rows, options)
  const textUnpacked = unpackSessionTextRows(db, hydrated, row => [row.sessionId, row.id], options)
  return textUnpacked.map((row, index) => {
    if (options?.imageRead === 'text') return row
    if (options?.imageRead === 'references' || options?.imageRead === 'user_only' && row.role !== 'user') {
      try {
        const capture = options.captureImage
        return projectPackedImageReferences(row, true, capture && ((hash, inline) => {
          const owner = storedMessageImageOwner(rows[index]!)
          const fromOwner = `FROM ${ownerTable(owner)} r JOIN session_image_blobs b USING(digest)
            WHERE r.owner=? AND r.slot_key=? AND r.digest=?`
          capture(hash, {
            storedSize: inline === undefined
              ? () => db.prepare('SELECT length(b.bytes) ' + fromOwner).pluck().get(...owner, hash) as number | undefined
              : undefined,
            header() {
              if (inline !== undefined) return { bytes: Buffer.from(inline.slice(0, 32768), 'base64'), size: Buffer.byteLength(inline, 'base64') }
              return db.prepare('SELECT substr(b.bytes,1,24576) AS bytes, length(b.bytes) AS size ' + fromOwner)
                .get(...owner, hash) as { bytes: Buffer; size: number } | undefined
            },
            read() {
              if (inline !== undefined) return Buffer.from(inline, 'base64')
              const bytes = db.prepare('SELECT b.bytes ' + fromOwner).pluck().get(...owner, hash)
              return Buffer.isBuffer(bytes) ? bytes : undefined
            },
          })
        }))
      } catch (error) {
        if (!options.degradeCorrupted) throw error
      }
    }
    return unpackSessionImages(db, [row.sessionId, row.id], row, options)
  })
}

interface StoredMessageImageSlotDescriptor {
  readonly contentIndex: number
  readonly imageIndex: number
  readonly mediaType: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
  readonly byteLength: number
  readonly digest?: string
}

/**
 * Inspects image parts of a persisted message without loading
 * BLOB payloads from `session_image_blobs`. Supports live packed rows,
 * inherited forked rollout rows, and legacy inline base64 rows.
 */
export function inspectMessageImageContentSlots<T extends ImageFields & {
  sessionId: string; id: string; content: string; role: string; historySequence?: number | null
}>(
  db: Database.Database,
  row: T,
): { slots: readonly StoredMessageImageSlotDescriptor[]; coreMetadata?: Record<string, unknown>; toolName?: string } {
  const hydrated = hydrateInheritedPlainMessageRow(db, row, undefined, { imageRead: 'references' })
  if (!projectionMayContainSessionImages(hydrated) && row.role !== 'user') return { slots: [] }
  const metadata = parseJson(hydrated.metadata)
  const content = coreContent(metadata)
  if (!record(metadata) || !content) return { slots: [] }
  const envelope = metadata.harnessCoreMessageV1 as Record<string, unknown>
  if (row.role === 'user' && envelope.modelVisibility === 'history_only') return { slots: [] }
  const coreMetadata = record(envelope.metadata) ? envelope.metadata : undefined
  const packed = new Map<number, string>()
  const manifestSlots = metadata[MANIFEST]
  if (Array.isArray(manifestSlots)) {
    for (const slot of manifestSlots) {
      if (Array.isArray(slot) && slot[0] === 'content' && typeof slot[1] === 'number' && typeof slot[2] === 'string') {
        packed.set(slot[1], slot[2])
      }
    }
  }
  const owner = storedMessageImageOwner(row)
  const sizeStmt = packed.size > 0
    ? db.prepare(`SELECT length(b.bytes) FROM ${ownerTable(owner)} r JOIN session_image_blobs b USING(digest)
      WHERE r.owner=? AND r.slot_key=? AND r.digest=?`).pluck()
    : undefined
  const slots: StoredMessageImageSlotDescriptor[] = []
  let imageIndex = 0
  for (const [contentIndex, item] of content.entries()) {
    const field = imageSlot(item, 'content')
    if (!field || !record(item)) continue
    const mediaType = typeof field.object.mediaType === 'string' && field.object.mediaType.trim()
      ? field.object.mediaType.trim().toLowerCase()
      : 'image/png'
    const digestHex = packed.get(contentIndex)
    let byteLength = 0
    if (digestHex) {
      const measured = sizeStmt?.get(...owner, digestHex)
      if (typeof measured !== 'number' || !Number.isSafeInteger(measured) || measured <= 0) {
        imageIndex++
        continue
      }
      byteLength = measured
    } else if (typeof field.object.data === 'string' && field.object.data.length > 0 && isCanonicalSessionImageBase64(field.object.data)) {
      byteLength = Buffer.byteLength(field.object.data, 'base64')
    } else {
      imageIndex++
      continue
    }
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined
    const width = typeof item.width === 'number' && Number.isSafeInteger(item.width) && item.width > 0 ? item.width : undefined
    const height = typeof item.height === 'number' && Number.isSafeInteger(item.height) && item.height > 0 ? item.height : undefined
    slots.push({
      contentIndex,
      imageIndex,
      mediaType,
      ...(name !== undefined ? { name } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      byteLength,
      ...(digestHex !== undefined ? { digest: digestHex } : {}),
    })
    imageIndex++
  }
  const result = envelope.toolResult
  const toolName = row.role === 'tool' && record(result) && result.status === 'completed' && result.isError !== true
    && typeof result.toolName === 'string'
    && (envelope.modelVisibility !== 'history_only' || record(coreMetadata?.harnessNestedToolV1))
    ? result.toolName : undefined
  return { slots, ...(coreMetadata ? { coreMetadata } : {}), ...(toolName ? { toolName } : {}) }
}

/**
 * Reads and SHA-256-verifies raw bytes for a single image slot in a message
 * without decoding sibling images or round-tripping through base64.
 */
export function readMessageImageContentBytes<T extends ImageFields & {
  sessionId: string; id: string; content: string; role: string; historySequence?: number | null
}>(
  db: Database.Database,
  row: T,
  targetContentIndex: number,
): Buffer {
  const hydrated = hydrateInheritedPlainMessageRow(db, row, undefined, { imageRead: 'references' })
  const metadata = parseJson(hydrated.metadata)
  const content = coreContent(metadata)
  if (!record(metadata) || !content) throw new TypeError('session_image_manifest_invalid')
  const item = content[targetContentIndex]
  const field = imageSlot(item, 'content')
  if (!field || !record(item)) throw new TypeError('session_image_slot_invalid')

  const manifestSlots = metadata[MANIFEST]
  if (Array.isArray(manifestSlots)) {
    const matched = manifestSlots.find((slot) => (
      Array.isArray(slot) && slot[0] === 'content' && slot[1] === targetContentIndex && typeof slot[2] === 'string'
    )) as [string, number, string] | undefined
    if (matched && field.object[field.key] === '') {
      const expectedHash = matched[2]
      const casOwner = storedMessageImageOwner(row)
      const bytes = db.prepare(`SELECT b.bytes FROM ${ownerTable(casOwner)} r JOIN session_image_blobs b USING(digest)
        WHERE r.owner=? AND r.slot_key=? AND r.digest=?`).pluck().get(...casOwner, expectedHash)
      if (!Buffer.isBuffer(bytes) || digest(bytes) !== expectedHash) {
        throw new TypeError('session_image_blob_invalid')
      }
      return bytes
    }
  }

  const data = field.object[field.key]
  if (typeof data !== 'string' || !data || !isCanonicalSessionImageBase64(data)) {
    throw new TypeError('session_image_blob_invalid')
  }
  return Buffer.from(data, 'base64')
}
