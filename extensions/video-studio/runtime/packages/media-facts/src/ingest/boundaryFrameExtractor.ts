// SPDX-License-Identifier: MPL-2.0
import { stat } from 'node:fs/promises'
import { atomicOutput, commandText, localPath, toolsFrom } from '../toolchain/process.ts'

export async function extractBoundaryFrame(toolchain: unknown, sourcePath: unknown, outputPath: unknown, ptsUs: unknown,
  signal?: AbortSignal) {
  if (typeof ptsUs !== 'number' || !Number.isSafeInteger(ptsUs) || ptsUs < 0) throw new RangeError('帧时间戳无效')
  const tools = toolsFrom(toolchain)
  return atomicOutput(outputPath, async temp => {
    await commandText(tools.ffmpegPath, ['-nostdin', '-v', 'error', '-ss', (ptsUs / 1_000_000).toFixed(6), '-i', localPath(sourcePath),
      '-map', '0:V:0', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-update', '1', temp], signal)
    if (!(await stat(temp)).size) throw new Error('该时间戳没有可解码帧')
  })
}
