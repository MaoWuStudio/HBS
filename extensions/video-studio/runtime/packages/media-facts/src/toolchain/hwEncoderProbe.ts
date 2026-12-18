// SPDX-License-Identifier: MPL-2.0
import { commandText, localPath } from './process.ts'

export function listedVideoEncoders(list: unknown, platform: NodeJS.Platform = process.platform) {
  if (typeof list !== 'string') throw new TypeError('缺少编码器列表')
  const supported = new Set(Array.from(list.matchAll(/^\s*V[.A-Z]{5}\s+(\S+)\s/gm), match => match[1]))
  const order = platform === 'darwin' ? ['h264_videotoolbox', 'libopenh264']
    : ['h264_nvenc', 'h264_qsv', 'h264_amf', ...(platform === 'win32' ? ['h264_mf'] : []), 'libopenh264']
  return order.filter(name => supported.has(name))
}

export async function probeVideoEncoders(ffmpegPath: unknown, signal?: AbortSignal) {
  const exe = localPath(ffmpegPath)
  const list = await commandText(exe, ['-hide_banner', '-encoders'], signal)
  const available: string[] = []
  for (const encoder of listedVideoEncoders(list)) {
    try {
      await commandText(exe, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=64x64:d=0.04',
        '-frames:v', '1', '-pix_fmt', 'yuv420p', '-c:v', encoder, '-f', 'null', '-'], signal)
      available.push(encoder)
    } catch (error) {
      signal?.throwIfAborted()
      // Installed drivers can advertise an encoder but refuse to open a device.
      if (!(error instanceof Error) || !error.message.includes('退出码')) throw error
    }
  }
  return available
}
