// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { constants as bufferLimits } from 'node:buffer'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { BrowserAnnotationMutation, BrowserAnnotationRecord, BrowserReviewCapture } from '@shared/browser/browserReview'
import { readChatReferenceSource, isChatWebReferenceSource } from '@shared/chat/chatReferenceSource'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { DocumentAnnotationAttachment } from '@shared/documents/documentAnnotations'
import { readChatStoredFile, type ChatStoredFile } from '@shared/chat/chatStoredFile'
import { discardUnpublishedChatStoredFile, openChatStoredFile, retainChatStoredFile, verifyChatStoredFile } from '../persistence/chat-stored-file'

export interface StoredBrowserAnnotationAttachment extends DocumentAnnotationAttachment { storedFile?: ChatStoredFile }
interface StoredAnnotation extends BrowserAnnotationRecord {
  pageKey?: string
  attachments?: StoredBrowserAnnotationAttachment[]
  replies?: (NonNullable<BrowserAnnotationRecord['replies']>[number] & { attachments?: StoredBrowserAnnotationAttachment[] })[]
}
interface Manifest { version: 1; annotations: unknown[]; [key: string]: unknown }
export function browserReviewPageKey(url: string): string { return createHash('sha256').update(url).digest('hex') }
function storedPageKey(annotation: StoredAnnotation) { return annotation.pageKey ?? browserReviewPageKey(annotation.source.url) }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function validAttachments(value: unknown): boolean {
  return value === undefined || Array.isArray(value) && value.every((item) => {
    if (!record(item) || typeof item.id !== 'string' || typeof item.blobId !== 'string' || !/^[a-f0-9]{64}$/u.test(item.blobId)
      || item.type !== 'image' && item.type !== 'file' || typeof item.name !== 'string' || !Number.isSafeInteger(item.byteLength) || Number(item.byteLength) < 0) return false
    if (item.storedFile === undefined) return true
    const original = readChatStoredFile(item.storedFile)
    return Boolean(original && original.byteLength === item.byteLength && original.sha256 === `sha256:${item.blobId}`)
  })
}
function validAnnotation(value: unknown): value is StoredAnnotation {
  if (!record(value) || !['id', 'documentPath', 'quote', 'note', 'createdAt', 'updatedAt'].every((key) => typeof value[key] === 'string')) return false
  const source = readChatReferenceSource(value.source)
  return isChatWebReferenceSource(source) && (value.pageKey === undefined || typeof value.pageKey === 'string' && /^[a-f0-9]{64}$/u.test(value.pageKey)) && validAttachments(value.attachments)
    && (value.replies === undefined || Array.isArray(value.replies) && value.replies.every((reply) => record(reply) && typeof reply.id === 'string' && typeof reply.note === 'string' && typeof reply.createdAt === 'string' && validAttachments(reply.attachments)))
    && (value.resolved === undefined || typeof value.resolved === 'boolean')
}

function publicAttachment({ storedFile: _storedFile, ...attachment }: StoredBrowserAnnotationAttachment): DocumentAnnotationAttachment { return attachment }
const identity = (stats: fs.BigIntStats) => [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.size].join(':')
async function destinationVersion(filename: string): Promise<string | null> {
  try {
    const stats = await fs.promises.lstat(filename, { bigint: true })
    if (!stats.isFile() || stats.nlink !== 1n) throw new Error('browser_attachment_save_target_invalid')
    return identity(stats)
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

/** Local review records survive tabs and restarts; page URLs never determine filesystem paths. */
export class BrowserAnnotationStore {
  constructor(private readonly directory: string) {}
  private read(): { manifest: Manifest; rows: ReadonlyMap<string, { index: number; value: StoredAnnotation }> } {
    let value: unknown
    try { value = JSON.parse(fs.readFileSync(path.join(this.directory, 'annotations.json'), 'utf8')) as unknown }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { manifest: { version: 1, annotations: [] }, rows: new Map() }; throw error }
    if (!record(value) || value.version !== 1 || !Array.isArray(value.annotations)) throw new Error('browser_annotations_format_unsupported')
    const manifest = value as Manifest
    const claims = new Map<string, number>()
    for (const row of manifest.annotations) if (record(row) && typeof row.id === 'string') claims.set(row.id, (claims.get(row.id) ?? 0) + 1)
    const rows = new Map<string, { index: number; value: StoredAnnotation }>()
    manifest.annotations.forEach((row, index) => {
      if (validAnnotation(row) && claims.get(row.id) === 1) rows.set(row.id, { index, value: row })
    })
    return { manifest, rows }
  }
  private write(manifest: Manifest): void {
    fs.mkdirSync(this.directory, { recursive: true })
    const temporary = path.join(this.directory, `annotations-${randomUUID()}.tmp`)
    try {
      const descriptor = fs.openSync(temporary, 'wx')
      try { fs.writeFileSync(descriptor, `${JSON.stringify(manifest, null, 2)}\n`); fs.fsyncSync(descriptor) } finally { fs.closeSync(descriptor) }
      fs.renameSync(temporary, path.join(this.directory, 'annotations.json'))
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  }
  list(pageKey: string | null): BrowserAnnotationRecord[] { return this.snapshot(pageKey).annotations }
  snapshot(pageKey: string | null): { annotations: BrowserAnnotationRecord[]; issue?: string } {
    if (!pageKey) return { annotations: [] }
    const { manifest, rows } = this.read()
    const annotations = [...rows.values()].map(row => row.value).filter(entry => storedPageKey(entry) === pageKey).map(({ pageKey: _pageKey, ...entry }) => ({ ...entry,
      ...(entry.attachments ? { attachments: entry.attachments.map(publicAttachment) } : {}),
      ...(entry.replies ? { replies: entry.replies.map(reply => ({ ...reply, ...(reply.attachments ? { attachments: reply.attachments.map(publicAttachment) } : {}) })) } : {}),
    }))
    return { annotations, ...(rows.size !== manifest.annotations.length ? { issue: '部分网页批注无法读取，原始记录已保留。' } : {}) }
  }
  get(id: string): StoredAnnotation | undefined { return this.read().rows.get(id)?.value }
  matches(id: string, pageKey: string): boolean { const annotation = this.get(id); return Boolean(annotation && storedPageKey(annotation) === pageKey) }
  private retain(attachments: readonly ChatUserTurnDraftAttachment[]): DocumentAnnotationAttachment[] {
    if (!attachments.length) return []
    const directory = path.join(this.directory, 'attachments')
    fs.mkdirSync(directory, { recursive: true })
    return attachments.map((attachment) => {
      const bytes = Buffer.from(attachment.content, 'base64')
      const blobId = createHash('sha256').update(bytes).digest('hex')
      const filename = path.join(directory, `${blobId}.blob`)
      try { fs.writeFileSync(filename, bytes, { flag: 'wx' }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      return { id: randomUUID(), blobId, type: attachment.type, name: attachment.name, byteLength: bytes.length,
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}) }
    })
  }
  attachmentInfo(annotationId: string, attachmentId: string): StoredBrowserAnnotationAttachment {
    const annotation = this.get(annotationId)
    const attachment = [...(annotation?.attachments ?? []), ...(annotation?.replies ?? []).flatMap((reply) => reply.attachments ?? [])].find((item) => item.id === attachmentId)
    if (!attachment) throw new Error('browser_annotation_attachment_not_found')
    return attachment
  }
  private async openAttachment(attachment: StoredBrowserAnnotationAttachment) {
    if (attachment.storedFile) return openChatStoredFile(attachment.storedFile)
    const filename = path.join(this.directory, 'attachments', `${attachment.blobId}.blob`)
    const handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const initial = await handle.stat({ bigint: true })
      if (!initial.isFile() || initial.nlink !== 1n || initial.size !== BigInt(attachment.byteLength)) throw new Error('browser_annotation_attachment_changed')
      const verify = async () => {
        if (identity(await handle.stat({ bigint: true })) !== identity(initial) || identity(await fs.promises.lstat(filename, { bigint: true })) !== identity(initial)) throw new Error('browser_annotation_attachment_changed')
      }
      await verify()
      return { handle, verify }
    } catch (error) { await handle.close(); throw error }
  }
  async attachment(annotationId: string, attachmentId: string, options: { retainOriginal?: boolean; signal?: AbortSignal } = {}): Promise<ChatUserTurnDraftAttachment> {
    options.signal?.throwIfAborted()
    const attachment = this.attachmentInfo(annotationId, attachmentId)
    const metadata = { name: attachment.name, ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}) }
    if (options.retainOriginal) {
      if (attachment.storedFile) {
        verifyChatStoredFile(attachment.storedFile)
        return { ...metadata, type: 'file', content: '', storedFile: attachment.storedFile }
      }
      const { handle, verify } = await this.openAttachment(attachment)
      let storedFile: ChatStoredFile | undefined
      try {
        storedFile = await retainChatStoredFile(handle.fd, attachment.byteLength, options.signal)
        await verify()
        options.signal?.throwIfAborted()
        if (storedFile.sha256 !== `sha256:${attachment.blobId}` || this.attachmentInfo(annotationId, attachmentId).blobId !== attachment.blobId) throw new Error('browser_annotation_attachment_changed')
        return { ...metadata, type: 'file', content: '', storedFile }
      } catch (error) {
        if (storedFile) await discardUnpublishedChatStoredFile(storedFile).catch(() => {})
        throw error
      } finally { await handle.close() }
    }
    if (Math.ceil(attachment.byteLength / 3) * 4 > bufferLimits.MAX_STRING_LENGTH) throw new Error('附件超过运行时单个字符串的表示范围，可另存原文件。')
    const { handle, verify } = await this.openAttachment(attachment)
    try {
      const bytes = Buffer.alloc(attachment.byteLength)
      let offset = 0
      while (offset < bytes.length) {
        options.signal?.throwIfAborted()
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('browser_annotation_attachment_changed')
        offset += bytesRead
      }
      await verify()
      options.signal?.throwIfAborted()
      if (bytes.length !== attachment.byteLength || createHash('sha256').update(bytes).digest('hex') !== attachment.blobId) throw new Error('browser_annotation_attachment_changed')
      return { ...metadata, type: attachment.type, content: bytes.toString('base64') }
    } finally { await handle.close() }
  }
  async saveAttachment(annotationId: string, attachmentId: string, filename: string, assertCurrent: () => void, signal: AbortSignal): Promise<{ path: string }> {
    const attachment = this.attachmentInfo(annotationId, attachmentId)
    const before = await destinationVersion(filename)
    const temporary = path.join(path.dirname(filename), `.hbs-annotation-${randomUUID()}.tmp`)
    const { handle, verify } = await this.openAttachment(attachment)
    let ownsTemporary = false
    try {
      const digest = createHash('sha256')
      let copied = 0
      const output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true })
      output.once('open', () => { ownsTemporary = true })
      await pipeline(handle.createReadStream({ autoClose: false }), new Transform({ transform(bytes: Buffer, _encoding, callback) {
        copied += bytes.length
        if (copied > attachment.byteLength) { callback(new Error('browser_annotation_attachment_changed')); return }
        digest.update(bytes); callback(null, bytes)
      } }), output, { signal })
      await verify()
      if (copied !== attachment.byteLength || digest.digest('hex') !== attachment.blobId || this.attachmentInfo(annotationId, attachmentId).blobId !== attachment.blobId) throw new Error('browser_annotation_attachment_changed')
      assertCurrent()
      if (await destinationVersion(filename) !== before) throw new Error('browser_attachment_save_target_changed')
      assertCurrent()
      await fs.promises.rename(temporary, filename)
      return { path: filename }
    } finally {
      try { await handle.close() }
      finally { if (ownsTemporary) await fs.promises.unlink(temporary).catch(() => {}) }
    }
  }
  mutate(pageKey: string, mutation: BrowserAnnotationMutation, capture?: BrowserReviewCapture, retained: readonly StoredBrowserAnnotationAttachment[] = []): string | null {
    const { manifest, rows } = this.read()
    const now = new Date().toISOString()
    let changed: StoredAnnotation
    for (const attachment of retained) {
      if (!attachment.storedFile) throw new Error('browser_annotation_attachment_invalid')
      verifyChatStoredFile(attachment.storedFile)
    }
    if (mutation.action === 'create') {
      if (!capture || capture.id !== mutation.captureId) throw new Error('browser_capture_not_found')
      changed = { id: randomUUID(), pageKey, documentPath: capture.source.url, documentTitle: capture.source.title, source: capture.source, quote: capture.text,
        ...(capture.element ? { element: capture.element } : {}), note: mutation.note, agentMode: 'on-demand', visibility: 'visible', createdAt: now, updatedAt: now,
        attachments: [...this.retain([...(capture.screenshot ? [capture.screenshot] : []), ...(mutation.attachments ?? [])]), ...retained] }
      manifest.annotations.push(changed)
    } else {
      const row = rows.get(mutation.annotationId)
      if (!row || storedPageKey(row.value) !== pageKey) throw new Error('browser_annotation_not_found')
      const { index, value: current } = row
      if (mutation.action === 'delete') { manifest.annotations.splice(index, 1); this.write(manifest); return null }
      changed = { ...current, updatedAt: now }
      if (mutation.action === 'resolve') changed.resolved = mutation.resolved
      else if (mutation.action === 'reply') changed.replies = [...(current.replies ?? []), { id: randomUUID(), note: mutation.note, createdAt: now, attachments: [...this.retain(mutation.attachments ?? []), ...retained] }]
      else { changed.note = mutation.note; changed.attachments = [...(current.attachments ?? []).filter((item) => !mutation.removeAttachmentIds?.includes(item.id)), ...this.retain(mutation.attachments ?? []), ...retained] }
      manifest.annotations[index] = changed
    }
    this.write(manifest)
    return changed.id
  }
}
