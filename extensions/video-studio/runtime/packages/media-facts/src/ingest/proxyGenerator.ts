// SPDX-License-Identifier: MPL-2.0
import { atomicOutput, commandOutput, lines, localPath, toolsFrom } from '../toolchain/process.ts'
import { listedVideoEncoders } from '../toolchain/hwEncoderProbe.ts'
import { stat } from 'node:fs/promises'

export async function generateProxy(toolchain: unknown, sourcePath: unknown, outputPath: unknown, encoder: unknown,
  onProgress?: (outputUs: number) => void, signal?: AbortSignal) {
  const tools = toolsFrom(toolchain)
  if (typeof encoder !== 'string' || !listedVideoEncoders(' V..... ' + encoder + ' ').includes(encoder)) throw new Error('不支持的代理编码器')
  return atomicOutput(outputPath, async temp => {
    const args = ['-nostdin', '-v', 'error', '-i', localPath(sourcePath), '-map', '0:V:0', '-map', '0:a:0?',
      '-vf', "scale=-2:'min(480,ih)',fps=30,format=yuv420p", '-c:v', encoder, '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', temp]
    for await (const line of lines(commandOutput(tools.ffmpegPath, args, signal))) {
      if (line.startsWith('out_time_us=')) {
        const us = Number(line.slice(12))
        if (Number.isSafeInteger(us) && us >= 0) onProgress?.(us)
      }
    }
    if (!(await stat(temp)).size) throw new Error('代理文件为空')
  })
}
