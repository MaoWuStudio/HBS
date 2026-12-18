// SPDX-License-Identifier: MPL-2.0
const encoder = new TextEncoder()
const partBytes = 360 * 1024
export const maxMessageBytes = 32 * 1024 * 1024
export const maxFrameBytes = 512 * 1024
function encode(bytes) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}
export function* splitMessage(message) {
  const bytes = encoder.encode(JSON.stringify(message))
  if (bytes.length > maxMessageBytes) throw new Error('companion_message_too_large')
  if (bytes.length <= partBytes) { yield message; return }
  const chunkId = crypto.randomUUID()
  const total = Math.ceil(bytes.length / partBytes)
  for (let index = 0; index < total; index++) yield {
    kind: 'chunk', encoding: 'base64', chunkId, index, total,
    data: encode(bytes.subarray(index * partBytes, (index + 1) * partBytes)),
  }
}
export class MessageAssembler {
  #pending = new Map()
  #size = 0
  #drop(id) {
    const entry = this.#pending.get(id)
    if (entry) { clearTimeout(entry.timer); this.#size -= entry.size; this.#pending.delete(id) }
  }
  close() { for (const id of this.#pending.keys()) this.#drop(id) }
  accept(frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('companion_frame_invalid')
    if (frame.kind !== 'chunk') return frame
    const { chunkId, index, total, data } = frame
    try {
      if (frame.encoding !== 'base64' || typeof chunkId !== 'string' || !/^[a-f0-9-]{36}$/.test(chunkId)
        || !Number.isInteger(total) || total < 2 || total > Math.ceil(maxMessageBytes / partBytes)
        || !Number.isInteger(index) || index < 0 || index >= total || typeof data !== 'string'
        || data.length > 4 * Math.ceil(partBytes / 3) || !data.length) throw new Error('companion_chunk_invalid')
      const part = Uint8Array.from(atob(data), c => c.charCodeAt(0))
      if (index < total - 1 && part.length !== partBytes || this.#size + part.length > maxMessageBytes) throw new Error('companion_chunk_size')
      if (!this.#pending.has(chunkId)) {
        if (index !== 0 || this.#pending.size >= 32) throw new Error('companion_chunk_order')
        this.#pending.set(chunkId, { total, parts: [], size: 0, timer: setTimeout(() => this.#drop(chunkId), 30000) })
      }
      const entry = this.#pending.get(chunkId)
      if (entry.total !== total || entry.parts.length !== index) throw new Error('companion_chunk_order')
      entry.parts.push(part); entry.size += part.length; this.#size += part.length
      if (entry.parts.length < total) return undefined
      const result = new Uint8Array(entry.size)
      let offset = 0
      for (const bytes of entry.parts) { result.set(bytes, offset); offset += bytes.length }
      this.#drop(chunkId)
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result))
    } catch (error) { this.#drop(chunkId); throw error }
  }
}
