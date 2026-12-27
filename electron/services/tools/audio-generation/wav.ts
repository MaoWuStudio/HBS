// SPDX-License-Identifier: MPL-2.0
import { VideoGenerationError } from '../video-generation/video-lifecycle'

/** Read the actual PCM duration. A model's target or billable length may differ. */
export function wavInfo(bytes: Buffer) {
  const invalid = () => new VideoGenerationError('audio_invalid_result', '音频不是可播放的 WAV 文件。')
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
    || bytes.readUInt32LE(4) + 8 !== bytes.length) throw invalid()
  let channels = 0, sampleRate = 0, frame = 0
  for (let i = 12; i + 8 <= bytes.length;) {
    const id = bytes.toString('ascii', i, i + 4)
    const size = bytes.readUInt32LE(i + 4)
    i += 8
    if (i + size > bytes.length) throw invalid()
    if (id === 'fmt ') {
      if (size < 16 || ![1, 3].includes(bytes.readUInt16LE(i))) throw invalid()
      channels = bytes.readUInt16LE(i + 2)
      sampleRate = bytes.readUInt32LE(i + 4)
      frame = bytes.readUInt16LE(i + 12)
      const bits = bytes.readUInt16LE(i + 14)
      if (!sampleRate || !channels || ![8, 16, 24, 32].includes(bits) || frame !== channels * bits / 8
        || bytes.readUInt32LE(i + 8) !== sampleRate * frame) throw invalid()
    }
    if (id === 'data') {
      if (!frame || !size || size % frame) throw invalid()
      return { channels, sampleRate, durationSec: size / frame / sampleRate }
    }
    i += size + size % 2
  }
  throw invalid()
}
