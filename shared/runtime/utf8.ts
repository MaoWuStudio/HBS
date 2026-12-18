// SPDX-License-Identifier: MPL-2.0
function nextUnicodeScalar(value: string, index: number): { codePoint: number; width: number } {
  const first = value.charCodeAt(index)
  if (first >= 0xd800 && first <= 0xdbff) {
    const second = value.charCodeAt(index + 1)
    if (second >= 0xdc00 && second <= 0xdfff) {
      return {
        codePoint: 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00),
        width: 2,
      }
    }
    return { codePoint: 0xfffd, width: 1 }
  }
  if (first >= 0xdc00 && first <= 0xdfff) return { codePoint: 0xfffd, width: 1 }
  return { codePoint: first, width: 1 }
}

function unicodeScalarByteLength(codePoint: number): number {
  return codePoint <= 0x7f
    ? 1
    : codePoint <= 0x7ff
      ? 2
      : codePoint <= 0xffff
        ? 3
        : 4
}

export function utf8CodePointBytes(leadingByte: number): number {
  return leadingByte < 0x80 ? 1 : leadingByte < 0xe0 ? 2 : leadingByte < 0xf0 ? 3 : 4
}

export function utf8ByteLength(value: string): number {
  let length = 0
  for (let index = 0; index < value.length;) {
    const scalar = nextUnicodeScalar(value, index)
    index += scalar.width
    length += unicodeScalarByteLength(scalar.codePoint)
  }
  return length
}

export function sliceUtf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes === Number.POSITIVE_INFINITY) return value
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
  let bytes = 0
  let index = 0
  while (index < value.length) {
    const scalar = nextUnicodeScalar(value, index)
    const scalarBytes = unicodeScalarByteLength(scalar.codePoint)
    if (bytes + scalarBytes > limit) break
    bytes += scalarBytes
    index += scalar.width
  }
  return index === value.length ? value : value.slice(0, index)
}

export function sliceUtf8Suffix(value: string, maxBytes: number): string {
  if (maxBytes === Number.POSITIVE_INFINITY) return value
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
  let bytes = 0
  let index = value.length
  while (index > 0) {
    let start = index - 1
    const last = value.charCodeAt(start)
    let codePoint = last
    if (last >= 0xdc00 && last <= 0xdfff && start > 0) {
      const first = value.charCodeAt(start - 1)
      if (first >= 0xd800 && first <= 0xdbff) {
        start -= 1
        codePoint = 0x10000 + ((first - 0xd800) << 10) + (last - 0xdc00)
      } else {
        codePoint = 0xfffd
      }
    } else if (last >= 0xd800 && last <= 0xdfff) {
      codePoint = 0xfffd
    }
    const scalarBytes = unicodeScalarByteLength(codePoint)
    if (bytes + scalarBytes > limit) break
    bytes += scalarBytes
    index = start
  }
  return index === 0 ? value : value.slice(index)
}

export function encodeUtf8(value: string): Uint8Array {
  const bytes = new Uint8Array(utf8ByteLength(value))
  let offset = 0
  for (let index = 0; index < value.length;) {
    const scalar = nextUnicodeScalar(value, index)
    const codePoint = scalar.codePoint
    index += scalar.width
    if (codePoint <= 0x7f) {
      bytes[offset++] = codePoint
    } else if (codePoint <= 0x7ff) {
      bytes[offset++] = 0xc0 | (codePoint >> 6)
      bytes[offset++] = 0x80 | (codePoint & 0x3f)
    } else if (codePoint <= 0xffff) {
      bytes[offset++] = 0xe0 | (codePoint >> 12)
      bytes[offset++] = 0x80 | ((codePoint >> 6) & 0x3f)
      bytes[offset++] = 0x80 | (codePoint & 0x3f)
    } else {
      bytes[offset++] = 0xf0 | (codePoint >> 18)
      bytes[offset++] = 0x80 | ((codePoint >> 12) & 0x3f)
      bytes[offset++] = 0x80 | ((codePoint >> 6) & 0x3f)
      bytes[offset++] = 0x80 | (codePoint & 0x3f)
    }
  }
  return bytes
}
