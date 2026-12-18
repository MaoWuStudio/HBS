// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { isJsonObject } from '@hongbaoshu/harness-core'
import { createChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import type { DbMessage } from './app-database'
import { createHbsUserImageAttachmentId, HBS_USER_FILE_ATTACHMENTS_METADATA_KEY, readHbsUserFileAttachments } from './hbs-user-file-attachments'
import { inspectMessageImageContentSlots, readMessageImageContentBytes } from './session-message-reader'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './hbs-harness-message-codec'

export interface ApprovalReviewImage {
  readonly path: string
  readonly name: string
  readonly sha256: string
}

export type ApprovalReviewMessageRow = DbMessage & { readonly reviewImages?: readonly ApprovalReviewImage[] }

/** The caller supplies the canonical row, hydrated with imageRead=text inside its read transaction. */
export function reviewImagesForUserRow(db: Database.Database, row: DbMessage): readonly ApprovalReviewImage[] {
  if (row.role !== 'user' || !row.metadata) return []
  const { slots } = inspectMessageImageContentSlots(db, row)
  const images = slots.map(slot => ({
    path: createChatAttachmentReadAddress(createHbsUserImageAttachmentId(row.id, slot.imageIndex)),
    name: slot.name ?? `image-${slot.imageIndex + 1}`,
    sha256: slot.digest ?? createHash('sha256').update(readMessageImageContentBytes(db, row, slot.contentIndex)).digest('hex'),
  }))
  if (row.metadata.includes(HBS_USER_FILE_ATTACHMENTS_METADATA_KEY)) {
    const stored: unknown = JSON.parse(row.metadata)
    const core = isJsonObject(stored) ? stored[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY] : undefined
    const metadata = isJsonObject(core) && isJsonObject(core.metadata) ? core.metadata : undefined
    for (const file of readHbsUserFileAttachments(metadata)) {
      if (!file.mimeType?.toLowerCase().startsWith('image/')) continue
      images.push({ path: createChatAttachmentReadAddress(file.attachmentId), name: file.name,
        sha256: file.storedFile?.sha256.slice('sha256:'.length) ?? createHash('sha256').update(file.content, 'base64').digest('hex') })
    }
  }
  return Object.freeze(images.map(image => Object.freeze(image)))
}
