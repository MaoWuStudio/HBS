// SPDX-License-Identifier: MPL-2.0
import { interval, mergeIntervals, microseconds } from './speechGuard.ts'

export type GainKeyframe = { readonly outputTimeUs: number; readonly gainDb: number }
export function gainAt(keys: readonly GainKeyframe[], t: number) {
  const right = keys.findIndex(k => k.outputTimeUs >= t)
  if (right < 0) return keys.at(-1)?.gainDb ?? 0
  const b = keys[right]!
  const a = keys[right - 1]
  if (!a) return b.gainDb
  return a.gainDb + (b.gainDb - a.gainDb) * (t - a.outputTimeUs) / (b.outputTimeUs - a.outputTimeUs)
}
export function duckingEnvelope(input: unknown, trackStartUs: unknown, trackEndUs: unknown): GainKeyframe[] {
  const start = microseconds.parse(trackStartUs)
  const end = microseconds.parse(trackEndUs)
  if (end < start) throw new RangeError('背景音轨区间无效')
  const speech = mergeIntervals(interval.array().parse(input))
  const attack = 250_000
  const release = 350_000
  const keys: GainKeyframe[] = []
  function add(t: number, gainDb: number) {
    if (keys.at(-1)?.outputTimeUs === t) keys.pop()
    keys.push({ outputTimeUs: t, gainDb })
  }
  for (let i = 0; i < speech.length; i++) {
    const current = speech[i]!
    const prev = speech[i - 1]
    if (prev && current.startUs - prev.endUs < attack + release) {
      const gap = current.startUs - prev.endUs
      add(prev.endUs + Math.round(gap * release / (release + attack)), -12 + 12 * gap / (release + attack))
    } else {
      if (prev) add(prev.endUs + release, 0)
      add(current.startUs - attack, 0)
    }
    add(current.startUs, -12)
    add(current.endUs, -12)
  }
  if (speech.length) add(speech.at(-1)!.endUs + release, 0)
  const result = [{ outputTimeUs: start, gainDb: gainAt(keys, start) }, ...keys.filter(k => k.outputTimeUs > start && k.outputTimeUs < end)]
  if (end > start) result.push({ outputTimeUs: end, gainDb: gainAt(keys, end) })
  return result
}
