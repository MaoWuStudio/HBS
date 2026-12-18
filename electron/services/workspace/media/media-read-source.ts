// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'

/** No shell, playlists, network protocols or input filenames from the model. */
export function decodeLocalMedia(program: 'ffprobe' | 'ffmpeg', args: string[], signal: AbortSignal, writesFile = false): Promise<Buffer> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['-v', 'error', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,mp3,wav,flac,ogg,aac', ...args],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal })
    const chunks: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      // Inline data URLs must total less than 512 MiB after base64 encoding.
      if (size * 4 / 3 >= 512 * 1024 * 1024) {
        child.kill()
        reject(new Error('请求超出 Responses 内联媒体上限。'))
      } else chunks.push(chunk)
    })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0 || (!writesFile && !chunks.length)) reject(new Error('本地媒体解码失败，请检查 FFmpeg 和文件格式。'))
      else resolve(Buffer.concat(chunks))
    })
  })
}

/** Only probe a Host-authorized immutable original, never an untrusted path. */
export async function probeMediaReadSource(path: string, signal: AbortSignal) {
  const probe = await decodeLocalMedia('ffprobe', ['-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic,timed_thumbnails,still_image:stream_side_data=rotation:stream_tags=rotate',
    '-of', 'json', '-i', path], signal)
  const parsed: unknown = JSON.parse(probe.toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || !('streams' in parsed) || !Array.isArray(parsed.streams)
    || !('format' in parsed) || !parsed.format || typeof parsed.format !== 'object' || !('duration' in parsed.format)) {
    throw new Error('无法读取媒体参数。')
  }
  const duration = Number(parsed.format.duration)
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('无法确认媒体时长。')
  // Match FFmpeg's 0:V:0 selector, which skips album artwork and thumbnails.
  const video = parsed.streams.find(stream => stream?.codec_type === 'video'
    && !stream.disposition?.attached_pic && !stream.disposition?.timed_thumbnails && !stream.disposition?.still_image)
  const hasAudio = parsed.streams.some(stream => stream?.codec_type === 'audio')
  return { duration, video, hasAudio }
}
