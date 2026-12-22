// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { constants as bufferLimits } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { readChatStoredFile, type ChatStoredFile } from '@shared/chat/chatStoredFile'
import { createWorkspaceTextDecoder, createWorkspaceTextEncodingDetector, type WorkspaceTextEncoding } from '../workspace/files/workspace-text-decoder.cjs'
import { resolveAppStorageBaseDir } from './app-storage-paths'

function storageDirectory(): string {
  return path.join(resolveAppStorageBaseDir(), 'chat-original-files')
}

function statIdentity(stats: fs.BigIntStats): string {
  if (!stats.isFile() || stats.nlink !== 1n) throw new Error('chat_attachment_original_unavailable')
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.ctimeNs, stats.size].join(':')
}

/** Only operate on staged copies. A restored file has its own inode and timestamps. */
export function checkArchivedChatFile(filename: string, sha256: string, rebind: boolean): boolean {
  const receiptPath = `${filename}.json`
  const raw = fs.readFileSync(receiptPath, 'utf8')
  let receipt: unknown
  try { receipt = JSON.parse(raw) } catch { return false }
  if (!receipt || typeof receipt !== 'object' || !('file' in receipt) || !('identity' in receipt)
    || typeof receipt.identity !== 'string') return false
  const file = readChatStoredFile(receipt.file)
  const stats = fs.lstatSync(filename, { bigint: true })
  if (!file || file.id !== path.basename(filename) || file.sha256 !== `sha256:${sha256}`
    || BigInt(file.byteLength) !== stats.size) return false
  if (rebind) fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, identity: statIdentity(stats) }), { flush: true })
  return true
}

const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)

/** Only call for a copy that failed before its reference was returned. */
export async function discardUnpublishedChatStoredFile(file: ChatStoredFile): Promise<void> {
  const filename = path.join(storageDirectory(), file.id)
  await Promise.allSettled([fs.promises.unlink(filename), fs.promises.unlink(`${filename}.json`)])
}

/** Copy an already-authorized, checked descriptor without accumulating bytes in Main or Renderer. */
export async function retainChatStoredFile(descriptor: number, byteLength: number, signal?: AbortSignal, mediaDelivery?: ChatStoredFile['mediaDelivery']): Promise<ChatStoredFile> {
  return retainOriginal(descriptor, byteLength, signal, mediaDelivery)
}

/** Promote legacy inline attachments to the same versioned store as current file uploads. */
export async function retainChatStoredBytes(bytes: Buffer, signal: AbortSignal, mediaDelivery?: ChatStoredFile['mediaDelivery']): Promise<ChatStoredFile> {
  return retainOriginal(bytes, bytes.byteLength, signal, mediaDelivery)
}

async function retainOriginal(source: number | Buffer, byteLength: number, signal?: AbortSignal, mediaDelivery?: ChatStoredFile['mediaDelivery']): Promise<ChatStoredFile> {
  signal?.throwIfAborted()
  const root = storageDirectory(), id = randomUUID().replace(/-/gu, '')
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await fs.promises.lstat(root)).isDirectory()) throw new Error('chat_attachment_storage_unavailable')
  const filename = path.join(root, id)
  const digest = createHash('sha256')
  let detector: ReturnType<typeof createWorkspaceTextEncodingDetector> | undefined
  let copied = 0
  async function* chunks() {
    while (copied < byteLength) {
      signal?.throwIfAborted()
      const size = Math.min(64 * 1024, byteLength - copied)
      const chunk = typeof source === 'number' ? Buffer.allocUnsafe(size) : source.subarray(copied, copied + size)
      const read = typeof source === 'number'
        ? await new Promise<number>((resolve, reject) => {
            fs.read(source, chunk, 0, chunk.length, copied, (error, count) => error ? reject(error) : resolve(count))
          })
        : chunk.length
      if (!read) throw new Error('chat_attachment_source_changed')
      copied += read
      const bytes = chunk.subarray(0, read)
      detector ??= createWorkspaceTextEncodingDetector(bytes)
      detector.write(bytes)
      digest.update(bytes)
      yield bytes
    }
  }
  let owned = false
  try {
    // The input descriptor belongs to the caller. A pipeline failure may destroy
    // its own stream, but never closes that descriptor.
    const output = fs.createWriteStream(filename, { flags: 'wx', mode: 0o600, flush: true })
    output.once('open', () => { owned = true })
    await pipeline(Readable.from(chunks()), output, { signal })
    signal?.throwIfAborted()
    const file: ChatStoredFile = { id, byteLength, sha256: `sha256:${digest.digest('hex')}`, ...(mediaDelivery ? { mediaDelivery } : {}) }
    const identity = statIdentity(await fs.promises.lstat(filename, { bigint: true }))
    const textEncoding = detector?.end() ?? (byteLength === 0 ? createWorkspaceTextEncodingDetector(Buffer.alloc(0)).end() : null)
    await fs.promises.writeFile(`${filename}.json`, JSON.stringify({ file, identity, textEncoding }), { flag: 'wx', mode: 0o600, flush: true })
    return file
  } catch (error) {
    if (owned) await Promise.allSettled([fs.promises.unlink(filename), fs.promises.unlink(`${filename}.json`)])
    throw error
  }
}

function readTextEncoding(value: unknown): WorkspaceTextEncoding | null {
  if (!value || typeof value !== 'object') return null
  const fields = value as Record<string, unknown>
  if (typeof fields.encoding !== 'string' || !['utf-8', 'utf-16le', 'utf-16be', 'gb18030'].includes(fields.encoding)
    || typeof fields.encodingSource !== 'string' || !['empty', 'bom', 'utf8', 'utf16-heuristic', 'gb18030'].includes(fields.encodingSource)
    || typeof fields.encodingConfidence !== 'string' || !['certain', 'high', 'medium'].includes(fields.encodingConfidence)) return null
  return fields as unknown as WorkspaceTextEncoding
}

function storedFileReceipt(file: ChatStoredFile) {
  const reference = readChatStoredFile(file)
  if (!reference) throw new Error('chat_attachment_original_unavailable')
  const filename = path.join(storageDirectory(), reference.id)
  const receipt: unknown = JSON.parse(fs.readFileSync(`${filename}.json`, 'utf8'))
  if (!receipt || typeof receipt !== 'object' || !('file' in receipt) || !('identity' in receipt) || typeof receipt.identity !== 'string') {
    throw new Error('chat_attachment_original_unavailable')
  }
  const stored = readChatStoredFile(receipt.file)
  const stats = fs.lstatSync(filename, { bigint: true })
  if (!stored || stored.id !== reference.id || stored.sha256 !== reference.sha256
    || (reference.mediaDelivery !== undefined && stored.mediaDelivery !== reference.mediaDelivery)
    || stored.byteLength !== reference.byteLength || stats.size !== BigInt(reference.byteLength)
    || statIdentity(stats) !== receipt.identity) {
    throw new Error('chat_attachment_original_unavailable')
  }
  return { filename, identity: receipt.identity, textEncoding: readTextEncoding('textEncoding' in receipt ? receipt.textEncoding : null) }
}

/** A renderer reference is evidence of an issued copy, not authority to open a filesystem path. */
export function verifyChatStoredFile(file: ChatStoredFile): void {
  storedFileReceipt(file)
}

export async function openChatStoredFile(file: ChatStoredFile) {
  const { filename, identity, textEncoding } = storedFileReceipt(file)
  const handle = await fs.promises.open(filename, openFlags)
  const verify = async () => {
    if (statIdentity(await handle.stat({ bigint: true })) !== identity) throw new Error('chat_attachment_original_unavailable')
  }
  try {
    await verify()
    return { handle, absolutePath: filename, textEncoding, verify }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function readChatStoredFileTextWindow(file: ChatStoredFile, offset: number, length: number, signal: AbortSignal) {
  const { handle, verify, textEncoding } = await openChatStoredFile(file)
  try {
    if (!textEncoding) throw new Error('This attachment has no recognized text encoding. Use format=bytes for the original.')
    const decoder = createWorkspaceTextDecoder(textEncoding)
    const buffer = Buffer.allocUnsafe(64 * 1024)
    const result: string[] = []
    let byteOffset = 0, position = 0, codeUnits = 0
    let nextOffset: number | null = null
    while (true) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, byteOffset)
      byteOffset += bytesRead
      const chunk = bytesRead ? decoder.decode(buffer.subarray(0, bytesRead), { stream: true }) : decoder.decode()
      let index = 0
      let start: number | undefined = position >= offset ? 0 : undefined
      for (const character of chunk) {
        if (position === offset) start = index
        if (position - offset === length) { nextOffset = position; break }
        index += character.length
        position += 1
      }
      if (start !== undefined && index > start) {
        codeUnits += index - start
        if (codeUnits > bufferLimits.MAX_STRING_LENGTH) throw new Error('This text window exceeds the runtime string representation. Read a smaller text or byte window.')
        result.push(chunk.slice(start, index))
      }
      if (nextOffset !== null || bytesRead === 0) break
    }
    await verify()
    return { content: result.join(''), encoding: textEncoding.encoding, offset, nextOffset }
  } finally { await handle.close() }
}

export async function readChatAttachmentBytes(attachment: { content: string; storedFile?: ChatStoredFile }, range?: { start: number; length: number }): Promise<Buffer> {
  if (!attachment.storedFile) {
    const bytes = Buffer.from(attachment.content, 'base64')
    return range ? bytes.subarray(range.start, range.start + range.length) : bytes
  }
  const stored = attachment.storedFile
  const size = range ? Math.min(range.length, Math.max(0, stored.byteLength - range.start)) : stored.byteLength
  if (size > bufferLimits.MAX_LENGTH) {
    throw new Error('This byte window exceeds the runtime buffer representation. Read smaller byte windows.')
  }
  const { handle, verify } = await openChatStoredFile(stored)
  try {
    const bytes = Buffer.alloc(size)
    let read = 0
    while (read < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, read, bytes.byteLength - read, (range?.start ?? 0) + read)
      if (!bytesRead) throw new Error('chat_attachment_original_unavailable')
      read += bytesRead
    }
    await verify()
    if (!range && stored.sha256 !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`) throw new Error('chat_attachment_original_unavailable')
    return bytes
  } finally { await handle.close() }
}
