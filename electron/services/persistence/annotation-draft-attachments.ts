// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES, type HbsAnnotationAttachmentDraft } from '@hongbaoshu/frontend-api/plugin'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import { readChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { DocumentAnnotationAttachment } from '@shared/documents/documentAnnotations'
import { discardUnpublishedChatStoredFile, retainChatStoredFile } from './chat-stored-file'
import { resolveAppStorageBaseDir } from './app-storage-paths'
import { retainSelectedChatFileAttachment } from '../workspace/files/chat-file-attachment'

interface DraftTarget { key: string; assertCurrent(): void }
interface Staging { descriptor: number; filename: string; written: number; finishing: boolean }
interface Pending { target: DraftTarget; meta: HbsAnnotationAttachmentDraft; staging?: Staging; stored?: ChatStoredFile }
export interface StagedAnnotationAttachment extends DocumentAnnotationAttachment { storedFile: ChatStoredFile }
async function discardStored(file: ChatStoredFile): Promise<void> {
  try { await discardUnpublishedChatStoredFile(file) } catch (error) { console.warn('[browser] Unpublished attachment cleanup failed:', error) }
}

/** Unsaved originals belong to the exact owning view and annotation target. */
export class AnnotationDraftAttachments {
  private readonly owners = new WeakMap<AbortSignal, Map<string, Pending>>()

  private records(signal: AbortSignal): Map<string, Pending> {
    signal.throwIfAborted()
    let records = this.owners.get(signal)
    if (!records) {
      records = new Map()
      this.owners.set(signal, records)
      const owned = records
      signal.addEventListener('abort', () => { for (const id of owned.keys()) this.remove(owned, id) }, { once: true })
    }
    return records
  }

  private closeStaging(staging: Staging): void {
    try { fs.closeSync(staging.descriptor) }
    finally { fs.rmSync(staging.filename, { force: true }) }
  }

  private remove(records: Map<string, Pending>, id: string): void {
    const item = records.get(id)
    if (!item) return
    records.delete(id)
    if (item.stored) void discardStored(item.stored)
    if (item.staging && !item.staging.finishing) {
      try { this.closeStaging(item.staging) } catch (error) { console.warn('[browser] Attachment staging cleanup failed:', error) }
    }
  }

  private item(records: Map<string, Pending>, id: string): Pending {
    const item = records.get(id)
    if (!item) throw new Error('browser_annotation_attachment_draft_not_found')
    try { item.target.assertCurrent() } catch (error) { this.remove(records, id); throw error }
    return item
  }

  async pick(signal: AbortSignal, target: DraftTarget, filenames: readonly string[]): Promise<{ drafts: HbsAnnotationAttachmentDraft[]; issues: string[] }> {
    const records = this.records(signal), drafts: HbsAnnotationAttachmentDraft[] = [], issues: string[] = []
    for (const filename of filenames) {
      target.assertCurrent()
      let original: ChatStoredFile | undefined
      try {
        const retained = await retainSelectedChatFileAttachment(filename)
        original = retained.storedFile
        if (!original) throw new Error('browser_annotation_attachment_original_unavailable')
        target.assertCurrent()
        const meta = attachmentMetadata(retained.name, retained.mimeType, original.byteLength)
        records.set(meta.id, { target, meta, stored: original })
        drafts.push(meta)
      } catch (error) {
        if (original) await discardStored(original)
        try { target.assertCurrent() } catch (stale) { for (const draft of drafts) this.remove(records, draft.id); throw stale }
        issues.push(`无法读取附件 ${path.basename(filename)}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { drafts, issues }
  }

  begin(signal: AbortSignal, target: DraftTarget, name: unknown, mimeType: unknown, byteLength: unknown): HbsAnnotationAttachmentDraft {
    const records = this.records(signal), meta = attachmentMetadata(name, mimeType, byteLength)
    target.assertCurrent()
    const root = path.join(resolveAppStorageBaseDir(), 'annotation-attachment-drafts')
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    if (!fs.lstatSync(root).isDirectory()) throw new Error('browser_annotation_attachment_storage_unavailable')
    const filename = path.join(root, meta.id)
    records.set(meta.id, { target, meta, staging: { filename, descriptor: fs.openSync(filename, 'wx+', 0o600), written: 0, finishing: false } })
    return meta
  }

  append(signal: AbortSignal, id: string, offset: unknown, bytes: unknown): void {
    const records = this.records(signal), item = this.item(records, id), staging = item.staging
    if (!staging || staging.finishing || offset !== staging.written || !(bytes instanceof ArrayBuffer) || bytes.byteLength === 0
      || bytes.byteLength > HBS_ANNOTATION_ATTACHMENT_CHUNK_BYTES || staging.written + bytes.byteLength > item.meta.byteLength) throw new Error('annotation_attachment_chunk_invalid')
    const chunk = new Uint8Array(bytes)
    try {
      let written = 0
      while (written < chunk.length) {
        const count = fs.writeSync(staging.descriptor, chunk, written, chunk.length - written, staging.written + written)
        if (!count) throw new Error('browser_annotation_attachment_write_failed')
        written += count
      }
      staging.written += written
    } catch (error) { this.remove(records, id); throw error }
  }

  async finish(signal: AbortSignal, id: string): Promise<HbsAnnotationAttachmentDraft> {
    const records = this.records(signal), item = this.item(records, id), staging = item.staging
    if (item.stored) return item.meta
    if (!staging || staging.finishing || staging.written !== item.meta.byteLength) throw new Error('browser_annotation_attachment_incomplete')
    staging.finishing = true
    let stored: ChatStoredFile | undefined
    try {
      stored = await retainChatStoredFile(staging.descriptor, item.meta.byteLength)
      if (this.item(records, id) !== item) throw new Error('browser_annotation_attachment_draft_not_found')
      item.stored = stored
      return item.meta
    } catch (error) {
      if (stored) await discardStored(stored)
      records.delete(id)
      throw error
    } finally {
      item.staging = undefined
      try { this.closeStaging(staging) } catch (error) { console.warn('[browser] Attachment staging cleanup failed:', error) }
    }
  }

  prepare(signal: AbortSignal, target: DraftTarget, ids: readonly string[]): StagedAnnotationAttachment[] {
    const records = this.records(signal)
    return [...new Set(ids)].map(id => {
      const draft = this.item(records, id)
      if (!draft.stored || draft.target.key !== target.key) throw new Error('browser_annotation_attachment_draft_not_owned')
      return { ...draft.meta, blobId: draft.stored.sha256.slice('sha256:'.length), storedFile: draft.stored }
    })
  }

  committed(signal: AbortSignal, ids: readonly string[]): void {
    const records = this.owners.get(signal)
    for (const id of ids) records?.delete(id)
  }

  discard(signal: AbortSignal, id: string): void {
    const records = this.owners.get(signal)
    if (records) this.remove(records, id)
  }
}

function attachmentMetadata(name: unknown, mimeType: unknown, byteLength: unknown): HbsAnnotationAttachmentDraft {
  if (typeof name !== 'string' || !name.trim() || /[\u0000-\u001f]/u.test(name) || typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0
    || mimeType !== undefined && (typeof mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/u.test(mimeType))) throw new Error('browser_annotation_attachment_invalid')
  return { id: randomUUID(), name, byteLength, type: mimeType?.startsWith('image/') ? 'image' : 'file', ...(mimeType ? { mimeType } : {}) }
}

/** Legacy callers may submit local inline bytes. Model admission is separate. */
export function readInlineAnnotationAttachment(value: unknown): ChatUserTurnDraftAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('annotation_attachment_invalid')
  const { name, type, mimeType, content, storedFile, source: rawSource } = value as Record<string, unknown>
  if (type !== 'image' && type !== 'file' || typeof name !== 'string' || !name.trim() || /[\u0000-\u001f]/u.test(name)
    || mimeType !== undefined && mimeType !== '' && (typeof mimeType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/u.test(mimeType))
    || typeof content !== 'string' || content.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(content)
    || (content.indexOf('=') >= 0 && !/^={1,2}$/u.test(content.slice(content.indexOf('=')))) || storedFile !== undefined) throw new Error('annotation_attachment_invalid')
  const source = rawSource === undefined ? undefined : readChatAttachmentSource(rawSource)
  if (rawSource !== undefined && !source) throw new Error('annotation_attachment_invalid')
  return { type, name, content, ...(mimeType ? { mimeType } : {}), ...(source ? { source } : {}) }
}
