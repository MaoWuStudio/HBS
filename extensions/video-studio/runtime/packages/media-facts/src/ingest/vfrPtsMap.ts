// SPDX-License-Identifier: MPL-2.0
import { commandOutput, lines, localPath, positive } from '../toolchain/process.ts'

export function decimalUs(input: unknown) {
  if (typeof input !== 'string') throw new TypeError('无效的时间戳')
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(input)
  if (!match) throw new TypeError('无效的时间戳 ' + input)
  const digits = match[3] ?? ''
  const whole = BigInt(match[2]!) * 1_000_000n + BigInt(digits.padEnd(6, '0').slice(0, 6))
  const rounded = whole + (Number(digits[6] ?? '0') >= 5 ? 1n : 0n)
  const us = Number(match[1] ? -rounded : rounded)
  if (!Number.isSafeInteger(us)) throw new RangeError('时间戳超出安全整数范围')
  return us
}

export async function readVfrPtsMap(ffprobePath: unknown, sourcePath: unknown, streamIndex: number, originUs: number,
  signal?: AbortSignal) {
  positive(streamIndex + 1, '视频流下标')
  const args = ['-v', 'error', '-select_streams', String(streamIndex), '-show_frames',
    '-show_entries', 'frame=key_frame,best_effort_timestamp_time,pts_time,pkt_dts_time', '-of', 'compact=p=0:nk=0', localPath(sourcePath)]
  const ptsUs: number[] = []
  const keyframesUs: number[] = []
  for await (const line of lines(commandOutput(localPath(ffprobePath), args, signal))) {
    const fields = Object.fromEntries(line.split('|').map(entry => entry.split('=')))
    if (fields.key_frame === undefined) continue
    const raw = [fields.best_effort_timestamp_time, fields.pts_time, fields.pkt_dts_time].find(t => t && t !== 'N/A')
    if (!raw) throw new Error('视频帧缺少显示时间戳')
    const pts = decimalUs(raw) - originUs
    // Discard decoder preroll outside the container presentation interval.
    if (pts < 0) continue
    if (!Number.isSafeInteger(pts) || pts < (ptsUs.at(-1) ?? 0)) throw new Error('显示时间戳无效或逆序')
    ptsUs.push(pts)
    if (fields.key_frame === '1') keyframesUs.push(pts)
  }
  return { ptsUs, keyframesUs }
}

export function intervalsVary(ptsUs: readonly number[], tickUs: number) {
  if (ptsUs.length < 3) return false
  let min = Infinity
  let max = -Infinity
  for (let i = 1; i < ptsUs.length; i++) {
    const step = ptsUs[i]! - ptsUs[i - 1]!
    min = Math.min(min, step)
    max = Math.max(max, step)
  }
  // Rounding constant frame boundaries to container ticks can produce two adjacent tick lengths.
  return max - min > Math.ceil(tickUs) + 1
}
