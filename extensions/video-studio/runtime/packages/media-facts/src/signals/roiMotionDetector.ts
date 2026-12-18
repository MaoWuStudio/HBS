// SPDX-License-Identifier: MPL-2.0
import { commandOutput, localPath, positive, record, toolsFrom } from '../toolchain/process.ts'

interface Roi { x: number; y: number; w: number; h: number }
const full: Roi = { x: 0, y: 0, w: 1, h: 1 }
function normalized(input: unknown): Roi {
  const r = record(input)
  const { x, y, w, h } = r
  if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number'
    || !(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1)) throw new RangeError('ROI 超出画面')
  return { x, y, w, h }
}
export interface GrayFrame { readonly pixels: Uint8Array; readonly width: number; readonly height: number; readonly ptsUs: number }
export interface MotionSample { readonly ptsUs: number; readonly motionScore: number; readonly avgLuma: number; readonly isBlack: boolean }

export function measureMotion(frame: GrayFrame, previous?: GrayFrame): MotionSample {
  if (frame.pixels.length !== positive(frame.width, '宽度') * positive(frame.height, '高度')
    || previous && (previous.width !== frame.width || previous.height !== frame.height)) throw new RangeError('灰度帧尺寸不匹配')
  let sum = 0, changed = 0
  const data = frame.pixels
  for (let i = 0; i < data.length; i++) {
    sum += data[i]!
    if (previous && Math.abs(data[i]! - previous.pixels[i]!) >= 18) changed++
  }
  const avgLuma = sum / data.length
  return { ptsUs: frame.ptsUs, motionScore: changed / data.length, avgLuma, isBlack: avgLuma < 12 }
}
export async function* decodeGrayFrames(toolchain: unknown, sourcePath: unknown,
  video: { width: number; height: number; rotationDeg: number; videoIndex: number; ptsUs: readonly number[] },
  roi: unknown = full, signal?: AbortSignal, smooth = true): AsyncGenerator<GrayFrame> {
  const tools = toolsFrom(toolchain)
  const rect = normalized(roi)
  const swap = Math.abs(video.rotationDeg) % 180 === 90
  const sourceW = positive(swap ? video.height : video.width, '视频宽度')
  const sourceH = positive(swap ? video.width : video.height, '视频高度')
  const w = Math.max(1, Math.floor(sourceW * rect.w)), h = Math.max(1, Math.floor(sourceH * rect.h))
  const x = Math.floor(sourceW * rect.x), y = Math.floor(sourceH * rect.y)
  const width = 400, height = Math.max(2, 2 * Math.round(width * h / w / 2))
  const filters = ['format=gray', 'crop=' + [w, h, x, y].join(':'), 'scale=' + width + ':' + height, ...(smooth ? ['gblur=sigma=3'] : []), 'format=gray']
  const args = ['-nostdin', '-v', 'error', '-i', localPath(sourcePath), '-map', '0:' + video.videoIndex, '-an', '-vf', filters.join(','),
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']
  let pixels = Buffer.allocUnsafe(width * height), used = 0, index = 0
  for await (const chunk of commandOutput(tools.ffmpegPath, args, signal)) {
    let offset = 0
    while (offset < chunk.length) {
      const len = Math.min(pixels.length - used, chunk.length - offset)
      chunk.copy(pixels, used, offset, offset + len)
      used += len; offset += len
      if (used === pixels.length) {
        const ptsUs = video.ptsUs[index++]
        if (ptsUs === undefined) throw new Error('解码帧超出 PTS 索引')
        yield { pixels, width, height, ptsUs }
        pixels = Buffer.allocUnsafe(width * height); used = 0
      }
    }
  }
  if (used || index !== video.ptsUs.length) throw new Error('解码帧数与 PTS 索引不一致')
}
