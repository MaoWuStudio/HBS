// SPDX-License-Identifier: MPL-2.0
type Edge = 16 | 32 | 256

// Pillow's bitmap_format='bmp' stores one 40-byte DIB header followed by BGRA pixels.
// All pixels are opaque; these 32-bit ICO frames do not need a separate AND mask.
function bitmapFrame(edge: Edge): Buffer {
  const pixels = edge * edge * 4
  const frame = Buffer.alloc(40 + pixels)
  frame.writeUInt32LE(40, 0)
  frame.writeInt32LE(edge, 4)
  frame.writeInt32LE(edge * 2, 8)
  frame.writeUInt16LE(1, 12)
  frame.writeUInt16LE(32, 14)
  frame.writeUInt32LE(pixels, 20)
  frame.writeInt32LE(3780, 24)
  frame.writeInt32LE(3780, 28)
  const bgra = edge === 32 ? [82, 184, 13, 255] : edge === 16 ? [0, 0, 255, 255] : [255, 0, 0, 255]
  return frame.fill(Buffer.from(bgra), 40)
}

export function multiFrameIcon(edges: readonly Edge[], target = bitmapFrame(32)) {
  const directory = Buffer.alloc(6 + edges.length * 16)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(edges.length, 4)
  const frames: Buffer[] = []
  let offset = directory.length, targetEnd = 0
  for (const [i, edge] of edges.entries()) {
    const frame = edge === 32 ? target : bitmapFrame(edge)
    const entry = 6 + i * 16
    directory[entry] = directory[entry + 1] = edge === 256 ? 0 : edge
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(frame.length, entry + 8)
    directory.writeUInt32LE(offset, entry + 12)
    frames.push(frame)
    offset += frame.length
    if (edge === 32) targetEnd = offset
  }
  return { bytes: Buffer.concat([directory, ...frames]), target, targetEnd }
}
