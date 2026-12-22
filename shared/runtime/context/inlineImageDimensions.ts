// SPDX-License-Identifier: MPL-2.0
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * Planning only. Read the size fields directly from an already materialized
 * base64 header without decoding image pixels or copying the payload. Provider
 * admission still validates the full file independently.
 */
export function inlineImageDimensions(data: string): { width: number; height: number } | undefined {
  if (!data.length || data.length % 4 !== 0) return
  const length = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
  const byte = (offset: number) => {
    if (offset >= length) return NaN
    const index = Math.floor(offset * 4 / 3)
    const left = ALPHABET.indexOf(data[index]!)
    const right = ALPHABET.indexOf(data[index + 1]!)
    if (left < 0 || right < 0) return NaN
    return (((left << 6) | right) >> (4 - 2 * (offset % 3))) & 255
  }
  const matches = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) if (byte(offset + i) !== text.charCodeAt(i)) return false
    return true
  }
  const be16 = (pos: number) => byte(pos) * 256 + byte(pos + 1)
  const be32 = (pos: number) => be16(pos) * 65_536 + be16(pos + 2)
  const le16 = (pos: number) => byte(pos) + byte(pos + 1) * 256
  const le24 = (pos: number) => le16(pos) + byte(pos + 2) * 65_536
  const size = (width: number, height: number) => width > 0 && height > 0 ? { width, height } : undefined

  if (length >= 33 && matches(0, '\x89PNG\r\n\x1a\n') && be32(8) === 13 && matches(12, 'IHDR')) {
    return size(be32(16), be32(20))
  }
  if (length >= 14 && (matches(0, 'GIF87a') || matches(0, 'GIF89a'))) return size(le16(6), le16(8))
  if (length >= 25 && matches(0, 'RIFF') && matches(8, 'WEBP')) {
    if (length >= 30 && matches(12, 'VP8X')) return size(le24(24) + 1, le24(27) + 1)
    if (length >= 30 && matches(12, 'VP8 ') && matches(23, '\x9d\x01\x2a')) {
      return size(le16(26) & 0x3fff, le16(28) & 0x3fff)
    }
    if (matches(12, 'VP8L') && byte(20) === 0x2f) {
      const bits = le16(21) + le16(23) * 65_536
      if (Number.isFinite(bits)) return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1)
    }
  }
  // Skip JPEG metadata segments by their declared lengths up to the first SOF.
  if (be16(0) !== 0xffd8) return
  let offset = 2
  while (offset < length && byte(offset) === 0xff) {
    do { offset++ } while (byte(offset) === 0xff)
    const marker = byte(offset++)
    if (marker === 0xda || marker === 0xd9) return
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    const segmentLength = be16(offset)
    if (!(segmentLength >= 2 && offset + segmentLength <= length)) return
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return segmentLength >= 8 ? size(be16(offset + 5), be16(offset + 3)) : undefined
    }
    offset += segmentLength
  }
}
