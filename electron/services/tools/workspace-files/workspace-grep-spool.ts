// SPDX-License-Identifier: MPL-2.0
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { utf8CodePointBytes } from '@shared/runtime/utf8'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { createGrepTemporaryFile } from './workspace-grep-temporary-files'

const BLOCK_BYTES = 64 * 1024
const TAG_BYTES = 16
const pendingCloses = new Set<Promise<void>>()

export async function finishGrepSpoolCleanup(): Promise<void> {
  await Promise.all(pendingCloses)
}

async function openTemporaryFile(): Promise<FileHandle> {
  const filename = path.join(resolveAppStorageBaseDir(), '.hbs-grep-' + randomUUID() + '.tmp')
  const handle = await createGrepTemporaryFile(filename)
  if (process.platform !== 'win32') {
    try { await fs.promises.unlink(filename) } // Drop the name before writing the first block.
    catch (error) { await handle.close(); throw error }
  }
  return handle
}

// One fresh key per immutable file. A block number is used exactly once for encryption.
function blockNonce(index: number, length: number): Buffer {
  const nonce = Buffer.allocUnsafe(12)
  nonce.writeBigUInt64BE(BigInt(index))
  nonce.writeUInt32BE(length, 8)
  return nonce
}

// Let a retired page/producer drop its plaintext even while an OS request is
// outstanding. Only ciphertext and the FileHandle have to outlive that request.
function whileActive<T>(io: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('grep_snapshot_unavailable'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void io.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export interface GrepBlockCache {
  signal?: AbortSignal
  block?: { index: number; bytes: Buffer }
}

/** A single sequential producer, followed by independent positional page reads. */
export class EncryptedGrepSpool {
  private key: Buffer | undefined = randomBytes(32)
  private file?: Promise<FileHandle>
  private readonly lifetime = new AbortController()
  private pending: Buffer | undefined = Buffer.allocUnsafe(BLOCK_BYTES + TAG_BYTES)
  private filled = 0
  private blocks = 0
  private length = 0
  private closing?: Promise<void>

  private liveKey(): Buffer {
    if (!this.key) throw new Error('grep_snapshot_unavailable')
    return this.key
  }

  async append(bytes: Buffer): Promise<number> {
    this.liveKey()
    const offset = this.length
    for (let i = 0; i < bytes.length;) {
      const copied = bytes.copy(this.pending!, this.filled, i, i + BLOCK_BYTES - this.filled)
      this.filled += copied
      i += copied
      if (this.filled === BLOCK_BYTES) await this.flush()
      this.liveKey()
    }
    this.length += bytes.length
    return offset
  }

  private async flush(): Promise<void> {
    const handle = await whileActive(this.file ??= openTemporaryFile(), this.lifetime.signal)
    const cipher = createCipheriv('aes-256-gcm', this.liveKey(), blockNonce(this.blocks, this.filled))
    // Reuse the staging buffer as the ciphertext frame. Once submitted, only
    // the writer owns it; retirement must not overwrite an outstanding write.
    const record = this.pending!
    let length = cipher.update(record.subarray(0, this.filled)).copy(record)
    length += cipher.final().copy(record, length)
    length += cipher.getAuthTag().copy(record, length)
    this.pending = undefined
    const offset = this.blocks * (BLOCK_BYTES + TAG_BYTES)
    for (let written = 0; written < length;) {
      this.liveKey()
      const io = handle.write(record, written, length - written, offset + written)
      const { bytesWritten } = await whileActive(io, this.lifetime.signal)
      if (!bytesWritten) throw new Error('Short grep snapshot write')
      written += bytesWritten
    }
    this.liveKey()
    this.pending = record
    this.blocks++
    this.filled = 0
  }

  async seal(): Promise<void> {
    if (this.filled) await this.flush()
    this.pending?.fill(0)
    this.pending = undefined
  }

  private async readBlock(index: number, check: () => void): Promise<Buffer> {
    const handle = await this.file!
    const length = Math.min(BLOCK_BYTES, this.length - index * BLOCK_BYTES)
    const record = Buffer.allocUnsafe(length + TAG_BYTES)
    const offset = index * (BLOCK_BYTES + TAG_BYTES)
    for (let read = 0; read < record.length;) {
      check()
      const { bytesRead } = await handle.read(record, read, record.length - read, offset + read)
      if (!bytesRead) throw new Error('Incomplete grep snapshot block')
      read += bytesRead
    }
    check()
    const decipher = createDecipheriv('aes-256-gcm', this.liveKey(), blockNonce(index, length))
    decipher.setAuthTag(record.subarray(length))
    const plain = decipher.update(record.subarray(0, length))
    decipher.final()
    return plain
  }

  async fragment(start: number, end: number, columns: number, complete: boolean, cache: GrepBlockCache, check: () => void, signal: AbortSignal) {
    const decoder = new StringDecoder('utf8')
    const parts: string[] = []
    let pos = start, nextCodePoint = start
    while (pos < end) {
      const index = Math.floor(pos / BLOCK_BYTES), blockStart = index * BLOCK_BYTES
      const blockEnd = Math.min(end, blockStart + BLOCK_BYTES)
      if (cache.block?.index !== index) {
        cache.block = undefined
        cache.signal ??= AbortSignal.any([signal, this.lifetime.signal])
        const bytes = await whileActive(this.readBlock(index, check), cache.signal)
        cache.block = { index, bytes }
      }
      check()
      const bytes = cache.block.bytes
      if (complete) nextCodePoint = blockEnd
      else while (nextCodePoint < blockEnd && columns > 0) {
        nextCodePoint += utf8CodePointBytes(bytes[nextCodePoint - blockStart]!)
        columns--
      }
      // A code point may finish in the next encrypted block.
      const take = Math.min(blockEnd, nextCodePoint)
      parts.push(decoder.write(bytes.subarray(pos - blockStart, take - blockStart)))
      pos = take
      if (!complete && !columns && pos === nextCodePoint) break
    }
    parts.push(decoder.end())
    return { text: parts.join(''), bytes: pos - start }
  }

  dispose(): Promise<void> {
    this.lifetime.abort()
    this.key?.fill(0)
    this.key = undefined
    this.pending?.fill(0)
    this.pending = undefined
    // FileHandle.close waits for submitted I/O before releasing the descriptor.
    if (!this.closing) {
      this.closing = (this.file?.then(handle => handle.close(), () => {}) ?? Promise.resolve()).catch(() => {
        console.error('[Grep snapshot] Failed to close a temporary file.')
      })
      const closing = this.closing
      pendingCloses.add(closing)
      void closing.then(() => pendingCloses.delete(closing))
    }
    return this.closing
  }
}
