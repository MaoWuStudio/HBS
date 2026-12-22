// SPDX-License-Identifier: MPL-2.0
// Chromium MediaRecorder emits live WebM (unknown-size Segment/Clusters, 1 ms
// ticks, SimpleBlocks). Finalize only this private encoder's stream. Never
// parse a file supplied by the page. No transcoding or external binary needed.
function vint(bytes: Buffer, offset: number, id = false) {
  const first = bytes[offset]
  if (!first) throw new Error('browser_recording_webm_invalid')
  const length = Math.clz32(first) - 23
  if (offset + length > bytes.length) throw new Error('browser_recording_webm_truncated')
  let value = id ? first : first & (0xff >>> length)
  for (let i = 1; i < length; i++) value = value * 256 + bytes[offset + i]
  return { length, value }
}

export function finalizeWebm(bytes: Buffer, durationMs: number, stripAudio: boolean) {
  let offset = 0
  let durationOffset = 0
  let audioTrack = 0
  let trackEntry = 0
  let trackNumber = 0
  while (offset < bytes.length) {
    const id = vint(bytes, offset, true)
    const size = vint(bytes, offset + id.length)
    const start = offset + id.length + size.length
    const end = start + size.value
    if (id.value === 0x18538067 || id.value === 0x1f43b675 || id.value === 0x1654ae6b || id.value === 0xae) {
      if (id.value === 0xae) { trackEntry = offset; trackNumber = 0 }
      offset = start
      continue
    }
    if (end > bytes.length) throw new Error('browser_recording_webm_truncated')
    if (id.value === 0x1549a966) {
      // Add an 11-byte Duration element at the end of Segment Info.
      if (size.length !== 1 || size.value + 11 >= 127) throw new Error('browser_recording_webm_info_invalid')
      bytes[start - 1] += 11
      durationOffset = end
    }
    if (stripAudio) {
      if (id.value === 0xd7) trackNumber = bytes.readUIntBE(start, size.value)
      if (id.value === 0x83 && bytes[start] === 2 && trackNumber) {
        audioTrack = trackNumber
        // EBML Void preserves parent sizes and removes this TrackEntry entirely.
        bytes[trackEntry] = 0xec
      }
      if (id.value === 0xa3 && audioTrack && vint(bytes, start).value === audioTrack) {
        bytes[offset] = 0xec
        bytes.fill(0, start, end)
      }
    }
    offset = end
  }
  if (!durationOffset || (stripAudio && !audioTrack)) throw new Error('browser_recording_webm_tracks_invalid')
  const duration = Buffer.alloc(11)
  duration.writeUInt16BE(0x4489)
  duration[2] = 0x88
  duration.writeDoubleBE(durationMs, 3)
  return Buffer.concat([bytes.subarray(0, durationOffset), duration, bytes.subarray(durationOffset)])
}
