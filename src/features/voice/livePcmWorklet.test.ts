// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Processor {
  port: { onmessage: (event: { data: string; ports: object[] }) => void }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
}

describe('Live audio rendering thread', () => {
  let Playback: new () => Processor
  let frame = 0
  const report = vi.fn()
  const input = { onmessage: (_: { data: unknown }) => {}, postMessage: vi.fn(), close: vi.fn() }

  beforeEach(async () => {
    vi.resetModules()
    frame = 0
    vi.stubGlobal('sampleRate', 48_000)
    vi.stubGlobal('currentFrame', 0)
    vi.stubGlobal('AudioWorkletProcessor', class { port = { postMessage: report } })
    vi.stubGlobal('registerProcessor', (name: string, type: new () => Processor) => {
      if (name === 'hbs-live-pcm-playback') Playback = type
    })
    await import('./livePcmWorklet')
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

  function start() {
    const processor = new Playback()
    processor.port.onmessage({ data: 'attach', ports: [input] })
    expect(input.postMessage).toHaveBeenCalledWith('ready')
    let sequence = 0
    return {
      processor,
      send(pcm: Int16Array) {
        input.onmessage({ data: { type: 'pcm', pcm, sequence: ++sequence, rate: 24_000, playbackId: 3 } })
      },
      cut() { input.onmessage({ data: { type: 'cut', sequence: ++sequence } }) },
      render(length: number) {
        const out = new Float32Array(length)
        for (let offset = 0; offset < length; offset += 128) {
          const quantum = out.subarray(offset, offset + 128)
          expect(processor.process([], [[quantum]])).toBe(true)
          frame += quantum.length
          vi.stubGlobal('currentFrame', frame)
        }
        return out
      },
    }
  }

  it('does not add a second prebuffer when the producer arrives 5 ms late', () => {
    const player = start()
    player.send(new Int16Array(480).fill(8192))
    const output = player.render(48 * 120)
    expect(output.subarray(0, 48 * 95).every(v => v === 0)).toBe(true)
    expect(output[48 * 110]).toBe(0.25)
    expect(output[48 * 119]).toBe(0)
    player.send(new Int16Array(480).fill(8192))
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ startAt: 0.12, endAt: 0.14 }))
    expect(player.render(128)[100]).toBe(0.25)
  })

  it('keeps the same 44.1 kHz samples across uneven packet boundaries', () => {
    vi.stubGlobal('sampleRate', 44_100)
    const pcm = Int16Array.from({ length: 24000 }, (_, i) => Math.sin(i / 13) * 10000)
    function render(width: number) {
      frame = 0
      vi.stubGlobal('currentFrame', frame)
      const player = start()
      for (let i = 0; i < pcm.length; i += width) player.send(pcm.subarray(i, i + width))
      const startFrame = Math.round(0.095 * 44100)
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ endAt: (startFrame + 44100) / 44100 }))
      return player.render(startFrame + 44100)
    }
    const split = render(503)
    const single = render(pcm.length)
    expect(split.every((value, i) => value === single[i])).toBe(true)
  })

  it('grows a wrapped queue without dropping speech, cuts immediately and accepts the next turn', () => {
    const player = start()
    player.send(new Int16Array(24_000).fill(8192))
    player.render(48 * 595)
    player.send(new Int16Array(11_000).fill(-8192))
    player.send(new Int16Array(24_000).fill(16384))
    const samples = player.render(47_000)
    expect(samples[23999]).toBe(0.25)
    expect(samples[24005]).toBe(-0.25)
    expect(samples[46005]).toBe(0.5)
    player.cut()
    expect(report).toHaveBeenLastCalledWith({ type: 'cut', sequence: 4, at: frame / 48000 })
    expect(player.render(128).every(v => v === 0)).toBe(true)
    player.send(new Int16Array(2400).fill(-16384))
    expect(player.render(48 * 100).at(-1)).toBe(-0.5)
    player.processor.port.onmessage({ data: 'flush', ports: [] })
    expect(player.render(256).every(v => v === 0)).toBe(true)
    player.processor.port.onmessage({ data: 'dispose', ports: [] })
    expect(input.close).toHaveBeenCalledOnce()
    expect(player.processor.process([], [])).toBe(false)
  })
})
