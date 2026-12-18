// SPDX-License-Identifier: MPL-2.0
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { RUNTIME_FAVICON_PIXELS as targetEdge } from './runtime-favicon-image'

interface Reader {
  read(length: number): Promise<Uint8Array>
  skip(length: number): Promise<boolean>
}
type Encode = (bytes: Uint8Array, contentType: string) => string | undefined
interface Entry {
  directory: Buffer
  width: number
  height: number
  offset: number
  size: number
}

const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const dibHeaders = new Set([12, 40, 52, 56, 108, 124])

/** ICO offsets are absolute, while the HTTP body can only move forward. */
class Cursor {
  position = 6
  constructor(private readonly reader: Reader) {}

  async take(length: number): Promise<Buffer | undefined> {
    const chunk = await this.reader.read(length)
    this.position += chunk.byteLength
    return chunk.byteLength === length ? Buffer.from(chunk.buffer, chunk.byteOffset, length) : undefined
  }

  async advance(to: number) {
    if (to < this.position) return false
    if (to !== this.position && !await this.reader.skip(to - this.position)) return false
    this.position = to
    return true
  }
}

// Native decoders can decline PNGs and the inline fallback then retains their bytes.
// Verify the compressed scanlines before a broken preferred frame displaces a working icon.
function validPng(bytes: Buffer, entry: Entry): boolean {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR'
    || bytes.readUInt32BE(16) !== entry.width || bytes.readUInt32BE(20) !== entry.height) return false
  const depth = bytes[24]!, color = bytes[25]!, interlace = bytes[28]!
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (color === 3 && depth === 16)
    || (color !== 0 && color !== 3 && depth < 8) || bytes[26] || bytes[27] || interlace > 1) return false
  const compressed: Buffer[] = []
  let palette = false, dataEnded = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + length + 8
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (type === 'IHDR' && offset !== 8) return false
    if (!(bytes[offset + 4]! & 0x20) && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type)) return false
    if (type === 'PLTE') {
      if (palette || compressed.length || color === 0 || color === 4 || length === 0 || length > 768
        || length % 3 || (color === 3 && length / 3 > 2 ** depth)) return false
      palette = true
    }
    if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !palette)) return false
      compressed.push(bytes.subarray(offset + 8, end))
    } else if (compressed.length) dataEnded = true
    if (type === 'IEND') {
      if (length || !compressed.length) return false
      const passes = interlace
        ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const
        : [[0, 0, 1, 1]] as const
      const rowLengths: number[] = []
      for (const [x, y, dx, dy] of passes) {
        const width = Math.ceil((entry.width - x) / dx)
        if (width > 0) for (let row = y; row < entry.height; row += dy) rowLengths.push(1 + Math.ceil(width * channels * depth / 8))
      }
      const expected = rowLengths.reduce((total, n) => total + n, 0)
      try {
        const raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected })
        let rowStart = 0
        return raw.length === expected && rowLengths.every(n => {
          const filter = raw[rowStart]!
          rowStart += n
          return filter <= 4
        })
      } catch { return false }
    }
    offset = end + 4
  }
  return false
}

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length)
  chunk.write(type, 4, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function rgbaPng(width: number, height: number, pixels: Buffer) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = 4 * width
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([pngMagic, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}

function singleFrameIco(entry: Entry, frame: Buffer) {
  const output = Buffer.alloc(22 + frame.length)
  output.writeUInt16LE(1, 2)
  output.writeUInt16LE(1, 4)
  entry.directory.copy(output, 6)
  output.writeUInt32LE(frame.length, 14)
  output.writeUInt32LE(22, 18)
  frame.copy(output, 22)
  return output
}

/** Sample bounded rows from a large BI_RGB DIB, then apply its separately stored AND mask. */
async function sampleBitmap(cursor: Cursor, entry: Entry, pixelsStart: number, bits: 24 | 32, bottomUp: boolean, hasMask: boolean) {
  const { width, height } = entry
  const scale = Math.min(1, targetEdge / Math.max(width, height))
  const outWidth = Math.max(1, Math.round(width * scale)), outHeight = Math.max(1, Math.round(height * scale))
  const pixels = Buffer.alloc(outWidth * outHeight * 4)
  const sourceX = Array.from({ length: outWidth }, (_, x) => Math.floor((x + 0.5) * width / outWidth))
  const sampledRows = new Map<number, number>()
  for (let y = 0; y < outHeight; y++) {
    const sourceY = Math.floor((y + 0.5) * height / outHeight)
    sampledRows.set(bottomUp ? height - sourceY - 1 : sourceY, y)
  }
  if (!await cursor.advance(pixelsStart)) return undefined
  const stride = Math.ceil(width * bits / 32) * 4
  let hasAlpha = false
  for (let row = 0; row < height; row++) {
    const targetY = sampledRows.get(row)
    if (targetY === undefined && (bits === 24 || hasAlpha)) {
      if (!await cursor.advance(cursor.position + stride)) return undefined
      continue
    }
    const colors = await cursor.take(stride)
    if (!colors) return undefined
    if (bits === 32 && !hasAlpha) {
      for (let x = 0; x < width; x++) if (colors[x * 4 + 3]) { hasAlpha = true; break }
    }
    if (targetY === undefined) continue
    for (const [x, source] of sourceX.entries()) {
      const from = source * (bits / 8), to = 4 * (targetY * outWidth + x)
      pixels[to] = colors[from + 2]!
      pixels[to + 1] = colors[from + 1]!
      pixels[to + 2] = colors[from]!
      pixels[to + 3] = bits === 32 ? colors[from + 3]! : 255
    }
  }
  // With any intrinsic alpha Chromium ignores the entire AND plane, even for pixels
  // whose own alpha is zero. Legacy bitmaps express transparency in the AND plane.
  if (bits === 32 && !hasAlpha) for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
  if (hasMask && !hasAlpha) {
    const maskStride = Math.ceil(width / 32) * 4
    for (let row = 0; row < height; row++) {
      const targetY = sampledRows.get(row)
      if (targetY === undefined) {
        if (!await cursor.advance(cursor.position + maskStride)) return undefined
        continue
      }
      const mask = await cursor.take(maskStride)
      if (!mask) return undefined
      for (const [x, source] of sourceX.entries()) {
        if (mask[source >> 3]! & (0x80 >> (source & 7))) pixels[4 * (targetY * outWidth + x) + 3] = 0
      }
    }
  }
  return rgbaPng(outWidth, outHeight, pixels)
}

async function readFrame(cursor: Cursor, entry: Entry, encode: Encode, budget: number) {
  const prefix = await cursor.take(8)
  if (!prefix) return undefined
  if (prefix.equals(pngMagic)) {
    if (entry.size > budget) return undefined
    const tail = await cursor.take(entry.size - prefix.length)
    if (!tail) return undefined
    const png = Buffer.concat([prefix, tail])
    return validPng(png, entry) ? encode(png, 'image/png') : undefined
  }
  const headerSize = prefix.readUInt32LE()
  if (!dibHeaders.has(headerSize) || entry.size < headerSize) return undefined
  const rest = await cursor.take(headerSize - prefix.length)
  if (!rest) return undefined
  const dib = Buffer.concat([prefix, rest])
  const core = headerSize === 12
  const width = core ? dib.readUInt16LE(4) : dib.readInt32LE(4)
  const height = core ? dib.readUInt16LE(6) : dib.readInt32LE(8)
  const bits = dib.readUInt16LE(core ? 10 : 14)
  const compression = core ? 0 : dib.readUInt32LE(16)
  if (dib.readUInt16LE(core ? 8 : 12) !== 1 || width !== entry.width || Math.abs(height) !== entry.height * 2
    || ![1, 4, 8, 16, 24, 32].includes(bits)
    || (compression !== 0 && !([3, 6].includes(compression) && [16, 32].includes(bits)))) return undefined
  const colorsUsed = core ? 0 : dib.readUInt32LE(32)
  if (bits <= 8 && colorsUsed > 2 ** bits) return undefined
  const palette = colorsUsed || (bits <= 8 ? 2 ** bits : 0)
  const masks = compression && headerSize === 40 ? (compression === 6 ? 16 : 12) : 0
  const pixelsOffset = headerSize + masks + palette * (core ? 3 : 4)
  const colorsEnd = pixelsOffset + Math.ceil(width * bits / 32) * 4 * entry.height
  const maskEnd = colorsEnd + Math.ceil(width / 32) * 4 * entry.height
  const hasMask = entry.size >= maskEnd
  if (!hasMask && (bits !== 32 || entry.size !== colorsEnd)) return undefined
  const frameSize = hasMask ? maskEnd : colorsEnd
  if ((Math.max(width, entry.height) <= targetEdge || (bits !== 24 && bits !== 32) || compression) && frameSize <= budget) {
    const data = await cursor.take(frameSize - headerSize)
    if (!data) return undefined
    return encode(singleFrameIco(entry, Buffer.concat([dib, data])), 'image/x-icon')
  }
  if (compression || (bits !== 24 && bits !== 32)) return undefined
  const png = await sampleBitmap(cursor, entry, entry.offset + pixelsOffset, bits, height > 0, hasMask)
  return png && encode(png, 'image/png')
}

export async function readIcoFavicon(header: Uint8Array, reader: Reader, encodeIcon: Encode, maxBufferedBytes: number): Promise<string | undefined> {
  if (header.length !== 6 || header[0] || header[1] || header[2] !== 1 || header[3]) return undefined
  const count = header[4]! + 256 * header[5]!
  if (!count) return undefined
  const cursor = new Cursor(reader)
  const directory = await cursor.take(16 * count)
  if (!directory) return undefined
  // The on-wire directory already owns every size and offset. Keep only three
  // 16-bit numbers per entry, including at the format's maximum count of 65,535.
  const order = new Uint16Array(count)
  const ranks = new Uint16Array(count)
  const offsetOf = (index: number) => directory.readUInt32LE(16 * index + 12)
  let admitted = 0
  for (let index = 0; index < count; index++) {
    const row = 16 * index
    if (directory[row + 3] || offsetOf(index) < cursor.position || directory.readUInt32LE(row + 8) < 12) continue
    const width = directory[row] || 256, height = directory[row + 1] || 256
    const distance = Math.max(Math.abs(width - targetEdge), Math.abs(height - targetEdge))
    ranks[index] = distance * 2 + Number(Math.min(width, height) < targetEdge)
    order[admitted++] = index
  }
  const byOffset = order.subarray(0, admitted).sort((a, b) => offsetOf(a) - offsetOf(b) || ranks[a]! - ranks[b]!)
  const bestRemaining = new Uint16Array(admitted)
  const noRank = 0xffff
  let remainingRank = noRank, groupOffset = Infinity, nextOffset = Infinity
  for (let i = admitted - 1; i >= 0; i--) {
    const index = byOffset[i]!, offset = offsetOf(index)
    if (offset !== groupOffset) {
      nextOffset = groupOffset
      groupOffset = offset
    }
    // An overlapping declaration must not consume a later independent frame.
    if (directory.readUInt32LE(16 * index + 8) > nextOffset - offset) ranks[index] = noRank
    remainingRank = Math.min(remainingRank, ranks[index]!)
    bestRemaining[i] = remainingRank
  }
  let bestRank = noRank, selected: string | undefined
  for (let i = 0; i < admitted && bestRank > bestRemaining[i]!; i++) {
    const index = byOffset[i]!, rank = ranks[index]!, offset = offsetOf(index)
    if (rank >= bestRank || offset < cursor.position) continue
    if (!await cursor.advance(offset)) break
    const row = directory.subarray(16 * index, 16 * (index + 1))
    const entry = { directory: row, width: row[0] || 256, height: row[1] || 256, size: row.readUInt32LE(8), offset }
    const encoded = await readFrame(cursor, entry, encodeIcon, maxBufferedBytes)
    if (encoded) {
      selected = encoded
      bestRank = rank
    }
  }
  return selected
}
