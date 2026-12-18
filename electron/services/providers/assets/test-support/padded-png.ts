// SPDX-License-Identifier: MPL-2.0
import { crc32 } from 'node:zlib'

/** A decodable one-pixel PNG with an ancillary chunk of the requested byte size. */
export function paddedPng(byteLength: number): Buffer {
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  if (byteLength < pixel.length + 12) throw new Error('PNG fixture is too small.')
  const chunk = Buffer.alloc(byteLength - pixel.length)
  chunk.writeUInt32BE(chunk.length - 12)
  chunk.write('npAd', 4)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return Buffer.concat([pixel.subarray(0, -12), chunk, pixel.subarray(-12)])
}
