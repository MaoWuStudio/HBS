// SPDX-License-Identifier: MPL-2.0
import { interval, mergeIntervals, microseconds } from './speechGuard.ts'
import type { Interval } from './speechGuard.ts'

/** Close short interior gaps, then remove isolated islands. Both passes use half-open intervals. */
export function morphSmoother(input: unknown, minCutUs: unknown, minClipUs: unknown): Interval[] {
  const gap = microseconds.parse(minCutUs)
  const island = microseconds.parse(minClipUs)
  let spans = mergeIntervals(interval.array().parse(input))
  const seen = new Set<string>()
  for (;;) {
    const signature = spans.map(s => s.startUs + ':' + s.endUs).join(',')
    if (seen.has(signature)) return spans
    seen.add(signature)
    const closed: Interval[] = []
    for (const span of spans) {
      const last = closed.at(-1)
      if (last && span.startUs - last.endUs < gap) {
        closed[closed.length - 1] = { startUs: last.startUs, endUs: span.endUs }
      } else {
        closed.push(span)
      }
    }
    spans = closed.filter(span => span.endUs - span.startUs >= island)
  }
}
