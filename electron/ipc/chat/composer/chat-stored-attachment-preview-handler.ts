// SPDX-License-Identifier: MPL-2.0
import { transformImageWithSharp } from '../../../services/providers/assets/sharp-runtime'
import { ClipboardItem, clipboard, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL,
  CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL,
  CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL,
  CHAT_STORED_ATTACHMENT_SAVE_CHANNEL,
  readChatComposerAttachmentExportItems,
  readChatComposerClipboardPayload,
  type ChatComposerAttachmentExportItem,
  type ChatStoredAttachmentPreview,
  type ChatZipArchiveEntryPreview,
} from '@shared/workspace/chatStoredAttachmentPreview'
import { officePreviewKind, readChatAttachmentPreviewSource, type ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { openChatStoredFile, readChatStoredFileTextWindow } from '../../../services/persistence/chat-stored-file'
import { readChatAttachmentPreviewTarget } from '../../../services/persistence/chat-attachment-preview-target'
import { issueWorkbenchMediaPreviewUrl } from '../../../services/workspace/media/workbench-media-preview-registry'
const TEXT_PREVIEW_CHARACTERS = 64 * 1024
const ZIP_PREVIEW_MAX_ENTRIES = 500
const ZIP_MAX_CENTRAL_DIR_BYTES = 4 * 1024 * 1024

const VIDEO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
}
const AUDIO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
}
const RASTER_IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
}
const SAFE_RASTER_IMAGE_MIMES = new Set<string>(Object.values(RASTER_IMAGE_EXT_MIME))

function currentOriginal(source: ChatAttachmentPreviewSource, expected?: string) {
  const file = readChatAttachmentPreviewTarget(source)
  if (!file.storedFile || expected !== undefined && file.storedFile.id !== expected) throw new Error('chat_attachment_original_unavailable')
  return { ...file, storedFile: file.storedFile }
}

function classifyStoredMediaKind(name: string, rawMimeType?: string):
  | { kind: 'pdf'; mimeType: 'application/pdf' }
  | { kind: 'video' | 'audio' | 'image'; mimeType: string }
  | null {
  const ext = path.extname(name).toLowerCase()
  const mime = (rawMimeType ?? '').trim().toLowerCase().split(';')[0]!.trim()
  if (mime === 'application/pdf' || ext === '.pdf') {
    return { kind: 'pdf', mimeType: 'application/pdf' }
  }
  if (mime.startsWith('video/') || ext in VIDEO_EXT_MIME) {
    return { kind: 'video', mimeType: mime.startsWith('video/') ? mime : VIDEO_EXT_MIME[ext]! }
  }
  if (mime.startsWith('audio/') || ext in AUDIO_EXT_MIME) {
    return { kind: 'audio', mimeType: mime.startsWith('audio/') ? mime : AUDIO_EXT_MIME[ext]! }
  }
  if (SAFE_RASTER_IMAGE_MIMES.has(mime) || ext in RASTER_IMAGE_EXT_MIME) {
    return { kind: 'image', mimeType: SAFE_RASTER_IMAGE_MIMES.has(mime) ? mime : RASTER_IMAGE_EXT_MIME[ext]! }
  }
  return null
}

async function readZipArchiveEntries(handle: fs.promises.FileHandle, byteLength: number): Promise<{
  entries: ChatZipArchiveEntryPreview[]
  totalEntries: number
  truncated: boolean
} | null> {
  if (byteLength < 22) return null
  const tailLength = Math.min(byteLength, 65_557)
  const tail = Buffer.allocUnsafe(tailLength)
  const { bytesRead } = await handle.read(tail, 0, tailLength, byteLength - tailLength)
  if (bytesRead < 22) return null
  let eocdOffset = -1
  for (let i = bytesRead - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) return null
  const cdSize = tail.readUInt32LE(eocdOffset + 12)
  const cdOffset = tail.readUInt32LE(eocdOffset + 16)
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdSize > ZIP_MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > byteLength) {
    return null
  }
  const cd = Buffer.allocUnsafe(cdSize)
  const cdRead = await handle.read(cd, 0, cdSize, cdOffset)
  if (cdRead.bytesRead !== cdSize) return null
  const entries: ChatZipArchiveEntryPreview[] = []
  let totalEntries = 0
  let cursor = 0
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
  while (cursor + 46 <= cdSize) {
    if (cd.readUInt32LE(cursor) !== 0x02014b50) break
    const uncompressedSize = cd.readUInt32LE(cursor + 24)
    const nameLen = cd.readUInt16LE(cursor + 28)
    const extraLen = cd.readUInt16LE(cursor + 30)
    const commentLen = cd.readUInt16LE(cursor + 32)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > cdSize) break
    const entryPath = utf8Decoder.decode(cd.subarray(nameStart, nameEnd))
    totalEntries += 1
    if (entries.length < ZIP_PREVIEW_MAX_ENTRIES) {
      entries.push({
        path: entryPath,
        byteLength: uncompressedSize,
        directory: entryPath.endsWith('/'),
      })
    }
    cursor = nameEnd + extraLen + commentLen
  }
  return totalEntries > 0 || cdSize === 0
    ? { entries, totalEntries, truncated: totalEntries > entries.length }
    : null
}

async function preview(source: ChatAttachmentPreviewSource): Promise<ChatStoredAttachmentPreview> {
  const file = currentOriginal(source)
  const media = classifyStoredMediaKind(file.name, file.mimeType)
  if (media) {
    const { handle, absolutePath, verify } = await openChatStoredFile(file.storedFile)
    try {
      await verify()
      currentOriginal(source, file.storedFile.id)
      const url = issueWorkbenchMediaPreviewUrl({
        descriptor: handle.fd,
        absolutePath,
        displayName: path.basename(file.name),
        mimeType: media.mimeType,
        isCurrent: () => {
          try { return Boolean(currentOriginal(source, file.storedFile.id)) }
          catch { return false }
        },
      })
      return media.kind === 'pdf'
        ? { kind: 'pdf', url }
        : { kind: media.kind, url, mimeType: media.mimeType,
          ...(file.storedFile.mediaDelivery === media.kind ? { revision: file.storedFile.sha256 } : {}) }
    } finally { await handle.close() }
  }
  const isZipArchive = !officePreviewKind(file.name) && (
    file.mimeType === 'application/zip'
    || file.mimeType === 'application/x-zip-compressed'
    || /\.zip$/iu.test(file.name)
  )
  if (isZipArchive) {
    const { handle, verify } = await openChatStoredFile(file.storedFile)
    try {
      const archive = await readZipArchiveEntries(handle, file.storedFile.byteLength)
      await verify()
      currentOriginal(source, file.storedFile.id)
      if (archive) return { kind: 'archive', ...archive }
    } finally { await handle.close() }
  }
  const { handle, textEncoding } = await openChatStoredFile(file.storedFile)
  await handle.close()
  if (!textEncoding) return { kind: 'file' }
  const text = await readChatStoredFileTextWindow(file.storedFile, 0, TEXT_PREVIEW_CHARACTERS, new AbortController().signal)
  currentOriginal(source, file.storedFile.id)
  return { kind: 'text', text: text.content, truncated: text.nextOffset !== null }
}

function downloadName(name: string): string {
  const normalized = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/[. ]+$/u, '')
  return !normalized || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(normalized) ? 'attachment' : normalized
}

async function targetVersion(filename: string): Promise<string | null> {
  try {
    const stat = await fs.promises.lstat(filename, { bigint: true })
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

async function resolveCollisionSafePath(directory: string, rawName: string, claimed: Set<string>): Promise<string> {
  const safe = downloadName(rawName)
  const ext = path.extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  for (let suffix = 1; suffix < 10_000; suffix += 1) {
    const candidateName = suffix === 1 ? safe : `${stem} (${suffix})${ext}`
    const lower = candidateName.toLowerCase()
    if (claimed.has(lower)) continue
    const candidatePath = path.join(directory, candidateName)
    if ((await targetVersion(candidatePath)) === null) {
      claimed.add(lower)
      return candidatePath
    }
  }
  const fallback = `${stem}-${randomUUID().slice(0, 8)}${ext}`
  claimed.add(fallback.toLowerCase())
  return path.join(directory, fallback)
}

async function writeExportItemAtomically(
  item: ChatComposerAttachmentExportItem,
  target: string,
  assertStillCurrent: () => void,
): Promise<void> {
  const destinationVersion = await targetVersion(target)
  const temporary = path.join(path.dirname(target), `.hbs-attachment-${randomUUID()}.tmp`)
  let ownsTemporary = false
  if (item.kind === 'stored') {
    const { handle, verify } = await openChatStoredFile(item.storedFile)
    try {
      const digest = createHash('sha256')
      const output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true })
      output.once('open', () => { ownsTemporary = true })
      await pipeline(handle.createReadStream({ autoClose: false }), new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          digest.update(chunk)
          callback(null, chunk)
        },
      }), output)
      await verify()
      if (`sha256:${digest.digest('hex')}` !== item.storedFile.sha256) throw new Error('chat_attachment_original_unavailable')
      assertStillCurrent()
      if (await targetVersion(target) !== destinationVersion) throw new Error('chat_attachment_save_target_changed')
      await fs.promises.rename(temporary, target)
      ownsTemporary = false
    } finally {
      try { await handle.close() }
      finally { if (ownsTemporary) await fs.promises.unlink(temporary).catch(() => {}) }
    }
    return
  }

  const bytes = item.kind === 'base64'
    ? Buffer.from(item.base64Content, 'base64')
    : Buffer.from(item.textContent, 'utf8')
  try {
    await fs.promises.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    ownsTemporary = true
    assertStillCurrent()
    if (await targetVersion(target) !== destinationVersion) throw new Error('chat_attachment_save_target_changed')
    await fs.promises.rename(temporary, target)
    ownsTemporary = false
  } finally {
    if (ownsTemporary) await fs.promises.unlink(temporary).catch(() => {})
  }
}

export function registerChatStoredAttachmentPreviewHandlers(host: {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown): unknown
  window: () => BrowserWindow | null
  assertCurrent: (event: IpcMainInvokeEvent) => void
}) {
  host.handle(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, (_event, payload) => preview(readChatAttachmentPreviewSource(payload)))
  host.handle(CHAT_STORED_ATTACHMENT_SAVE_CHANNEL, async (event, payload) => {
    const source = readChatAttachmentPreviewSource(payload), file = currentOriginal(source)
    const window = host.window()
    if (!window) throw new Error('chat_attachment_window_unavailable')
    const selected = await dialog.showSaveDialog(window, { defaultPath: downloadName(file.name), properties: ['showOverwriteConfirmation', 'createDirectory'] })
    if (selected.canceled || !selected.filePath) return null
    host.assertCurrent(event)
    currentOriginal(source, file.storedFile.id)
    const target = selected.filePath
    const destinationVersion = await targetVersion(target)
    const temporary = path.join(path.dirname(target), `.hbs-attachment-${randomUUID()}.tmp`)
    const { handle, verify } = await openChatStoredFile(file.storedFile)
    let ownsTemporary = false
    try {
      const digest = createHash('sha256')
      const output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true })
      output.once('open', () => { ownsTemporary = true })
      await pipeline(handle.createReadStream({ autoClose: false }), new Transform({ transform(chunk: Buffer, _encoding, callback) {
        digest.update(chunk)
        callback(null, chunk)
      } }), output)
      await verify()
      if (`sha256:${digest.digest('hex')}` !== file.storedFile.sha256) throw new Error('chat_attachment_original_unavailable')
      host.assertCurrent(event)
      currentOriginal(source, file.storedFile.id)
      if (await targetVersion(target) !== destinationVersion) throw new Error('chat_attachment_save_target_changed')
      await fs.promises.rename(temporary, target)
      return { path: target }
    } finally {
      try { await handle.close() }
      finally { if (ownsTemporary) await fs.promises.unlink(temporary).catch(() => {}) }
    }
  })
  host.handle(CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL, async (event, payload) => {
    const items = readChatComposerAttachmentExportItems(payload)
    const window = host.window()
    if (!window) throw new Error('chat_attachment_window_unavailable')
    if (items.length === 1) {
      const selected = await dialog.showSaveDialog(window, {
        defaultPath: downloadName(items[0]!.name),
        properties: ['showOverwriteConfirmation', 'createDirectory'],
      })
      if (selected.canceled || !selected.filePath) return null
      host.assertCurrent(event)
      await writeExportItemAtomically(items[0]!, selected.filePath, () => host.assertCurrent(event))
      return { savedCount: 1, targetPath: selected.filePath }
    }
    const selected = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
    })
    if (selected.canceled || !selected.filePaths?.[0]) return null
    const directory = selected.filePaths[0]
    host.assertCurrent(event)
    const claimed = new Set<string>()
    for (const item of items) {
      const target = await resolveCollisionSafePath(directory, item.name, claimed)
      await writeExportItemAtomically(item, target, () => host.assertCurrent(event))
    }
    return { savedCount: items.length, targetPath: directory }
  })
  host.handle(CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL, async (event, payload) => {
    const data = readChatComposerClipboardPayload(payload)
    host.assertCurrent(event)
    let imageBuffer: Buffer | undefined
    if (data.imageStoredFile) {
      const { handle, verify } = await openChatStoredFile(data.imageStoredFile)
      try {
        const chunks: Buffer[] = []
        const digest = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          digest.update(buf)
          chunks.push(buf)
        }
        await verify()
        if (`sha256:${digest.digest('hex')}` !== data.imageStoredFile.sha256) {
          throw new Error('chat_attachment_original_unavailable')
        }
        imageBuffer = Buffer.concat(chunks)
      } finally {
        await handle.close()
      }
      host.assertCurrent(event)
    } else if (data.imageBase64) {
      imageBuffer = Buffer.from(data.imageBase64, 'base64')
    }
    const entries: Record<string, string | Blob> = {}
    if (data.text !== undefined) entries['text/plain'] = data.text
    if (data.html !== undefined) entries['text/html'] = data.html
    if (imageBuffer) {
      const png = await transformImageWithSharp({ buffer: imageBuffer, format: { kind: 'png', compressionLevel: 3 } },
        new AbortController().signal)
      entries['image/png'] = new Blob([new Uint8Array(png)], { type: 'image/png' })
      host.assertCurrent(event)
    }
    if (Object.keys(entries).length > 0) {
      await clipboard.write([new ClipboardItem(entries)])
    }
    return { ok: true as const }
  })
}
