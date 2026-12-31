// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SessionImageDescriptor } from '@shared/chat/rendererMessagePage'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { detectPreviewMimeTypeFromSignature } from '@shared/workspace/mediaPreview'
import { readImageSharpMetadata, transformImageWithSharp } from '../providers/assets/sharp-runtime'
import { getMessagePageFromDatabase, getMessagesByIdsFromDatabase } from './database/app-database'
import { isRasterAttachmentMediaType } from './database/hbs-harness-message-codec'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './database/harness-session-transcript-owner'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from './database/hbs-harness-core-session-history-read'
import { isCanonicalSessionImageBase64, readProjectedImageDigests, type StoredImagePreviewSource } from './database/session-image-storage'
import { projectRendererMessagePage } from './renderer-message-page-read-model'

export type SessionImageReadInput = {
  sessionId: string
  messageId: string
  toolCallId?: string
  target?: { digest: string; variant: 'thumbnail' | 'original' }
}

const thumbnailEdge = 640
const dimensions = new BoundedLruMap<string, Pick<SessionImageDescriptor, 'width' | 'height'>>(1024)
const thumbnailFormat = { kind: 'webp', lossless: false, quality: 86, effort: 1 } as const
const thumbnailRecipe = JSON.stringify([thumbnailEdge, thumbnailFormat, 'oriented-v1'])
const thumbnails = new BoundedLruMap<string, Blob>(256)
const encoding = new Map<string, Promise<Blob>>()

type ImageFacts = { mimeType: string; byteLength: number; verified: boolean }
type SnapshotImage = {
  descriptor: SessionImageDescriptor
  sample?: Buffer
  bytes?: Buffer
  thumbnail?: Blob | Promise<Blob>
}

// data_version only tracks other connections' commits. Never reuse a proof
// on a writable handle, or across databases even if the digest is identical.
const readCaches = new WeakMap<Database.Database, { version: number; facts: BoundedLruMap<string, ImageFacts> }>()

function dataVersion(db: Database.Database) {
  return db.pragma('main.data_version', { simple: true }) as number
}

function snapshotFacts(db: Database.Database) {
  if (!db.readonly) return
  const version = dataVersion(db)
  let cache = readCaches.get(db)
  if (!cache || cache.version !== version) {
    cache = { version, facts: new BoundedLruMap(1024) }
    readCaches.set(db, cache)
  }
  return cache.facts
}

/** The preview worker writes only derived bytes on its second connection. */
export function storeSessionImageThumbnail(
  reader: Database.Database, writer: Database.Database,
  digest: string, recipe: string, checksum: string, bytes: Buffer,
): void {
  // Bracket both reader observations with the writer's own data_version.
  // A commit from any third connection, or a trigger changing another row,
  // must invalidate the proofs even if it coincides with this cache write.
  const cache = readCaches.get(reader)
  const observe = writer.prepare<[], { version: number; changes: number }>(
    'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version',
  )
  const before = observe.get()
  const current = cache && cache.version === dataVersion(reader)
  writer.prepare(`INSERT OR REPLACE INTO session_image_thumbnails(digest, recipe, checksum, bytes)
    SELECT digest, ?, ?, ? FROM session_image_blobs WHERE digest = ?`).run(recipe, checksum, bytes, digest)
  if (!current || !before) return
  const version = dataVersion(reader)
  const after = observe.get()
  if (after && after.version === before.version && after.changes === before.changes + 1) cache.version = version
}

function rasterMime(bytes: Buffer, declared: string | undefined): string | undefined {
  if (!declared || !isRasterAttachmentMediaType(declared)) return undefined
  let detected = detectPreviewMimeTypeFromSignature(bytes)
  if (bytes.length >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d) detected = 'image/bmp'
  if (bytes.length >= 6 && bytes.readUInt16LE(0) === 0 && [1, 2].includes(bytes.readUInt16LE(2)) && bytes.readUInt16LE(4) > 0) detected = 'image/x-icon'
  if (declared === 'image/apng' && detected === 'image/png') return declared
  if (declared === 'image/vnd.microsoft.icon' && detected === 'image/x-icon') return declared
  return detected?.startsWith('image/') && declared === detected ? detected : undefined
}

function imageBlob(bytes: Buffer, mimeType: string) {
  // The database and encoder return ordinary ArrayBuffer-backed views. Blob snapshots them once.
  const view = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes)
  return new Blob([view], { type: mimeType })
}

function inlineSource(content: string): StoredImagePreviewSource {
  return {
    header: () => ({ bytes: Buffer.from(content.slice(0, 32768), 'base64'), size: Buffer.byteLength(content, 'base64') }),
    read: () => Buffer.from(content, 'base64'),
  }
}

type AttachmentLike = {
  type?: unknown
  name?: unknown
  mimeType?: unknown
  content?: unknown
  imageReadbackDigest?: unknown
}

function projectSnapshotImages(
  db: Database.Database,
  attachments: readonly AttachmentLike[] | undefined,
  sources: ReadonlyMap<string, StoredImagePreviewSource>,
  target?: SessionImageReadInput['target'],
): SnapshotImage[] {
  // The page read pins this transaction's snapshot before sampling data_version.
  const facts = snapshotFacts(db)
  return attachments?.flatMap<SnapshotImage>((item, index) => {
    if (item.type !== 'image' || typeof item.name !== 'string') return []
    const declaredMime = typeof item.mimeType === 'string' ? item.mimeType : undefined
    let digest = typeof item.imageReadbackDigest === 'string' ? item.imageReadbackDigest : undefined
    let source = digest && sources.get(digest)
    if (!source && typeof item.content === 'string' && item.content && isCanonicalSessionImageBase64(item.content)) {
      const inlineDigest = createHash('sha256').update(item.content, 'base64').digest('hex')
      if (digest && digest !== inlineDigest) return []
      digest = inlineDigest
      source = inlineSource(item.content)
    }
    if (!source || !digest || (target && digest !== target.digest)) return []
    const previous = source.storedSize && facts?.get(digest)
    if (previous && previous.mimeType === declaredMime) {
      const size = !target ? dimensions.get(digest) : undefined
      const thumbnail = target?.variant === 'thumbnail' && previous.verified
        ? thumbnails.get(digest) ?? encoding.get(digest) : undefined
      if (size || thumbnail) {
        const { mimeType, byteLength } = previous
        if (source.storedSize?.() !== byteLength) return []
        return [{ descriptor: { index, name: item.name, digest, byteLength, mimeType, ...size }, thumbnail }]
      }
    }
    // A descriptor alone never proves the digest. Originals always require the full source.
    const bytes = target ? source.read() : undefined
    if (target && (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest)) return []
    const header = bytes ? { bytes, size: bytes.length } : source.header()
    if (!header) return []
    let mimeType = rasterMime(header.bytes, declaredMime)
    if (!mimeType && declaredMime === 'image/avif' && header.size > header.bytes.length) {
      const complete = source.read()
      if (complete) mimeType = rasterMime(complete, declaredMime)
    }
    if (!mimeType) return []
    if (source.storedSize) facts?.set(digest, { mimeType, byteLength: header.size, verified: !!bytes || !!previous?.verified })
    const descriptor: SessionImageDescriptor = { index, name: item.name, digest, byteLength: header.size, mimeType }
    return [{ descriptor, sample: header.bytes, bytes }]
  }) ?? []
}

function snapshotToolCallImages(
  db: Database.Database,
  sessionId: string,
  toolCallId: string,
  target?: SessionImageReadInput['target'],
): SnapshotImage[] {
  const recentRowId = db.prepare(`
    SELECT id FROM messages
    WHERE session_id = ?
      AND history_sequence > COALESCE((
        SELECT history_sequence FROM messages
        WHERE session_id = ? AND role = 'user'
        ORDER BY history_sequence DESC LIMIT 1
      ), 0)
      AND role = 'tool'
      AND json_valid(metadata)
      AND json_extract(metadata, '$.harnessCoreMessageV1.toolResult.callId') = ?
    ORDER BY history_sequence DESC LIMIT 1
  `).pluck().get(sessionId, sessionId, toolCallId) as string | undefined
  const toolRowId = recentRowId ?? (db.prepare(`
    SELECT id FROM messages
    WHERE session_id = ?
      AND role = 'tool'
      AND json_valid(metadata)
      AND json_extract(metadata, '$.harnessCoreMessageV1.toolResult.callId') = ?
    ORDER BY history_sequence DESC LIMIT 1
  `).pluck().get(sessionId, toolCallId) as string | undefined)
  if (!toolRowId) return []

  const sources = new Map<string, StoredImagePreviewSource>()
  const [unpacked] = getMessagesByIdsFromDatabase(db, sessionId, [toolRowId], {
    degradeCorrupted: true,
    captureImage: (digest, source) => sources.set(digest, source),
    imageRead: 'references',
    textRead: 'skip_tool_calls',
  })
  if (!unpacked) return []
  const digests = readProjectedImageDigests(unpacked)
  let parsedMeta: unknown
  try {
    parsedMeta = unpacked.metadata ? JSON.parse(unpacked.metadata) : null
  } catch {
    return []
  }
  const envelope = parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)
    ? (parsedMeta as Record<string, unknown>).harnessCoreMessageV1
    : null
  const content = envelope && typeof envelope === 'object' && !Array.isArray(envelope) && Array.isArray((envelope as Record<string, unknown>).content)
    ? (envelope as { content: unknown[] }).content
    : []
  const projectedAttachments: AttachmentLike[] = content.flatMap((part, index) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return []
    const rec = part as Record<string, unknown>
    if (rec.type !== 'image') return []
    const source = rec.source && typeof rec.source === 'object' && !Array.isArray(rec.source)
      ? rec.source as Record<string, unknown>
      : null
    const mimeType = typeof source?.mediaType === 'string' ? source.mediaType.trim().toLowerCase() : undefined
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `image-${index + 1}`
    const imageReadbackDigest = digests?.get(index)
    const inlineContent = source?.type === 'base64' && typeof source.data === 'string' ? source.data : undefined
    return [{ type: 'image', name, mimeType, imageReadbackDigest, content: inlineContent }]
  })
  return projectSnapshotImages(db, projectedAttachments, sources, target)
}

function snapshot(db: Database.Database, { sessionId, messageId, toolCallId, target }: SessionImageReadInput) {
  const owner = resolveHarnessSessionTranscriptOwnerInDatabase(db, sessionId)
  if (owner === 'unassigned_v1') return []
  if (owner === 'core_v1' && typeof toolCallId === 'string' && toolCallId.trim()) {
    const toolImages = snapshotToolCallImages(db, sessionId, toolCallId.trim(), target)
    if (toolImages.length > 0) return toolImages
  }
  const sources = new Map<string, StoredImagePreviewSource>()
  const input = { sessionId, aroundMessageId: messageId, limit: 1, deferLargeToolResults: true }
  const page = owner === 'core_v1'
    ? readHbsHarnessCoreSessionMessagePageInDatabase(db, input, (digest, source) => sources.set(digest, source))
    : getMessagePageFromDatabase(db, input)
  const message = projectRendererMessagePage(sessionId, page, true).messages.find(row => row.id === messageId)
  return projectSnapshotImages(db, message?.attachments, sources, target)
}

async function measure(digest: string, bytes: Buffer) {
  const previous = dimensions.get(digest)
  if (previous) return previous
  // Browser codecs cover ICO and uncompressed BMP on hosts where libvips does not.
  let headerSize: { width: number; height: number } | undefined
  if (bytes.length >= 22 && bytes.readUInt16LE(0) === 0 && [1, 2].includes(bytes.readUInt16LE(2))) {
    headerSize = { width: bytes[6] || 256, height: bytes[7] || 256 }
  } else if (bytes.length >= 26 && bytes.toString('ascii', 0, 2) === 'BM') {
    const header = bytes.readUInt32LE(14)
    if (header === 12) headerSize = { width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) }
    if (header >= 40) headerSize = { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) }
  }
  if (headerSize && headerSize.width > 0 && headerSize.height > 0) {
    dimensions.set(digest, headerSize)
    return headerSize
  }
  try {
    const info = await readImageSharpMetadata(bytes)
    if (info.width && info.height) {
      const size = info.orientation && info.orientation >= 5
        ? { width: info.height, height: info.width } : { width: info.width, height: info.height }
      dimensions.set(digest, size)
      return size
    }
  } catch { /* Original delivery also supports browser decoders without Sharp metadata. */ }
  return undefined
}

async function isAnimatedRaster(bytes: Buffer, mimeType: string): Promise<boolean> {
  if (mimeType === 'image/apng' || mimeType === 'image/png') {
    // APNG places its animation control chunk before the first IDAT.
    for (let offset = 8; offset + 12 <= bytes.length; offset += bytes.readUInt32BE(offset) + 12) {
      const type = bytes.toString('ascii', offset + 4, offset + 8)
      if (type === 'IDAT') return false
      if (type === 'acTL') return bytes.readUInt32BE(offset + 8) > 1
    }
    return false
  }
  if (mimeType === 'image/webp' && bytes.length >= 21 && bytes.toString('ascii', 12, 16) === 'VP8X') {
    return (bytes[20]! & 2) !== 0
  }
  if (mimeType === 'image/avif' && bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const end = Math.min(bytes.length, bytes.readUInt32BE(0) || bytes.length)
    for (let offset = 8; offset + 4 <= end; offset += 4) {
      if (offset !== 12 && bytes.toString('ascii', offset, offset + 4) === 'avis') return true
    }
  }
  if (mimeType === 'image/gif' || mimeType === 'image/avif' || mimeType === 'image/webp') {
    return ((await readImageSharpMetadata(bytes)).pages ?? 1) > 1
  }
  return false
}

type SaveThumbnail = (digest: string, recipe: string, checksum: string, bytes: Buffer) => void

export async function readSessionImageInDatabase(db: Database.Database, input: SessionImageReadInput, saveThumbnail?: SaveThumbnail): Promise<SessionImageDescriptor[] | Blob | null> {
  const images = db.transaction(() => snapshot(db, input))()
  if (!input.target) {
    return Promise.all(images.map(async ({ descriptor, sample }) => {
      if (!sample) return descriptor
      let size = await measure(descriptor.digest, sample)
      if (!size && sample.length < descriptor.byteLength) {
        // Some containers place dimensions beyond the first metadata block. Resolve ownership
        // again before opening their complete byte stream after the asynchronous header probe.
        const complete = db.transaction(() => snapshot(db, { ...input, target: { digest: descriptor.digest, variant: 'original' } }))()[0]?.bytes
        if (complete) size = await measure(descriptor.digest, complete)
      }
      return { ...descriptor, ...size }
    }))
  }
  const image = images[0]
  if (image?.thumbnail) return image.thumbnail
  if (!image?.bytes) return null
  const { bytes, descriptor } = image
  const original = () => imageBlob(bytes, descriptor.mimeType)
  if (input.target.variant === 'original') return original()
  const { digest } = descriptor
  const cached = thumbnails.get(digest) ?? encoding.get(digest)
  if (cached) return cached
  const request = makeThumbnail(db, descriptor, bytes, saveThumbnail).finally(() => encoding.delete(digest))
  encoding.set(digest, request)
  return request
}

async function makeThumbnail(db: Database.Database, descriptor: SessionImageDescriptor, bytes: Buffer, saveThumbnail?: SaveThumbnail) {
  const { digest } = descriptor
  const original = () => imageBlob(bytes, descriptor.mimeType)
  const checksum = (data: Buffer) => createHash('sha256').update(digest).update(thumbnailRecipe).update(data).digest('hex')
  const remember = (data: Buffer) => {
    const thumbnail = imageBlob(data, 'image/webp')
    thumbnails.set(digest, thumbnail)
    return thumbnail
  }
  const stored = db.prepare('SELECT checksum, bytes FROM session_image_thumbnails WHERE digest = ? AND recipe = ?')
    .get(digest, thumbnailRecipe) as { checksum: string; bytes: Buffer } | undefined
  if (stored && Buffer.isBuffer(stored.bytes) && rasterMime(stored.bytes, 'image/webp') && checksum(stored.bytes) === stored.checksum) {
    return remember(stored.bytes)
  }
  const size = await measure(descriptor.digest, bytes)
  if (size?.width && size.height && Math.max(size.width, size.height) <= thumbnailEdge) return original()
  // These browser-native containers are outside the thumbnail encoder's codec set.
  if (descriptor.mimeType === 'image/bmp' || descriptor.mimeType === 'image/x-icon' || descriptor.mimeType === 'image/vnd.microsoft.icon') return original()
  if (await isAnimatedRaster(bytes, descriptor.mimeType)) return original()
  const reduced = await transformImageWithSharp({
    buffer: bytes, autoOrient: true,
    resize: { width: thumbnailEdge, height: thumbnailEdge, fit: 'inside', withoutEnlargement: true },
    format: thumbnailFormat,
  }, new AbortController().signal)
  saveThumbnail?.(digest, thumbnailRecipe, checksum(reduced), reduced)
  return remember(reduced)
}
