// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import type { JsonObject } from '@hongbaoshu/harness-core'
import { createChatAttachmentReadAddress, isChatAttachmentReadAddress, parseChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { discardUnpublishedChatStoredFile, readChatAttachmentBytes, retainChatStoredBytes, retainChatStoredFile } from '../chat-stored-file'
import { getDb, getMessagesByIds, getSessionById, type DbMessage } from './app-database'
import { readHbsHarnessCoreAttachmentMetadata } from './hbs-harness-core-presentation'
import { decodeHarnessMessageFromHbsDbMessage, HBS_HARNESS_CORE_MESSAGE_METADATA_KEY, isRasterAttachmentMediaType } from './hbs-harness-message-codec'
import { record } from './session-image-format'
import {
  createHbsUserImageAttachmentId,
  HBS_USER_FILE_ATTACHMENTS_METADATA_KEY,
  matchesLegacyPortableImageId,
  readHbsUserFileAttachments,
  type HbsStoredUserFileAttachment,
} from './hbs-user-file-attachments'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY } from './session-branch-plain-projection'
import { SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND } from './session-history-lineage-codec'
import { SESSION_HISTORY_ENTRIES_TABLE } from './session-history-lineage-schema'
import { inspectMessageImageContentSlots, readMessageImageContentBytes } from './session-message-reader'

export interface HbsSessionImageAttachment {
  readonly kind: 'image'
  readonly attachmentId: string
  readonly messageId: string
  readonly imageIndex: number
  readonly contentIndex: number
  readonly historySequence: number
  readonly name: string
  readonly mimeType: string
  readonly byteLength: number
  readonly width?: number
  readonly height?: number
  readonly sha256?: string
  readonly annotationIds?: readonly string[]
}

export interface HbsSessionImageAttachmentWithBytes extends HbsSessionImageAttachment {
  readonly bytes: Buffer
}

export type HbsSessionAttachmentEntry =
  | {
      readonly kind: 'file'
      readonly attachmentId: string
      readonly messageId: string
      readonly historySequence: number
      readonly orderInMessage: number
      readonly file: HbsStoredUserFileAttachment & { readonly messageId: string }
    }
  | {
      readonly kind: 'image'
      readonly attachmentId: string
      readonly messageId: string
      readonly historySequence: number
      readonly orderInMessage: number
      readonly image: HbsSessionImageAttachment
    }

interface RawImageCandidateRow {
  readonly id: string
  readonly sessionId: string
  readonly role: string
  readonly content: string
  readonly historySequence: number | null
  readonly timestamp: number
  readonly metadata: string | null
  readonly attachments: string | null
  readonly segments: string | null
  readonly thinking: string | null
  readonly toolCalls: string | null
}

function queryImageCandidateRows(sessionId: string, role: 'user' | 'tool' | 'both', options?: {
  sequence?: number
  before?: number
  list?: boolean
}): Iterable<RawImageCandidateRow> {
  const database = getDb()
  const inherited = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}`
  const parameters: (string | number)[] = [sessionId]
  let where = "m.role IN ('user','tool')"
  if (role !== 'both') { where = 'm.role = ?'; parameters.push(role) }
  if (options?.sequence !== undefined) { where += ' AND m.history_sequence = ?'; parameters.push(options.sequence) }
  if (options?.before !== undefined) { where += ' AND m.history_sequence <= ?'; parameters.push(options.before) }
  return database.prepare(`
    SELECT
      m.id,
      m.session_id AS sessionId,
      m.role,
      m.content,
      m.timestamp,
      m.history_sequence AS historySequence,
      m.metadata,
      m.attachments,
      m.segments,
      m.thinking,
      m.tool_calls AS toolCalls
    FROM messages m
    WHERE m.session_id = ? AND ${where} AND (
      m.metadata IS NULL
      OR NOT json_valid(m.metadata)
      OR json_type(m.metadata, '$.hbsStoredImageSlotsV1') = 'array'
      OR m.metadata LIKE '%"type":"image"%'
      ${options?.list ? `OR m.role = 'user' AND m.metadata LIKE '%"${HBS_USER_FILE_ATTACHMENTS_METADATA_KEY}"%'` : ''}
      OR (
        json_type(m.metadata, '${inherited}') = 'array'
        AND EXISTS (
          SELECT 1 FROM ${SESSION_HISTORY_ENTRIES_TABLE} entry
          WHERE entry.rollout_id = json_extract(m.metadata, '${inherited}[0]')
            AND entry.entry_ordinal = json_extract(m.metadata, '${inherited}[1]')
            AND entry.message_id = m.id
            AND entry.history_sequence = m.history_sequence
            AND entry.item_kind = '${SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND}'
            AND (
              NOT json_valid(entry.payload_json)
              OR json_extract(entry.payload_json, '$.message.metadata') LIKE '%"hbsStoredImageSlotsV1"%'
              OR json_extract(entry.payload_json, '$.message.metadata') LIKE '%"type":"image"%'
              ${options?.list ? `OR m.role = 'user' AND json_extract(entry.payload_json, '$.message.metadata') LIKE '%"${HBS_USER_FILE_ATTACHMENTS_METADATA_KEY}"%'` : ''}
            )
        )
      )
    )
    ORDER BY ${options?.list ? 'm.history_sequence DESC, m.rowid DESC' : 'm.history_sequence ASC, m.rowid ASC'}
  `).iterate(...parameters) as Iterable<RawImageCandidateRow>
}

// Recalled tool pixels are only for a fresh authorized view_image. They do
// not become user attachments or grant write/source_attachment or generation.
interface HistoryImage {
  source: 'user' | 'tool'
  tool?: string
  path: string
  timestamp: number
  mimeType: string
  name?: string
  width?: number
  height?: number
}

function toolImages(row: RawImageCandidateRow, inspected: ReturnType<typeof inspectMessageImageContentSlots>) {
  const { toolName, slots, coreMetadata } = inspected
  // Orchestrators forward their children's content. Only index the actual
  // source, never wrapper copies, readbacks or file-only delivery receipts.
  if (!toolName || ['access_tool_catalog', 'run_tool_script', 'read_tool_result'].includes(toolName)) return []
  const data = coreMetadata?.hbsProgramData
  if (record(data) && (data.delivery === 'file_only' || toolName === 'view_image' && isChatAttachmentReadAddress(data.path))) return []
  return slots.filter(slot => isRasterAttachmentMediaType(slot.mediaType)).map(slot => {
    const binding = createHash('sha256').update(JSON.stringify([
      row.sessionId, row.id, row.historySequence, slot.contentIndex, toolName, slot.digest ?? row.metadata,
    ])).digest('hex')
    const path = createChatAttachmentReadAddress(`history-${row.historySequence}-${binding}`)
    return { contentIndex: slot.contentIndex, image: {
      source: 'tool' as const, tool: toolName, path, timestamp: row.timestamp, mimeType: slot.mediaType,
      ...(slot.width && { width: slot.width }), ...(slot.height && { height: slot.height }),
    } }
  })
}

function userImages(row: RawImageCandidateRow, inspected: ReturnType<typeof inspectMessageImageContentSlots>) {
  const images: HistoryImage[] = inspected.slots.map(slot => ({
    source: 'user', timestamp: row.timestamp, mimeType: slot.mediaType,
    path: createChatAttachmentReadAddress(createHbsUserImageAttachmentId(row.id, slot.imageIndex)),
    ...(slot.name && { name: slot.name }), ...(slot.width && { width: slot.width }), ...(slot.height && { height: slot.height }),
  }))
  for (const file of readHbsUserFileAttachments(inspected.coreMetadata as JsonObject | undefined)) {
    if (file.mimeType && isRasterAttachmentMediaType(file.mimeType)) {
      images.push({ source: 'user', name: file.name, timestamp: row.timestamp, mimeType: file.mimeType,
        path: createChatAttachmentReadAddress(file.attachmentId) })
    }
  }
  return images
}

/** A newest-first metadata page, scoped to the live branch even across compaction. */
export function listSessionHistoryImages(sessionId: string, options: { source?: 'user' | 'tool'; limit: number; cursor?: string }) {
  const database = getDb()
  return database.transaction(() => {
    if (!getSessionById(sessionId)) throw new Error('Image history unavailable.')
    const [sequence, offset] = options.cursor?.split('.').map(Number) ?? []
    const images: HistoryImage[] = []
    const rows = queryImageCandidateRows(sessionId, options.source ?? 'both', { list: true, ...(sequence !== undefined && { before: sequence }) })
    for (const row of rows) {
      if (row.historySequence === null) continue
      const inspected = inspectMessageImageContentSlots(database, row)
      const items = row.role === 'user' ? userImages(row, inspected) : toolImages(row, inspected).map(item => item.image)
      for (const [index, item] of items.entries()) {
        if (sequence === row.historySequence && index < (offset ?? 0)) continue
        if (images.length === options.limit) return { images, nextCursor: `${row.historySequence}.${index}` }
        images.push(item)
      }
    }
    return { images, nextCursor: null }
  })()
}

export async function readSessionViewImageBytes(sessionId: string, address: string): Promise<Buffer> {
  const id = parseChatAttachmentReadAddress(address).attachmentId
  if (!id?.startsWith('history-')) return (await readSessionAttachmentBytes(sessionId, address)).bytes
  const sequence = Number(/^history-(\d+)-[a-f0-9]{64}$/u.exec(id)?.[1])
  const database = getDb()
  return database.transaction(() => {
    if (Number.isSafeInteger(sequence) && getSessionById(sessionId)) {
      for (const row of queryImageCandidateRows(sessionId, 'tool', { sequence })) {
        const selected = toolImages(row, inspectMessageImageContentSlots(database, row)).find(slot => slot.image.path === address)
        if (selected) return readMessageImageContentBytes(database, row, selected.contentIndex)
      }
    }
    throw new Error('History image unavailable in this session. Query @images again.')
  })()
}

/** Recordings have their own stable delivery locator, independent of uncommitted tool messages. */
function recordingFile(value: unknown) {
  if (!value || typeof value !== 'object' || !('attachment_id' in value) || !('stored_file' in value)
    || typeof value.attachment_id !== 'string' || !/^recording-[a-f0-9]{32}(?:-mp4)?$/u.test(value.attachment_id)
    || typeof value.stored_file !== 'string') return
  let raw: unknown
  try { raw = JSON.parse(value.stored_file) } catch { return }
  const storedFile = readChatStoredFile(raw)
  if (!storedFile?.byteLength || storedFile.mediaDelivery !== 'video') return
  const attachmentId = value.attachment_id
  return {
    attachmentId, messageId: attachmentId, attachmentIndex: 0, type: 'file' as const,
    name: attachmentId + (attachmentId.endsWith('-mp4') ? '.mp4' : '.webm'), mimeType: attachmentId.endsWith('-mp4') ? 'video/mp4' : 'video/webm', content: '', storedFile,
  }
}

export async function retainSessionRecording(sessionId: string, bytes: Buffer | { descriptor: number; byteLength: number }, signal: AbortSignal, format: 'webm' | 'mp4' = 'webm') {
  if (!sessionId || !bytes.byteLength) throw new Error('browser_recording_empty')
  const storedFile = Buffer.isBuffer(bytes)
    ? await retainChatStoredBytes(bytes, signal, 'video')
    : await retainChatStoredFile(bytes.descriptor, bytes.byteLength, signal, 'video')
  try {
    signal.throwIfAborted()
    const attachmentId = 'recording-' + randomUUID().replaceAll('-', '') + (format === 'mp4' ? '-mp4' : '')
    const serialized = JSON.stringify(storedFile)
    const file = recordingFile({ attachment_id: attachmentId, stored_file: serialized })
    if (!file || !getSessionById(sessionId)) throw new Error('browser_recording_session_unavailable')
    getDb().prepare('INSERT INTO session_recordings(session_id, attachment_id, stored_file) VALUES (?, ?, ?)')
      .run(sessionId, attachmentId, serialized)
    return { attachmentId, attachmentUri: createChatAttachmentReadAddress(attachmentId),
      name: file.name, mimeType: file.mimeType, byteLength: storedFile.byteLength, sha256: storedFile.sha256 }
  } catch (error) {
    await discardUnpublishedChatStoredFile(storedFile)
    throw error
  }
}

export function readSessionFileAttachments(sessionId: string) {
  const database = getDb()
  return database.transaction(() => {
    if (!getSessionById(sessionId)) throw new Error('找不到此会话，原始附件未被修改。')
    const core = `$.${HBS_HARNESS_CORE_MESSAGE_METADATA_KEY}`
    const files = `${core}.metadata.${HBS_USER_FILE_ATTACHMENTS_METADATA_KEY}`
    const inherited = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}`
    // Only canonical user rows can provide file attachments. Scalar candidates
    // keep old inline and inherited layouts readable; positive candidates cross
    // the normal message/attachment codec before providing an original.
    const candidates = database.prepare(`
      SELECT m.id FROM messages m WHERE m.session_id = ? AND m.role = 'user' AND CASE
        WHEN NOT json_valid(m.metadata) THEN 1
        WHEN json_type(m.metadata, '${inherited}') = 'array' THEN NOT EXISTS (
          SELECT 1 FROM ${SESSION_HISTORY_ENTRIES_TABLE} entry
          WHERE entry.rollout_id = json_extract(m.metadata, '${inherited}[0]')
            AND entry.entry_ordinal = json_extract(m.metadata, '${inherited}[1]')
            AND entry.message_id = m.id AND entry.history_sequence = m.history_sequence
            AND entry.item_kind = '${SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND}'
            AND CASE WHEN json_valid(entry.payload_json) THEN CASE
              WHEN json_valid(json_extract(entry.payload_json, '$.message.metadata')) THEN
                json_type(json_extract(entry.payload_json, '$.message.metadata'), '${core}') = 'object'
                AND json_type(json_extract(entry.payload_json, '$.message.metadata'), '${files}') IS NULL
              ELSE 0 END ELSE 0 END
        )
        ELSE json_type(m.metadata, '${core}') IS NOT 'object' OR json_type(m.metadata, '${files}') IS NOT NULL
      END ORDER BY m.history_sequence ASC
    `).pluck().all(sessionId) as string[]
    const uploads = getMessagesByIds(sessionId, candidates).flatMap(row =>
      readHbsUserFileAttachments(decodeHarnessMessageFromHbsDbMessage(row).metadata).map(file => ({ ...file, messageId: row.id })))
    const recordings = database.prepare('SELECT attachment_id, stored_file FROM session_recordings WHERE session_id = ? ORDER BY rowid')
      .all(sessionId).flatMap(row => recordingFile(row) ?? [])
    return [...uploads, ...recordings]
  })()
}

/**
 * Lists metadata for inline user image attachments visible in the session's
 * current history without loading image BLOB bytes into memory.
 */
export function readSessionImageAttachments(sessionId: string): readonly HbsSessionImageAttachment[] {
  const database = getDb()
  return database.transaction(() => {
    if (!getSessionById(sessionId)) throw new Error('找不到此会话，原始附件未被修改。')
    const rows = queryImageCandidateRows(sessionId, 'user')
    const results: HbsSessionImageAttachment[] = []
    for (const row of rows) {
      const inspected = inspectMessageImageContentSlots(database, row)
      if (inspected.slots.length === 0) continue
      const historySequence = row.historySequence ?? 0
      for (const slot of inspected.slots) {
        const name = slot.name ?? `image-${slot.imageIndex + 1}`
        const attachmentMeta = readHbsHarnessCoreAttachmentMetadata(
          inspected.coreMetadata as JsonObject | undefined,
          slot.imageIndex,
          name,
        )
        results.push(Object.freeze({
          kind: 'image' as const,
          attachmentId: createHbsUserImageAttachmentId(row.id, slot.imageIndex),
          messageId: row.id,
          imageIndex: slot.imageIndex,
          contentIndex: slot.contentIndex,
          historySequence,
          name,
          mimeType: slot.mediaType,
          byteLength: slot.byteLength,
          ...(slot.width !== undefined ? { width: slot.width } : {}),
          ...(slot.height !== undefined ? { height: slot.height } : {}),
          ...(slot.digest !== undefined ? { sha256: `sha256:${slot.digest}` } : {}),
          ...(attachmentMeta.annotationIds ? { annotationIds: attachmentMeta.annotationIds } : {}),
        }))
      }
    }
    return results
  })()
}

/** Lists both retained file attachments and inline user image attachments in chronological order. */
export function readSessionAttachments(sessionId: string): readonly HbsSessionAttachmentEntry[] {
  const database = getDb()
  return database.transaction(() => {
    const files = readSessionFileAttachments(sessionId)
    const images = readSessionImageAttachments(sessionId)
    if (images.length === 0) {
      return files.map((file, index) => ({
        kind: 'file' as const,
        attachmentId: file.attachmentId,
        messageId: file.messageId,
        historySequence: index,
        orderInMessage: file.attachmentIndex,
        file,
      }))
    }
    const sequenceByMessageId = new Map<string, number>()
    for (const image of images) sequenceByMessageId.set(image.messageId, image.historySequence)
    const missingFileMessageIds = [...new Set(files.filter(file => file.messageId !== file.attachmentId && !sequenceByMessageId.has(file.messageId)).map(file => file.messageId))]
    if (missingFileMessageIds.length > 0) {
      const placeholders = missingFileMessageIds.map(() => '?').join(', ')
      const rows = database.prepare(`
        SELECT id, history_sequence AS historySequence FROM messages
        WHERE session_id = ? AND id IN (${placeholders})
      `).all(sessionId, ...missingFileMessageIds) as Array<{ id: string; historySequence: number | null }>
      for (const row of rows) sequenceByMessageId.set(row.id, row.historySequence ?? 0)
    }

    const byMessage = new Map<string, {
      sequence: number
      files: Array<HbsStoredUserFileAttachment & { messageId: string }>
      images: HbsSessionImageAttachment[]
    }>()
    const bucket = (messageId: string, sequence: number) => {
      let entry = byMessage.get(messageId)
      if (!entry) {
        entry = { sequence, files: [], images: [] }
        byMessage.set(messageId, entry)
      }
      return entry
    }
    // A recording has no user message row. Keep its stable insertion order after history.
    for (const file of files) bucket(file.messageId, sequenceByMessageId.get(file.messageId)
      ?? (file.messageId === file.attachmentId ? Number.MAX_SAFE_INTEGER : 0)).files.push(file)
    for (const image of images) bucket(image.messageId, image.historySequence).images.push(image)

    const ordered: HbsSessionAttachmentEntry[] = []
    const sortedBuckets = [...byMessage.values()].sort((left, right) => left.sequence - right.sequence)
    for (const group of sortedBuckets) {
      const combined: Array<
        | { kind: 'file'; file: HbsStoredUserFileAttachment & { messageId: string } }
        | { kind: 'image'; image: HbsSessionImageAttachment }
      > = group.images.map(image => ({ kind: 'image' as const, image }))
      for (const file of group.files) {
        const position = Math.max(0, Math.min(combined.length, file.attachmentIndex))
        combined.splice(position, 0, { kind: 'file' as const, file })
      }
      for (const [orderInMessage, item] of combined.entries()) {
        if (item.kind === 'file') {
          ordered.push({
            kind: 'file',
            attachmentId: item.file.attachmentId,
            messageId: item.file.messageId,
            historySequence: group.sequence,
            orderInMessage,
            file: item.file,
          })
        } else {
          ordered.push({
            kind: 'image',
            attachmentId: item.image.attachmentId,
            messageId: item.image.messageId,
            historySequence: group.sequence,
            orderInMessage,
            image: item.image,
          })
        }
      }
    }
    return ordered
  })()
}

export function hasSessionAttachments(sessionId: string): boolean {
  const database = getDb()
  return database.transaction(() => (
    readSessionFileAttachments(sessionId).length > 0 || readSessionImageAttachments(sessionId).length > 0
  ))()
}

/** Reads verified raw bytes for a single current-session inline user image attachment. */
export function readSessionImageAttachmentBytes(sessionId: string, source: string): HbsSessionImageAttachmentWithBytes {
  const attachmentId = parseChatAttachmentReadAddress(source).attachmentId
  if (!attachmentId) {
    throw new Error('当前会话中找不到此原始附件，请重新选择附件。')
  }
  const database = getDb()
  return database.transaction(() => {
    if (!getSessionById(sessionId)) throw new Error('找不到此会话，原始附件未被修改。')
    const rows = queryImageCandidateRows(sessionId, 'user')
    const legacyMatches = new Set<string>()
    for (const row of rows) {
      const inspected = inspectMessageImageContentSlots(database, row)
      if (inspected.slots.length === 0) continue
      for (const slot of inspected.slots) {
        const candidateId = createHbsUserImageAttachmentId(row.id, slot.imageIndex)
        if (candidateId !== attachmentId) {
          if (matchesLegacyPortableImageId(sessionId, row.id, slot.imageIndex, attachmentId)) legacyMatches.add(candidateId)
          continue
        }
        const bytes = readMessageImageContentBytes(database, row, slot.contentIndex)
        const name = slot.name ?? `image-${slot.imageIndex + 1}`
        const attachmentMeta = readHbsHarnessCoreAttachmentMetadata(
          inspected.coreMetadata as JsonObject | undefined,
          slot.imageIndex,
          name,
        )
        return Object.freeze({
          kind: 'image' as const,
          attachmentId: candidateId,
          messageId: row.id,
          imageIndex: slot.imageIndex,
          contentIndex: slot.contentIndex,
          historySequence: row.historySequence ?? 0,
          name,
          mimeType: slot.mediaType,
          byteLength: bytes.byteLength,
          ...(slot.width !== undefined ? { width: slot.width } : {}),
          ...(slot.height !== undefined ? { height: slot.height } : {}),
          ...(slot.digest !== undefined ? { sha256: `sha256:${slot.digest}` } : {}),
          ...(attachmentMeta.annotationIds ? { annotationIds: attachmentMeta.annotationIds } : {}),
          bytes,
        })
      }
    }
    if (legacyMatches.size === 1) {
      const [canonicalId] = legacyMatches
      return readSessionImageAttachmentBytes(sessionId, createChatAttachmentReadAddress(canonicalId))
    }
    throw new Error('当前会话中找不到此原始附件，请重新选择附件。')
  })()
}

/** Unified binary reader for both file attachments and inline user image attachments. */
export async function readSessionAttachmentBytes(
  sessionId: string,
  address: string,
): Promise<{
  readonly kind: 'file' | 'image'
  readonly attachmentId: string
  readonly messageId: string
  readonly name: string
  readonly mimeType: string
  readonly bytes: Buffer
}> {
  const attachmentId = parseChatAttachmentReadAddress(address).attachmentId
  if (!attachmentId) {
    throw new Error('当前会话中找不到此原始附件，请重新选择附件。')
  }
  if (attachmentId.startsWith('image-')) {
    const image = readSessionImageAttachmentBytes(sessionId, address)
    return {
      kind: 'image',
      attachmentId: image.attachmentId,
      messageId: image.messageId,
      name: image.name,
      mimeType: image.mimeType,
      bytes: image.bytes,
    }
  }
  const file = readSessionFileAttachment(sessionId, address)
  const bytes = await readChatAttachmentBytes(file)
  return {
    kind: 'file',
    attachmentId: file.attachmentId,
    messageId: file.messageId,
    name: file.name,
    mimeType: file.mimeType ?? 'application/octet-stream',
    bytes,
  }
}

function userFileAtIndex(row: DbMessage, index: number) {
  return readHbsUserFileAttachments(decodeHarnessMessageFromHbsDbMessage(row).metadata).find(file => file.attachmentIndex === index)
}

/** A single open preview may reuse the decoded inline file only after a fresh
 * history lookup returns the same user row and identical canonical envelope. */
export class SessionFileAttachmentCache {
  private last?: { sessionId: string; id: string; timestamp: number; metadata: string; index: number; file: HbsStoredUserFileAttachment }

  read(row: DbMessage, index: number) {
    const last = this.last
    if (last && row.role === 'user' && row.sessionId === last.sessionId && row.id === last.id && row.timestamp === last.timestamp
      && index === last.index && row.metadata === last.metadata) return last.file
    this.clear()
    const file = userFileAtIndex(row, index)
    if (file?.content && typeof row.metadata === 'string') {
      this.last = { sessionId: row.sessionId, id: row.id, timestamp: row.timestamp, metadata: row.metadata, index, file }
    }
    return file
  }

  clear() { this.last = undefined }
}

export function readSessionFileAttachment(sessionId: string, source: string | { messageId: string; attachmentIndex: number }, cache?: SessionFileAttachmentCache) {
  let file
  if (typeof source === 'string') {
    const id = parseChatAttachmentReadAddress(source).attachmentId
    file = readSessionFileAttachments(sessionId).find(file => id !== undefined && file.attachmentId === id)
  } else if (getSessionById(sessionId)) {
    const row = getMessagesByIds(sessionId, [source.messageId]).find(message => message.id === source.messageId && message.role === 'user')
    if (!row && source.attachmentIndex === 0 && source.messageId.startsWith('recording-')) {
      file = recordingFile(getDb().prepare('SELECT attachment_id, stored_file FROM session_recordings WHERE session_id = ? AND attachment_id = ?')
        .get(sessionId, source.messageId))
    }
    if (row) {
      const attachment = cache ? cache.read(row, source.attachmentIndex) : userFileAtIndex(row, source.attachmentIndex)
      if (attachment) file = { ...attachment, messageId: row.id }
    }
  }
  if (!file) {
    cache?.clear()
    throw new Error('当前会话中找不到此原始附件，请重新选择附件。')
  }
  return file
}
