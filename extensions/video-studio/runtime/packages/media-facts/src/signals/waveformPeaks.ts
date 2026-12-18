// SPDX-License-Identifier: MPL-2.0
import { closeSync, openSync, writeSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { forPcmSamples } from './pcm.ts'

export type PeakRate = 240 | 24 | 4
type PeakSink = (rate: PeakRate, min: number, max: number, rms: number) => void

function accumulator() { return { min: 32767, max: -32768, power: 0, size: 0 } }
type Bucket = ReturnType<typeof accumulator>
function reset(b: Bucket) { b.min = 32767; b.max = -32768; b.power = 0; b.size = 0 }
function merge(target: Bucket, source: Bucket) {
  target.min = Math.min(target.min, source.min)
  target.max = Math.max(target.max, source.max)
  target.power += source.power
  target.size += source.size
}

/** Signed 16-bit little-endian interleaved PCM at 24 kHz. The sink receives complete bins incrementally. */
export async function computeWaveformPeaksFromStream(input: AsyncIterable<Uint8Array>, channels: number, sink: PeakSink) {
  const counts = { 240: 0, 24: 0, 4: 0 }
  const fine = accumulator()
  const medium = accumulator()
  const coarse = accumulator()
  const emit = (rate: PeakRate, b: Bucket) => {
    if (!b.size) return
    sink(rate, b.min, b.max, Math.round(Math.sqrt(b.power / b.size)))
    counts[rate]++
    reset(b)
  }
  function flushFine() {
    if (!fine.size) return
    merge(medium, fine)
    merge(coarse, fine)
    emit(240, fine)
    if (counts[240] % 10 === 0) emit(24, medium)
    if (counts[240] % 60 === 0) emit(4, coarse)
  }
  await forPcmSamples(input, channels, sample => {
    fine.min = Math.min(fine.min, sample)
    fine.max = Math.max(fine.max, sample)
    fine.power += sample * sample
    if (++fine.size === 100 * channels) flushFine()
  })
  flushFine()
  emit(24, medium)
  emit(4, coarse)
  return counts
}

function fileSink(path: string) {
  const fd = openSync(path, 'wx')
  const buffer = Buffer.allocUnsafe(6 * 4096)
  let used = 0
  function flush() {
    let written = 0
    while (written < used) written += writeSync(fd, buffer, written, used - written)
    used = 0
  }
  return {
    add(min: number, max: number, rms: number) {
      buffer.writeInt16LE(min, used)
      buffer.writeInt16LE(max, used + 2)
      buffer.writeUInt16LE(rms, used + 4)
      used += 6
      if (used === buffer.length) flush()
    },
    close() { try { flush() } finally { closeSync(fd) } },
  }
}

export async function writeWaveformPyramid(dir: string, input: AsyncIterable<Uint8Array>, channels: number) {
  const rates = [240, 24, 4] as const
  const sinks = new Map<PeakRate, ReturnType<typeof fileSink>>()
  try {
    for (const rate of rates) sinks.set(rate, fileSink(join(dir, 'peaks-' + rate + '.bin')))
    const counts = await computeWaveformPeaksFromStream(input, channels, (rate, min, max, rms) => sinks.get(rate)!.add(min, max, rms))
    const path = join(dir, 'waveform.json')
    await writeFile(path, JSON.stringify({
      version: 1, encoding: 's16le-min,s16le-max,u16le-rms',
      levels: rates.map(rate => ({ rate, count: counts[rate], file: 'peaks-' + rate + '.bin' }))
    }))
    return path
  } finally {
    for (const sink of sinks.values()) sink.close()
  }
}
