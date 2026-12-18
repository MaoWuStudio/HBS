// SPDX-License-Identifier: MPL-2.0
import { forPcmSamples } from './pcm.ts'
import { positive } from '../toolchain/process.ts'

// Iterative radix-2 FFT of one Hann-windowed frame.
function spectrum(real: Float64Array, imag: Float64Array) {
  for (let i = 1, j = 0; i < real.length; i++) {
    let bit = real.length >> 1
    while (j & bit) { j ^= bit; bit >>= 1 }
    j ^= bit
    if (i < j) { const tmp = real[i]!; real[i] = real[j]!; real[j] = tmp }
  }
  for (let size = 2; size <= real.length; size *= 2) {
    const half = size >> 1
    for (let k = 0; k < half; k++) {
      const angle = -2 * Math.PI * k / size
      const c = Math.cos(angle), s = Math.sin(angle)
      for (let i = k; i < real.length; i += size) {
        const j = i + half
        const x = c * real[j]! - s * imag[j]!, y = s * real[j]! + c * imag[j]!
        real[j] = real[i]! - x; imag[j] = imag[i]! - y
        real[i] = real[i]! + x; imag[i] = imag[i]! + y
      }
    }
  }
}

export async function detectBeatGrid(input: AsyncIterable<Uint8Array>, channels: number, sampleRate: number) {
  positive(sampleRate, '采样率')
  const size = 1024, hop = size / 2
  const buffer = new Float64Array(size), hann = Float64Array.from(buffer, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1)))
  const real = new Float64Array(size), imag = new Float64Array(size), previous = new Float64Array(hop)
  const beatGridUs: number[] = []
  let used = 0, samples = 0, mix = 0, mean = 0, lastFlux = 0, beforeFlux = 0, lastThreshold = 0
  await forPcmSamples(input, channels, (sample, channel) => {
    mix += sample / (channels * 32768)
    if (channel !== channels - 1) return
    buffer[used++] = mix; mix = 0; samples++
    if (used !== size) return
    for (let i = 0; i < size; i++) real[i] = buffer[i]! * hann[i]!
    imag.fill(0); spectrum(real, imag)
    let flux = 0
    for (let i = 0; i < hop; i++) {
      const magnitude = Math.hypot(real[i]!, imag[i]!)
      flux += Math.max(0, magnitude - previous[i]!)
      previous[i] = magnitude
    }
    if (lastFlux > lastThreshold && lastFlux >= beforeFlux && lastFlux > flux) {
      beatGridUs.push(Math.round((samples - size) * 1_000_000 / sampleRate))
    }
    lastThreshold = mean * 1.5 + 0.00001
    mean += (flux - mean) * (1 - Math.exp(-hop / sampleRate / 0.25))
    beforeFlux = lastFlux; lastFlux = flux
    buffer.copyWithin(0, hop); used = hop
  })
  return beatGridUs
}
