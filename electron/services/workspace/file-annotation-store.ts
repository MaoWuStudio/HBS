// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { constants as bufferLimits } from 'node:buffer'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { FileAnnotationMutation, FileAnnotationMutationResult, FileAnnotationSnapshot, FileAnnotationSummary } from '@shared/workspace/fileAnnotations'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import type { DocumentAnnotationAttachment, DocumentAnnotationRecord } from '@shared/documents/documentAnnotations'
import { readChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { withCheckedHostReadableFile, withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { writeHostAuthorizedFileFromDescriptor } from '../sandbox/filesystem/host-authorized-file-mutation'
import { discardUnpublishedChatStoredFile, openChatStoredFile, retainChatStoredFile } from '../persistence/chat-stored-file'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'
import type { StagedAnnotationAttachment } from '../persistence/annotation-draft-attachments'
import type { HostAuthorizedPathIdentity, WorkspaceFilesystemAuthorityPort } from './files/workspace-filesystem-authority-port'
import { ensureWorkspaceSidecarDirectorySync, resolveWorkspaceSidecarMutationPath, resolveWorkspaceSidecarReadPath, revalidateWorkspaceSidecarMutationPath } from './sidecars/workspace-sidecar-authority'

const ATTACHMENT_POOL = '.hongbaoshu/annotation-attachments'
const blobPath = (blobId: string) => `${ATTACHMENT_POOL}/${blobId}.blob`
// A page bounds transport work, never the number or size of a user's annotations.
const LIST_PAGE_SIZE = 100
const PREVIEW_CHARACTERS = 240
const HASH = /^[a-f0-9]{64}$/u
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu
interface AnnotationIndex { version: 1; id: string; documentPath: string; bodyHash: string; summary: FileAnnotationSummary; [key: string]: unknown }
interface AnnotationBody { version: 1; annotation: DocumentAnnotationRecord; [key: string]: unknown }
interface ReadIndex { index: AnnotationIndex; identity: HostAuthorizedPathIdentity }

function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function textField(value: unknown): value is string { return typeof value === 'string' }
function pathKey(relativePath: string): string {
  const normalized = path.posix.normalize(relativePath.replace(/\\/gu, '/'))
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.isAbsolute(normalized)) throw new Error('file_annotation_path_invalid')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}
function directoryFor(relativePath: string): string { return `.hongbaoshu/file-annotations/${createHash('sha256').update(pathKey(relativePath)).digest('hex')}` }
function annotationId(value: string): string { if (!UUID.test(value)) throw new Error('file_annotation_id_invalid'); return value.toLowerCase() }
function indexPath(relativePath: string, id: string): string { return `${directoryFor(relativePath)}/threads/${annotationId(id)}.json` }
function bodyPath(relativePath: string, hash: string): string { if (!HASH.test(hash)) throw new Error('file_annotation_body_invalid'); return `${directoryFor(relativePath)}/records/${hash}.json` }
function identityKey(value: HostAuthorizedPathIdentity): string { return JSON.stringify([value.deviceId, value.fileId, value.birthtimeNs, value.modifiedAtNs, value.byteLength, value.linkCount, value.kind, value.mode ?? null]) }

function readJson(workspacePath: string, relativePath: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort, expectedIdentity?: HostAuthorizedPathIdentity): { value: unknown; identity: HostAuthorizedPathIdentity; bytes: Buffer } | null {
  const target = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath, context })
  if (!target.identity.exists) {
    if (expectedIdentity) throw new Error('file_annotations_cursor_stale')
    return null
  }
  const identity = authority.captureHostReadableFileIdentity({ context, target: target.resolved })
  if (expectedIdentity && identityKey(identity) !== identityKey(expectedIdentity)) throw new Error('file_annotations_cursor_stale')
  const byteLength = Number(identity.byteLength)
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > bufferLimits.MAX_LENGTH) throw new Error('file_annotation_read_resource_unavailable')
  const bytes = authority.readHostReadableFile({ context, target: target.resolved, expectedIdentity: identity, maxBytes: Math.max(1, byteLength) })
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown } catch { throw new Error('file_annotation_json_invalid') }
  return { value, identity, bytes }
}
function validSelection(value: unknown): boolean {
  return value === undefined || record(value) && Number.isSafeInteger(value.startLine) && Number.isSafeInteger(value.endLine) && Number(value.startLine) > 0 && Number(value.endLine) >= Number(value.startLine)
}
function validAttachments(value: unknown): boolean {
  return value === undefined || Array.isArray(value) && value.every((item) => record(item) && textField(item.id) && UUID.test(item.id) && textField(item.blobId) && HASH.test(item.blobId)
    && (item.type === 'image' || item.type === 'file') && textField(item.name) && (item.mimeType === undefined || textField(item.mimeType))
    && Number.isSafeInteger(item.byteLength) && Number(item.byteLength) >= 0 && (item.source === undefined || readChatAttachmentSource(item.source) !== null))
}
function validSummary(value: unknown, id: string): value is FileAnnotationSummary {
  return record(value) && value.id === id && ['quotePreview', 'notePreview', 'createdAt', 'updatedAt'].every((key) => textField(value[key]))
    && (value.sourceLabelPreview === undefined || textField(value.sourceLabelPreview)) && validSelection(value.selection) && typeof value.resolved === 'boolean'
    && Number.isSafeInteger(value.attachmentCount) && Number(value.attachmentCount) >= 0 && Number.isSafeInteger(value.replyCount) && Number(value.replyCount) >= 0
}
function readIndex(workspacePath: string, relativePath: string, id: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort, expectedIdentity?: HostAuthorizedPathIdentity): ReadIndex {
  const loaded = readJson(workspacePath, indexPath(relativePath, id), context, authority, expectedIdentity)
  if (!loaded) throw new Error('file_annotation_not_found')
  const value = loaded.value
  if (!record(value) || value.version !== 1 || value.id !== annotationId(id) || !textField(value.documentPath) || pathKey(value.documentPath) !== pathKey(relativePath)
    || !textField(value.bodyHash) || !HASH.test(value.bodyHash) || !validSummary(value.summary, value.id)) throw new Error('file_annotation_index_unsupported')
  return { index: value as unknown as AnnotationIndex, identity: loaded.identity }
}
function readBody(workspacePath: string, relativePath: string, index: AnnotationIndex, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): AnnotationBody {
  const loaded = readJson(workspacePath, bodyPath(relativePath, index.bodyHash), context, authority)
  if (!loaded || createHash('sha256').update(loaded.bytes).digest('hex') !== index.bodyHash) throw new Error('file_annotation_body_changed')
  const value = loaded.value
  if (!record(value) || value.version !== 1 || !record(value.annotation)) throw new Error('file_annotation_body_unsupported')
  const entry = value.annotation
  if (entry.id !== index.id || !textField(entry.documentPath) || pathKey(entry.documentPath) !== pathKey(relativePath)
    || !['quote', 'note', 'createdAt', 'updatedAt'].every((key) => textField(entry[key])) || entry.documentTitle !== undefined && !textField(entry.documentTitle)
    || entry.sourceLabel !== undefined && !textField(entry.sourceLabel) || !['hint', 'quote', 'on-demand'].includes(String(entry.agentMode))
    || !['visible', 'agent-only'].includes(String(entry.visibility)) || !validSelection(entry.selection) || !validAttachments(entry.attachments)
    || entry.resolved !== undefined && typeof entry.resolved !== 'boolean'
    || entry.replies !== undefined && (!Array.isArray(entry.replies) || !entry.replies.every((reply) => record(reply) && textField(reply.id) && UUID.test(reply.id) && textField(reply.note) && textField(reply.createdAt) && validAttachments(reply.attachments)))) throw new Error('file_annotation_body_unsupported')
  return value as unknown as AnnotationBody
}
function preview(value: string): string { const prefix = value.slice(0, PREVIEW_CHARACTERS); return /[\uD800-\uDBFF]$/u.test(prefix) ? prefix.slice(0, -1) : prefix }
function summary(annotation: DocumentAnnotationRecord): FileAnnotationSummary {
  return { id: annotation.id, quotePreview: preview(annotation.quote), notePreview: preview(annotation.note),
    ...(annotation.sourceLabel !== undefined ? { sourceLabelPreview: preview(annotation.sourceLabel) } : {}), ...(annotation.selection ? { selection: annotation.selection } : {}),
    createdAt: annotation.createdAt, updatedAt: annotation.updatedAt, resolved: annotation.resolved === true,
    attachmentCount: (annotation.attachments?.length ?? 0) + (annotation.replies ?? []).reduce((count, reply) => count + (reply.attachments?.length ?? 0), 0), replyCount: annotation.replies?.length ?? 0 }
}

function writeNewFile(workspacePath: string, relativePath: string, content: Buffer, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): HostAuthorizedPathIdentity {
  const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath, context })
  const committed = authority.writeHostAuthorizedFile({ context, target: target.resolved, expectedIdentity: null, newFileModePolicy: 'private', content }).committedIdentity
  const fresh = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath, context })
  revalidateWorkspaceSidecarMutationPath(fresh)
  const descriptor = fs.openSync(fresh.resolved.absolutePath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const stats = fs.fstatSync(descriptor, { bigint: true })
    if (stats.dev.toString() !== committed.deviceId || stats.ino.toString() !== committed.fileId || stats.birthtimeNs.toString() !== committed.birthtimeNs || stats.mtimeNs.toString() !== committed.modifiedAtNs || stats.size.toString() !== committed.byteLength || stats.nlink !== 1n) throw new Error('file_annotation_write_changed')
    fs.fsyncSync(descriptor)
  } finally { fs.closeSync(descriptor) }
  revalidateWorkspaceSidecarMutationPath(fresh)
  return committed
}

/** Immutable originals are durable before the small index pointer is atomically replaced. */
function persist(workspacePath: string, relativePath: string, body: AnnotationBody, previous: ReadIndex | null, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): void {
  const base = directoryFor(relativePath)
  for (const part of ['threads', 'records', 'pending']) ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: `${base}/${part}`, context })
  const bodyBytes = Buffer.from(`${JSON.stringify(body)}\n`)
  const bodyHash = createHash('sha256').update(bodyBytes).digest('hex')
  const destination = bodyPath(relativePath, bodyHash)
  const existing = readJson(workspacePath, destination, context, authority)
  if (existing && !existing.bytes.equals(bodyBytes)) throw new Error('file_annotation_body_changed')
  if (!existing) writeNewFile(workspacePath, destination, bodyBytes, context, authority)
  const nextIndex: AnnotationIndex = { ...previous?.index, version: 1, id: body.annotation.id, documentPath: body.annotation.documentPath, bodyHash, summary: { ...previous?.index.summary, ...summary(body.annotation) } }
  const pendingPath = `${base}/pending/${randomUUID()}.json`
  const pendingIdentity = writeNewFile(workspacePath, pendingPath, Buffer.from(`${JSON.stringify(nextIndex)}\n`), context, authority)
  let installed = false
  try {
    const pending = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: pendingPath, context })
    const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: indexPath(relativePath, body.annotation.id), context })
    if (target.identity.exists !== Boolean(previous)) throw new Error('file_annotation_changed')
    if (previous && identityKey(authority.captureHostAuthorizedPathIdentity({ context, target: target.resolved })) !== identityKey(previous.identity)) throw new Error('file_annotation_changed')
    if (identityKey(authority.captureHostAuthorizedPathIdentity({ context, target: pending.resolved })) !== identityKey(pendingIdentity)) throw new Error('file_annotation_write_changed')
    revalidateWorkspaceSidecarMutationPath(pending)
    revalidateWorkspaceSidecarMutationPath(target)
    fs.renameSync(pending.resolved.absolutePath, target.resolved.absolutePath)
    installed = true
  } finally {
    if (!installed) {
      try { const pending = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: pendingPath, context }); authority.removeHostAuthorizedPath({ context, target: pending.resolved, expectedIdentity: pendingIdentity }) } catch { /* An unconfirmed temporary stays separate from the authoritative index. */ }
    }
  }
}

export function readAnnotationAttachmentBlob(workspacePath: string, attachment: DocumentAnnotationAttachment, context: ToolExecutionContext): Buffer {
  if (!HASH.test(attachment.blobId)) throw new Error('annotation_attachment_invalid')
  const target = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath: blobPath(attachment.blobId), context })
  return withCheckedHostReadableFile({ context, target: target.resolved, read: ({ descriptor, stats }) => {
    if (stats.size !== attachment.byteLength) throw new Error('annotation_attachment_size_mismatch')
    if (Math.ceil(stats.size / 3) * 4 > bufferLimits.MAX_STRING_LENGTH) throw new Error('附件超过运行时单个字符串的表示范围，可另存原件。')
    const bytes = Buffer.alloc(stats.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset)
      if (!count) throw new Error('annotation_attachment_changed')
      offset += count
    }
    if (createHash('sha256').update(bytes).digest('hex') !== attachment.blobId) throw new Error('annotation_attachment_changed')
    return bytes
  } })
}

export function retainAnnotationAttachments(workspacePath: string, attachments: readonly ChatUserTurnDraftAttachment[], context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): DocumentAnnotationAttachment[] {
  if (attachments.length === 0) return []
  ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: ATTACHMENT_POOL, context })
  return attachments.map((attachment) => {
    const bytes = Buffer.from(attachment.content, 'base64')
    const blobId = createHash('sha256').update(bytes).digest('hex')
    const record: DocumentAnnotationAttachment = { id: randomUUID(), blobId, type: attachment.type, name: attachment.name, byteLength: bytes.length,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}) }
    const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: blobPath(blobId), context })
    if (target.identity.exists) readAnnotationAttachmentBlob(workspacePath, record, context)
    else authority.writeHostAuthorizedFile({ context, target: target.resolved, expectedIdentity: null, newFileModePolicy: 'private', content: bytes })
    return record
  })
}

async function withWorkspaceAnnotationOriginal<T>(workspacePath: string, attachment: DocumentAnnotationAttachment, context: ToolExecutionContext,
  read: (descriptor: number) => Promise<T>): Promise<T> {
  if (!HASH.test(attachment.blobId)) throw new Error('annotation_attachment_invalid')
  const target = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath: blobPath(attachment.blobId), context })
  return withCheckedHostReadableFileAsync({ context, target: target.resolved, read: ({ descriptor, stats }) => {
    if (stats.size !== attachment.byteLength) throw new Error('annotation_attachment_size_mismatch')
    return read(descriptor)
  } })
}

/** A chat original can be staging, but the committed annotation is workspace-portable. */
export async function retainStoredAnnotationAttachments(workspacePath: string, staged: readonly StagedAnnotationAttachment[], context: ToolExecutionContext, assertCurrent: () => void): Promise<DocumentAnnotationAttachment[]> {
  if (!staged.length) return []
  assertCurrent()
  ensureWorkspaceSidecarDirectorySync({ workspacePath, relativePath: ATTACHMENT_POOL, context })
  const result: DocumentAnnotationAttachment[] = []
  for (const { storedFile, ...attachment } of staged) {
    assertCurrent()
    if (!HASH.test(attachment.blobId) || storedFile.sha256 !== `sha256:${attachment.blobId}` || attachment.byteLength !== storedFile.byteLength) throw new Error('annotation_attachment_invalid')
    const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: blobPath(attachment.blobId), context })
    const verifyExisting = () => withWorkspaceAnnotationOriginal(workspacePath, attachment, context, async descriptor => {
      const digest = createHash('sha256')
      for await (const chunk of fs.createReadStream('', { fd: descriptor, autoClose: false })) digest.update(chunk)
      if (digest.digest('hex') !== attachment.blobId) throw new Error('annotation_attachment_changed')
    })
    if (target.identity.exists) await verifyExisting()
    else {
      const source = await openChatStoredFile(storedFile)
      try {
        await writeHostAuthorizedFileFromDescriptor({ context, target: target.resolved, sourceDescriptor: source.handle.fd, byteLength: attachment.byteLength,
          sha256: attachment.blobId, newFileModePolicy: 'private', verifySource: source.verify, assertCurrent })
      } catch (error) {
        // Concurrent imports of the same immutable original may win publication.
        if (!resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: blobPath(attachment.blobId), context }).identity.exists) throw error
        await verifyExisting()
      } finally { await source.handle.close() }
    }
    assertCurrent()
    result.push(attachment)
  }
  return result
}

export async function projectAnnotationAttachmentForChat(workspacePath: string, attachment: DocumentAnnotationAttachment, context: ToolExecutionContext): Promise<ChatUserTurnDraftAttachment> {
  const metadata = { type: attachment.type, name: attachment.name, ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}) }
  if (attachment.type === 'image' && attachment.byteLength <= RUNTIME_PROMPT_IMAGE_MAX_BYTES && (RUNTIME_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]).includes(attachment.mimeType ?? '')) {
    return { ...metadata, content: readAnnotationAttachmentBlob(workspacePath, attachment, context).toString('base64') }
  }
  let storedFile: ChatStoredFile | undefined
  try {
    const original = await withWorkspaceAnnotationOriginal(workspacePath, attachment, context, async descriptor => {
      storedFile = await retainChatStoredFile(descriptor, attachment.byteLength)
      if (storedFile.sha256 !== `sha256:${attachment.blobId}`) throw new Error('annotation_attachment_changed')
      return storedFile
    })
    return { ...metadata, type: 'file', content: '', storedFile: original }
  } catch (error) { if (storedFile) await discardUnpublishedChatStoredFile(storedFile).catch(() => {}); throw error }
}

async function annotationSaveVersion(filename: string) {
  try {
    const stat = await fs.promises.lstat(filename, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('annotation_attachment_save_target_invalid')
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

export async function saveAnnotationAttachmentBlob(workspacePath: string, attachment: DocumentAnnotationAttachment, context: ToolExecutionContext,
  filename: string, assertCurrent: () => void, signal?: AbortSignal): Promise<{ path: string }> {
  assertCurrent()
  const before = await annotationSaveVersion(filename)
  const temporary = path.join(path.dirname(filename), `.hbs-annotation-${randomUUID()}.tmp`)
  let ownsTemporary = false
  try {
    await withWorkspaceAnnotationOriginal(workspacePath, attachment, context, async descriptor => {
      const digest = createHash('sha256')
      let copied = 0
      const output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true })
      output.once('open', () => { ownsTemporary = true })
      await pipeline(fs.createReadStream('', { fd: descriptor, autoClose: false }), new Transform({ transform(bytes: Buffer, _encoding, callback) {
        copied += bytes.length
        if (copied > attachment.byteLength) { callback(new Error('annotation_attachment_changed')); return }
        digest.update(bytes); callback(null, bytes)
      } }), output, { signal })
      if (copied !== attachment.byteLength || digest.digest('hex') !== attachment.blobId) throw new Error('annotation_attachment_changed')
    })
    if (await annotationSaveVersion(filename) !== before) throw new Error('annotation_attachment_save_target_changed')
    signal?.throwIfAborted()
    assertCurrent()
    await fs.promises.rename(temporary, filename)
    return { path: filename }
  } finally { if (ownsTemporary) await fs.promises.unlink(temporary).catch(() => {}) }
}

export async function listFileAnnotations(workspacePath: string, relativePath: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort, cursor?: string): Promise<FileAnnotationSnapshot> {
  const root = resolveWorkspaceSidecarReadPath({ workspacePath, relativePath: `${directoryFor(relativePath)}/threads`, context })
  if (!root.identity.exists) { if (cursor) throw new Error('file_annotations_cursor_stale'); return { items: [], nextCursor: null } }
  const identity = authority.captureHostReadablePathIdentity({ context, target: root.resolved, allowedKinds: ['directory'] })
  const key = identityKey(identity)
  const scope = createHash('sha256').update(authority.normalizeFilesystemPathForComparison(workspacePath)).update('\0').update(pathKey(relativePath)).digest('hex')
  let offset = 0
  if (cursor !== undefined) {
    let value: unknown
    try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown } catch { throw new Error('file_annotations_cursor_invalid') }
    if (!record(value) || value.version !== 1 || value.scope !== scope || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0) throw new Error('file_annotations_cursor_invalid')
    if (value.identity !== key) throw new Error('file_annotations_cursor_stale')
    offset = Number(value.offset)
  }
  const page = await authority.readHostReadableDirectorySnapshotAsync({ context, target: root.resolved, expectedIdentity: identity,
    maxEntries: LIST_PAGE_SIZE, offset, skipUnsupportedEntries: true, isolateUnreadableEntries: true })
  const items: FileAnnotationSummary[] = []
  let skippedEntries = page.skippedEntryCount ?? 0
  for (const entry of page.entries) {
    const id = entry.name.slice(0, -5)
    if (entry.identity.kind !== 'file' || !entry.name.endsWith('.json') || !UUID.test(id) || (process.platform !== 'win32' && id !== id.toLowerCase())) {
      skippedEntries += 1
      continue
    }
    try { items.push(readIndex(workspacePath, relativePath, id, context, authority, entry.identity).index.summary) }
    catch (error) {
      const malformed = error instanceof Error && ['file_annotation_json_invalid', 'file_annotation_index_unsupported', 'file_annotation_path_invalid', 'file_annotation_read_resource_unavailable'].includes(error.message)
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (!malformed && code !== 'EACCES' && code !== 'EPERM') throw error
      skippedEntries += 1
    }
  }
  const finalIdentity = authority.captureHostReadablePathIdentity({ context, target: root.resolved, allowedKinds: ['directory'] })
  if (identityKey(finalIdentity) !== key) throw new Error('file_annotations_cursor_stale')
  return { items, nextCursor: page.nextOffset === undefined ? null : Buffer.from(JSON.stringify({ version: 1, scope, identity: key, offset: page.nextOffset })).toString('base64url'),
    ...(skippedEntries ? { skippedEntries } : {}) }
}

export function readFileAnnotation(workspacePath: string, relativePath: string, id: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): DocumentAnnotationRecord {
  return readBody(workspacePath, relativePath, readIndex(workspacePath, relativePath, id, context, authority).index, context, authority).annotation
}

/** Files owns its namespace; the legacy Documents manifest is neither read nor modified. */
export function mutateFileAnnotations(workspacePath: string, relativePath: string, mutation: FileAnnotationMutation, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort, retained: readonly DocumentAnnotationAttachment[] = []): FileAnnotationMutationResult {
  const previous = mutation.action === 'create' ? null : readIndex(workspacePath, relativePath, mutation.annotationId, context, authority)
  const currentBody = previous ? readBody(workspacePath, relativePath, previous.index, context, authority) : null
  const current = currentBody?.annotation
  const timestamp = new Date().toISOString()
  const incoming = 'attachments' in mutation
    ? [...retainAnnotationAttachments(workspacePath, mutation.attachments ?? [], context, authority), ...retained]
    : retained
  let changed: DocumentAnnotationRecord | null
  if (mutation.action === 'create') {
    changed = { id: randomUUID(), documentPath: relativePath.replace(/\\/gu, '/'), documentTitle: path.basename(relativePath), ...(mutation.sourceLabel !== undefined ? { sourceLabel: mutation.sourceLabel } : {}), quote: mutation.quote, note: mutation.note,
      agentMode: 'on-demand', visibility: 'visible', createdAt: timestamp, updatedAt: timestamp, ...(mutation.selection ? { selection: mutation.selection } : {}),
      ...(incoming.length ? { attachments: [...incoming] } : {}),
    }
  } else if (mutation.action === 'delete') changed = null
  else if (mutation.action === 'resolve') changed = { ...current!, resolved: mutation.resolved, updatedAt: timestamp }
  else if (mutation.action === 'reply') changed = { ...current!, updatedAt: timestamp, replies: [...(current!.replies ?? []), {
    id: randomUUID(), note: mutation.note, createdAt: timestamp,
    ...(incoming.length ? { attachments: [...incoming] } : {}),
  }] }
  else {
    const removed = new Set(mutation.removeAttachmentIds ?? [])
    if ([...removed].some((id) => !current!.attachments?.some((attachment) => attachment.id === id))) throw new Error('file_annotation_attachment_not_found')
    const attachments = [...(current!.attachments ?? []).filter((attachment) => !removed.has(attachment.id)), ...incoming]
    changed = { ...current!, note: mutation.note, updatedAt: timestamp, ...(current!.attachments || attachments.length ? { attachments } : {}) }
  }
  if (changed) persist(workspacePath, relativePath, { ...currentBody, version: 1, annotation: changed }, previous, context, authority)
  else {
    const target = resolveWorkspaceSidecarMutationPath({ workspacePath, relativePath: indexPath(relativePath, current!.id), context })
    authority.removeHostAuthorizedPath({ context, target: target.resolved, expectedIdentity: previous!.identity })
  }
  return { annotation: changed, changedAnnotationId: changed?.id ?? current!.id }
}

export function getFileAnnotationAttachment(workspacePath: string, relativePath: string, annotationId: string, attachmentId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): DocumentAnnotationAttachment {
  const annotation = readFileAnnotation(workspacePath, relativePath, annotationId, context, authority)
  const attachment = [...(annotation.attachments ?? []), ...(annotation.replies ?? []).flatMap((reply) => reply.attachments ?? [])].find((item) => item.id === attachmentId)
  if (!attachment) throw new Error('file_annotation_attachment_not_found')
  return attachment
}

export function readFileAnnotationAttachment(workspacePath: string, relativePath: string, annotationId: string, attachmentId: string, context: ToolExecutionContext, authority: WorkspaceFilesystemAuthorityPort): ChatUserTurnDraftAttachment {
  const attachment = getFileAnnotationAttachment(workspacePath, relativePath, annotationId, attachmentId, context, authority)
  const bytes = readAnnotationAttachmentBlob(workspacePath, attachment, context)
  return { type: attachment.type, name: attachment.name, content: bytes.toString('base64'),
    ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}) }
}
