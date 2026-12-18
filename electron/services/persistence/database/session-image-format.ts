// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
export type ImageFields = { metadata?: string | null; attachments?: string | null }
export type ImageSlot = ['content' | 'attachments', number, string]
export type Owner = readonly [sessionOrRolloutId: string, messageIdOrEntryOrdinal: string | number]
export const MANIFEST = 'hbsStoredImageSlotsV1'

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function ownerTable([, key]: Owner) {
  return typeof key === 'number' ? 'history_image_refs' : 'message_image_refs'
}

export function parseJson(text: string | null | undefined): unknown {
  if (!text) return undefined
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

export function coreContent(metadata: unknown): unknown[] | undefined {
  if (!record(metadata) || !record(metadata.harnessCoreMessageV1)) return
  const envelope = metadata.harnessCoreMessageV1
  return envelope.schemaVersion === 1 && Array.isArray(envelope.content) ? envelope.content : undefined
}

export function imageSlot(value: unknown, kind: ImageSlot[0]) {
  if (!record(value) || value.type !== 'image') return
  if (kind === 'attachments') return { object: value, key: 'content' }
  if (record(value.source) && value.source.type === 'base64') return { object: value.source, key: 'data' }
}
