// SPDX-License-Identifier: MPL-2.0
import { VideoGenerationError } from '../video-generation/video-lifecycle'
import { decodeLocalMedia } from '../../workspace/media/media-read-source'

/** Decode only the selected audio stream from a host-owned download. No URL or provider path reaches FFmpeg. */
export async function decodeGeneratedAudio(input: string, output: string, format: string, signal: AbortSignal) {
  const demuxer = format === 'opus' ? 'ogg' : format === 'm4a' ? 'mov' : format
  try {
    await decodeLocalMedia('ffmpeg', ['-xerror', '-f', demuxer, '-i', input, '-map', '0:a:0',
      '-map_metadata', '-1', '-c:a', 'pcm_s16le', '-f', 'wav', output], signal, true)
  } catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new VideoGenerationError('audio_decoder_unavailable', '需要 FFmpeg 才能解码此音频，请检查安装和 PATH。原任务未重新提交。')
    }
    throw new VideoGenerationError('audio_invalid_result', '无法解码生成的音频，请检查工作流输出格式和 FFmpeg。')
  }
}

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
      if (size < 16) throw invalid()
      let format = bytes.readUInt16LE(i)
      // FFmpeg emits WAVE_FORMAT_EXTENSIBLE for high sample rates and multichannel PCM.
      if (format === 0xfffe) {
        if (size < 40 || bytes.readUInt16LE(i + 16) < 22 || bytes.toString('hex', i + 28, i + 40) !== '00001000800000aa00389b71') throw invalid()
        format = bytes.readUInt32LE(i + 24)
      }
      if (format !== 1 && format !== 3) throw invalid()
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
