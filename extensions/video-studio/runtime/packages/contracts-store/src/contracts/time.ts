// SPDX-License-Identifier: MPL-2.0
import { decode, natural, positiveInt, rateSchema } from './schema.ts'
import type { Contract } from './schema.ts'

/** Nonnegative safe integer on the microsecond time base. */
export type Microseconds = number
export type RationalRate = Contract<typeof rateSchema>
export const parseRationalRate = (value: unknown): RationalRate => decode(rateSchema, value)
export const RATE_23_976 = Object.freeze({ num: 24_000, den: 1001 })
export const RATE_29_97 = Object.freeze({ num: 30_000, den: 1001 })
export const RATE_30 = Object.freeze({ num: 30, den: 1 })
export const RATE_60 = Object.freeze({ num: 60, den: 1 })
export const TICKS_PER_SECOND = 120_000n
const US_PER_SECOND = 1_000_000n

function nearest(numerator: bigint, denominator: bigint) {
  return (numerator + denominator / 2n) / denominator
}

export function secToUs(sec: unknown): Microseconds {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) throw new RangeError('秒数必须有限且非负')
  return natural.parse(Math.round(sec * 1_000_000))
}

export function usToSec(us: unknown): number {
  return natural.parse(us) / 1_000_000
}

export function frameIndexToUs(frameIndex: unknown, rate: unknown): Microseconds {
  const { num, den } = parseRationalRate(rate)
  const numerator = BigInt(natural.parse(frameIndex)) * US_PER_SECOND * BigInt(den)
  return natural.parse(Number(nearest(numerator, BigInt(num))))
}

export function usToNearestFrame(us: unknown, rate: unknown): number {
  const { num, den } = parseRationalRate(rate)
  const numerator = BigInt(natural.parse(us)) * BigInt(num)
  return natural.parse(Number(nearest(numerator, US_PER_SECOND * BigInt(den))))
}

export function usToTicks(us: unknown): bigint {
  return nearest(BigInt(natural.parse(us)) * TICKS_PER_SECOND, US_PER_SECOND)
}

export function ticksToUs(ticks: unknown): Microseconds {
  if (typeof ticks !== 'bigint' || ticks < 0n) throw new RangeError('ticks 必须为非负整数')
  return natural.parse(Number(nearest(ticks * US_PER_SECOND, TICKS_PER_SECOND)))
}

export function usToAudioSampleSpan(startUs: unknown, endUs: unknown, sampleRate: unknown) {
  const start = natural.parse(startUs)
  const end = natural.parse(endUs)
  if (start > end) throw new RangeError('采样区间终点早于起点')
  const rate = BigInt(positiveInt.parse(sampleRate))
  const sampleAt = (us: number) => natural.parse(Number(BigInt(us) * rate / US_PER_SECOND))
  const startSample = sampleAt(start)
  const endSample = sampleAt(end)
  return { startSample, endSample, sampleCount: endSample - startSample }
}
