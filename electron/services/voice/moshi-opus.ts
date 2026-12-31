// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto'
import type { OpusDecoderHandle, OpusEncoderHandle } from 'libopus-wasm'

// Both reference Python servers stream one Ogg logical stream per direction.
// RFC 3533 pages may straddle WS messages. RFC 7845 granules always use 48 kHz.
const rate = 24000
const frameSize = rate / 50 // 20 ms
const oggCrc = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i << 24
  for (let n = 0; n < 8; n++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0)
  return crc
})

function checksum(bytes: Buffer) {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : bytes[i]!
    crc = (crc << 8) ^ oggCrc[(crc >>> 24) ^ byte]!
  }
  return crc >>> 0
}

function streamWriter(encoder: OpusEncoderHandle) {
  const serial = randomBytes(4).readUInt32LE()
  const samples = new Int16Array(frameSize)
  let offset = 0
  let sequence = 0
  let granule = 0
  const page = (packet: Uint8Array) => {
    const segments = Math.floor(packet.length / 255) + 1
    const body = 27 + segments
    const data = Buffer.alloc(body + packet.length)
    data.write('OggS')
    data[5] = sequence === 0 ? 2 : 0
    data.writeBigUInt64LE(BigInt(granule), 6)
    data.writeUInt32LE(serial, 14)
    data.writeUInt32LE(sequence++ >>> 0, 18)
    data[26] = segments
    data.fill(255, 27, body - 1)
    data[body - 1] = packet.length % 255
    data.set(packet, body)
    data.writeUInt32LE(checksum(data), 22)
    return data
  }
  function headers() {
    const head = Buffer.alloc(19)
    head.write('OpusHead')
    head[8] = head[9] = 1 // version, mono
    head.writeUInt16LE(encoder.getLookahead() * 2, 10)
    head.writeUInt32LE(rate, 12)
    const tags = Buffer.alloc(19)
    tags.write('OpusTags')
    tags.writeUInt32LE(3, 8)
    tags.write('HBS', 12)
    return [page(head), page(tags)]
  }
  return (pcm: Buffer) => {
    if (pcm.length % 2) throw new Error('invalid_moshi_pcm')
    const pages: Buffer[] = []
    for (let i = 0; i < pcm.length; i += 2) {
      samples[offset++] = pcm.readInt16LE(i)
      if (offset !== samples.length) continue
      offset = 0
      if (!sequence) pages.push(...headers())
      granule += frameSize * 2
      pages.push(page(encoder.encode(samples)))
    }
    return pages.length ? Buffer.concat(pages) : undefined
  }
}

function streamReader(decoder: OpusDecoderHandle) {
  let carry = Buffer.alloc(0)
  let serial: number | undefined
  let sequence = 0
  let stage: 'head' | 'tags' | 'audio' = 'head'
  const partial: Buffer[] = []
  function packet(bytes: Buffer, output: Buffer[]) {
    if (stage === 'head') {
      if (bytes.length < 19 || bytes.toString('latin1', 0, 8) !== 'OpusHead'
        || bytes[8] !== 1 || bytes[9] !== 1 || bytes[18] !== 0) throw new Error('invalid_moshi_opus_head')
      stage = 'tags'
    } else if (stage === 'tags') {
      if (bytes.toString('latin1', 0, 8) !== 'OpusTags') throw new Error('invalid_moshi_opus_tags')
      stage = 'audio'
    } else {
      if (!bytes.length) throw new Error('invalid_moshi_packet')
      // sphn live readers return all decoded samples. Their hard-coded file
      // pre-skip would otherwise discard the first 80 ms of live speech.
      const pcm = decoder.decode(bytes)
      output.push(Buffer.from(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)))
    }
  }
  return (chunk: Buffer) => {
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk
    const output: Buffer[] = []
    let start = 0
    while (data.length - start >= 27) {
      const page = data.subarray(start)
      if (page.toString('latin1', 0, 4) !== 'OggS' || page[4] !== 0) throw new Error('invalid_moshi_ogg')
      const header = 27 + page[26]!
      if (page.length < header) break
      let size = header
      for (let i = 27; i < header; i++) size += page[i]!
      if (page.length < size) break
      serial ??= page.readUInt32LE(14)
      if (page.readUInt32LE(14) !== serial || page.readUInt32LE(18) !== (sequence++ >>> 0)
        || checksum(page.subarray(0, size)) !== page.readUInt32LE(22)
        || !!(page[5]! & 1) !== !!partial.length) throw new Error('invalid_moshi_ogg_page')
      let pos = header
      for (let i = 27; i < header; i++) {
        const length = page[i]!
        const part = page.subarray(pos, pos + length)
        pos += length
        if (length === 255) partial.push(part)
        else {
          packet(partial.length ? Buffer.concat([...partial, part]) : part, output)
          partial.length = 0
        }
      }
      start += size
    }
    carry = Buffer.from(data.subarray(start))
    return output.length ? Buffer.concat(output) : undefined
  }
}

/** Load the bundled WASM only when opening this kind of conversation. */
export async function openMoshiOpus() {
  const opus = await import('libopus-wasm')
  const encoder = await opus.createEncoder({ channels: 1, sampleRate: rate, frameSize, application: opus.Application.Voip })
  try {
    const decoder = await opus.createDecoder({ channels: 1, sampleRate: rate })
    return {
      encode: streamWriter(encoder),
      decode: streamReader(decoder),
      close() { encoder.free(); decoder.free() },
    }
  } catch (err) {
    encoder.free()
    throw err
  }
}
