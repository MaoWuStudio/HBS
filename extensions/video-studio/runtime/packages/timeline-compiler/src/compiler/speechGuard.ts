// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'

export const microseconds = z.int().nonnegative()
export const interval = z.strictObject({ startUs: microseconds, endUs: microseconds })
  .refine(v => v.endUs >= v.startUs, '区间终点早于起点')
export type Interval = { readonly startUs: number; readonly endUs: number }

export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const result: Interval[] = []
  for (const span of [...intervals].sort((a, b) => a.startUs - b.startUs)) {
    if (span.endUs === span.startUs) continue
    const previous = result.at(-1)
    if (previous && previous.endUs >= span.startUs) {
      result[result.length - 1] = { startUs: previous.startUs, endUs: Math.max(previous.endUs, span.endUs) }
    } else {
      result.push(span)
    }
  }
  return result
}

const settings = z.strictObject({
  preGuardUs: microseconds.default(90_000), postGuardUs: microseconds.default(120_000),
})
export function protectSpeech(input: unknown, assetDurationUs: unknown, options: unknown = {}): Interval[] {
  const duration = microseconds.parse(assetDurationUs)
  const { preGuardUs, postGuardUs } = settings.parse(options)
  return mergeIntervals(interval.array().parse(input).filter(i => i.endUs > i.startUs && i.startUs < duration)
    .map(i => ({ startUs: Math.max(0, i.startUs - preGuardUs), endUs: Math.min(duration, i.endUs + postGuardUs) })))
}
