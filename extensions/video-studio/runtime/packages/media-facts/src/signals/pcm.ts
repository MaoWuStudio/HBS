// SPDX-License-Identifier: MPL-2.0
import { commandOutput, localPath, positive, toolsFrom } from '../toolchain/process.ts'

export async function forPcmSamples(input: AsyncIterable<Uint8Array>, channels: number,
  sample: (value: number, channel: number) => void) {
  positive(channels, '声道数')
  let low = -1
  let channel = 0
  let frames = 0
  for await (const bytes of input) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('PCM 流需要字节块')
    for (let i = 0; i < bytes.length;) {
      if (low < 0) low = bytes[i++]!
      if (i === bytes.length) break
      const value = (low | bytes[i++]! << 8) << 16 >> 16
      low = -1
      sample(value, channel)
      if (++channel === channels) { channel = 0; frames++ }
    }
  }
  if (low >= 0 || channel !== 0) throw new Error('PCM 在采样帧中间结束')
  return frames
}

export function pcmFromFile(toolchain: unknown, source: unknown, streamIndex: number, channels: number, sampleRate: number,
  signal?: AbortSignal) {
  const tools = toolsFrom(toolchain)
  return commandOutput(tools.ffmpegPath, ['-nostdin', '-v', 'error', '-i', localPath(source), '-map', '0:' + streamIndex, '-vn',
    '-af', 'aresample=' + positive(sampleRate, '采样率') + ':first_pts=0',
    '-ac', String(positive(channels, '声道数')), '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'], signal)
}
