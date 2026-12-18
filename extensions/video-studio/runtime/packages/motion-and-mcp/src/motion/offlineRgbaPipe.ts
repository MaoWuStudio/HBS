// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { frameIndexToUs, usToNearestFrame } from '../../../contracts-store/src/index.ts'
import type { RationalRate } from '../../../contracts-store/src/index.ts'
import { listedVideoEncoders } from '../../../media-facts/src/index.ts'

export interface FrameRasterizer {
  render(timeSec: number): Promise<Uint8Array>
  close(): Promise<void>
}
export interface RasterSpec {
  width: number
  height: number
  durationUs: number
  fpsRate: RationalRate
}

export async function* frames(renderer: FrameRasterizer, spec: RasterSpec, signal?: AbortSignal) {
  const count = Math.max(1, usToNearestFrame(spec.durationUs, spec.fpsRate))
  for (let i = 0; i < count; i++) {
    signal?.throwIfAborted()
    const bytes = await renderer.render(frameIndexToUs(i, spec.fpsRate) / 1e6)
    if (bytes.byteLength !== spec.width * spec.height * 4) throw Error('RGBA 帧尺寸不符')
    yield bytes
  }
}

async function encodeFrames(
  renderer: FrameRasterizer,
  spec: RasterSpec,
  ffmpeg: string,
  args: string[],
  signal?: AbortSignal,
) {
  try {
    signal?.throwIfAborted()
    const child = spawn(
      ffmpeg,
      [
        '-nostdin',
        '-v',
        'error',
        '-n',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        '-s',
        spec.width + 'x' + spec.height,
        '-r',
        spec.fpsRate.num + '/' + spec.fpsRate.den,
        '-i',
        'pipe:0',
        ...args,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, signal },
    )
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (s: string) => {
      stderr += s
    })
    const exited = new Promise<void>((ok, fail) => {
      child.once('error', fail)
      child.once('close', (code) => (code === 0 ? ok() : fail(Error('动效抽帧编码失败 ' + stderr))))
    })
    const feed = pipeline(Readable.from(frames(renderer, spec, signal)), child.stdin, { signal })
    try {
      await Promise.all([exited, feed])
    } catch (error) {
      child.kill()
      await Promise.allSettled([exited, feed])
      throw error
    }
  } finally {
    await renderer.close()
  }
}

// Preserve alpha for editable draft tracks and for the compiler's multi-layer compositor.
export function rasterizeCard(
  renderer: FrameRasterizer,
  spec: RasterSpec,
  ffmpeg: string,
  destination: string,
  signal?: AbortSignal,
) {
  return encodeFrames(
    renderer,
    spec,
    ffmpeg,
    ['-an', '-c:v', 'qtrle', '-pix_fmt', 'argb', '-f', 'mov', destination],
    signal,
  )
}

/** Composite a standalone card straight from the RGBA pipe, preserving the background audio. */
export async function compositeCard(
  renderer: FrameRasterizer,
  spec: RasterSpec,
  ffmpeg: string,
  background: string,
  destination: string,
  encoder: string,
  signal?: AbortSignal,
) {
  if (!listedVideoEncoders(' V..... ' + encoder + ' ').includes(encoder)) {
    await renderer.close()
    throw Error('不支持的媒体编码器')
  }
  return encodeFrames(
    renderer,
    spec,
    ffmpeg,
    [
      '-i',
      background,
      '-filter_complex',
      '[1:v][0:v]overlay=eof_action=pass:repeatlast=0:format=auto,format=yuv420p[video]',
      '-map',
      '[video]',
      '-map',
      '1:a?',
      '-c:v',
      encoder,
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      destination,
    ],
    signal,
  )
}
