// SPDX-License-Identifier: MPL-2.0
import { parseRationalRate } from '../../../contracts-store/src/contracts/time.ts'
import { positive } from '../toolchain/process.ts'
import { forPcmSamples } from './pcm.ts'

export async function detectAudioPeaks(input: AsyncIterable<Uint8Array>, channels: number, sampleRate: number, frameRate: unknown,
  thresholds = { open: 0.06, close: 0.035 }) {
  positive(channels, '声道数')
  positive(sampleRate, '采样率')
  const rate = parseRationalRate(frameRate)
  if (!(thresholds.open > thresholds.close && thresholds.open <= 1 && thresholds.close >= 0)) throw new RangeError('静音滞回阈值无效')
  const period = sampleRate * rate.den
  if (!Number.isSafeInteger(period + rate.num)) throw new RangeError('分数采样网格超出精度范围')
  const channelPeaks: number[][] = Array.from({ length: channels }, () => [])
  const channelRms: number[][] = Array.from({ length: channels }, () => [])
  const peak = new Float64Array(channels)
  const power = new Float64Array(channels)
  const speechSpansUs: { startUs: number; endUs: number }[] = []
  const silenceSpansUs: typeof speechSpansUs = []
  let phase = 0
  let samples = 0
  let count = 0
  let open = false
  const time = (n: number) => Number(BigInt(n) * 1_000_000n / BigInt(sampleRate))
  function flush() {
    if (!count) return
    let energy = 0
    for (let c = 0; c < channels; c++) {
      const rms = Math.sqrt(power[c]! / count)
      channelRms[c]!.push(rms)
      channelPeaks[c]!.push(peak[c]!)
      energy = Math.max(energy, rms)
    }
    open = open ? energy >= thresholds.close : energy >= thresholds.open
    const spans = open ? speechSpansUs : silenceSpansUs
    const startUs = time(samples - count)
    const endUs = time(samples)
    const last = spans.at(-1)
    if (last && last.endUs === startUs) last.endUs = endUs
    else spans.push({ startUs, endUs })
    peak.fill(0); power.fill(0); count = 0
  }
  await forPcmSamples(input, channels, (sample, channel) => {
    const v = sample / 32768
    peak[channel] = Math.max(peak[channel]!, Math.abs(v))
    power[channel] = power[channel]! + v * v
    if (channel === channels - 1) {
      count++; samples++; phase += rate.num
      if (phase >= period) { phase %= period; flush() }
    }
  })
  flush()
  return { channelPeaks, channelRms, speechSpansUs, silenceSpansUs }
}
