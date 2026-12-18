// SPDX-License-Identifier: MPL-2.0
import type { JsonObject } from '@hongbaoshu/harness-core'
import { createChatAttachmentReadAddress, parseChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { readChatAttachmentBytes } from '../chat-stored-file'
import { getDb, getMessagesByIds, getSessionById, type DbMessage } from './app-database'
import { readHbsHarnessCoreAttachmentMetadata } from './hbs-harness-core-presentation'
import { decodeHarnessMessageFromHbsDbMessage, HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './hbs-harness-message-codec'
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

interface RawUserImageCandidateRow {
  readonly id: string
  readonly sessionId: string
  readonly role: string
  readonly content: string
  readonly historySequence: number | null
  readonly metadata: string | null
  readonly attachments: string | null
  readonly segments: string | null
  readonly thinking: string | null
  readonly toolCalls: string | null
}

function queryUserImageCandidateRows(sessionId: string): RawUserImageCandidateRow[] {
  const database = getDb()
  const inherited = `$.${INHERITED_PLAIN_MESSAGE_METADATA_KEY}`
  return database.prepare(`
    SELECT
      m.id,
      m.session_id AS sessionId,
      m.role,
      m.content,
      m.history_sequence AS historySequence,
      m.metadata,
      m.attachments,
      m.segments,
      m.thinking,
      m.tool_calls AS toolCalls
    FROM messages m
    WHERE m.session_id = ? AND m.role = 'user' AND (
      m.metadata IS NULL
      OR NOT json_valid(m.metadata)
      OR json_type(m.metadata, '$.hbsStoredImageSlotsV1') = 'array'
      OR m.metadata LIKE '%"type":"image"%'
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
            )
        )
      )
    )
    ORDER BY m.history_sequence ASC, m.rowid ASC
  `).all(sessionId) as RawUserImageCandidateRow[]
}

/** Read only the canonical originals visible in the session's current history. */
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
    return getMessagesByIds(sessionId, candidates).flatMap(row =>
      readHbsUserFileAttachments(decodeHarnessMessageFromHbsDbMessage(row).metadata).map(file => ({ ...file, messageId: row.id })))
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
    const rows = queryUserImageCandidateRows(sessionId)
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
    const missingFileMessageIds = [...new Set(files.map(file => file.messageId).filter(id => !sequenceByMessageId.has(id)))]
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
    for (const file of files) bucket(file.messageId, sequenceByMessageId.get(file.messageId) ?? 0).files.push(file)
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
    const rows = queryUserImageCandidateRows(sessionId)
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
