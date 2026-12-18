// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

const partBytes = 360 * 1024
export const maxMessageBytes = 32 * 1024 * 1024
export const maxFrameBytes = 512 * 1024

interface ChunkFrame {
  kind: 'chunk'
  encoding: 'base64'
  chunkId: string
  index: number
  total: number
  data: string
}

interface PendingAssembly {
  total: number
  parts: Uint8Array[]
  size: number
  timer: ReturnType<typeof setTimeout>
}

export function* splitMessage(message: object): Generator<object | ChunkFrame> {
  const bytes = Buffer.from(JSON.stringify(message), 'utf8')
  if (bytes.length > maxMessageBytes) throw new Error('companion_message_too_large')
  if (bytes.length <= partBytes) {
    yield message
    return
  }
  const chunkId = randomUUID()
  const total = Math.ceil(bytes.length / partBytes)
  for (let index = 0; index < total; index++) {
    yield {
      kind: 'chunk',
      encoding: 'base64',
      chunkId,
      index,
      total,
      data: bytes.subarray(index * partBytes, (index + 1) * partBytes).toString('base64'),
    }
  }
}

export class MessageAssembler {
  #pending = new Map<string, PendingAssembly>()
  #size = 0

  #drop(id: string) {
    const entry = this.#pending.get(id)
    if (entry) {
      clearTimeout(entry.timer)
      this.#size -= entry.size
      this.#pending.delete(id)
    }
  }

  close() {
    for (const id of this.#pending.keys()) this.#drop(id)
  }

  accept(frame: unknown): unknown {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('companion_frame_invalid')
    const row = frame as Record<string, unknown>
    if (row.kind !== 'chunk') return frame
    const { chunkId, index, total, data } = row
    const id = typeof chunkId === 'string' ? chunkId : ''
    try {
      if (
        row.encoding !== 'base64'
        || typeof chunkId !== 'string'
        || !/^[a-f0-9-]{36}$/u.test(chunkId)
        || typeof total !== 'number'
        || !Number.isInteger(total)
        || total < 2
        || total > Math.ceil(maxMessageBytes / partBytes)
        || typeof index !== 'number'
        || !Number.isInteger(index)
        || index < 0
        || index >= total
        || typeof data !== 'string'
        || data.length > 4 * Math.ceil(partBytes / 3)
        || !data.length
      ) {
        throw new Error('companion_chunk_invalid')
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(data) || data.length % 4 !== 0) {
        throw new Error('companion_chunk_invalid')
      }
      const part = Buffer.from(data, 'base64')
      if ((index < total - 1 && part.length !== partBytes) || this.#size + part.length > maxMessageBytes) {
        throw new Error('companion_chunk_size')
      }
      if (!this.#pending.has(chunkId)) {
        if (index !== 0 || this.#pending.size >= 32) throw new Error('companion_chunk_order')
        this.#pending.set(chunkId, {
          total,
          parts: [],
          size: 0,
          timer: setTimeout(() => this.#drop(chunkId), 30000),
        })
      }
      const entry = this.#pending.get(chunkId)!
      if (entry.total !== total || entry.parts.length !== index) throw new Error('companion_chunk_order')
      entry.parts.push(part)
      entry.size += part.length
      this.#size += part.length
      if (entry.parts.length < total) return undefined
      const result = Buffer.concat(entry.parts, entry.size)
      this.#drop(chunkId)
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result))
    } catch (error) {
      if (id) this.#drop(id)
      throw error
    }
  }
}
