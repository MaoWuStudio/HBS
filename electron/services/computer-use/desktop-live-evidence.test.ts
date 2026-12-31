// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { stableLiveClicks } from './desktop-live-evidence'

async function pictureWithColor(color: readonly [number, number, number], ...centres: number[]) {
  const pixels = Buffer.alloc(100 * 50 * 3)
  for (const x of centres) {
    for (let y = 21; y < 29; y++) {
      for (let u = x - 4; u < x + 4; u++) pixels.set(color, 3 * (y * 100 + u))
    }
  }
  const bytes = await encodeFixture({ pixels, raw: { width: 100, height: 50, channels: 3 } })
  return { data: bytes.toString('base64'), width: 100, height: 50 }
}

async function picture(...centres: number[]) {
  return pictureWithColor([0, 255, 48], ...centres)
}

describe('evidence for local window input', () => {
  it('accepts a distant change for plain clicks only and checks all points against the native image', async () => {
    const before = await picture(20)
    const after = await picture(20, 80)
    const click = { action: 'click', point: [200, 500] }
    expect(await stableLiveClicks(before, after, after, click)).toBe(true)
    expect(await stableLiveClicks(before, after, await picture(22, 80), click)).toBe(false)
    expect(await stableLiveClicks(before, after, after, { ...click, action: 'drag' })).toBe(false)
    expect(await stableLiveClicks(before, after, after, { batch: [click, { ...click, point: [800, 500] }] })).toBe(false)
    expect(await stableLiveClicks(before, after, after, { ...click, point: [500, 500] })).toBe(false)
    expect(await stableLiveClicks(before, after, { ...after, width: 300 }, click)).toBe(false)
  })

  it('measures local patch contrast across all RGB channels for pure-red and pure-blue targets', async () => {
    const click = { action: 'click', point: [200, 500] }
    for (const color of [[255, 0, 0], [0, 0, 255]] as const) {
      const before = await pictureWithColor(color, 20)
      const after = await pictureWithColor(color, 20, 80)
      expect(await stableLiveClicks(before, after, after, click)).toBe(true)
      expect(await stableLiveClicks(before, after, await pictureWithColor(color, 22, 80), click)).toBe(false)
      expect(await stableLiveClicks(before, after, after, { ...click, point: [500, 500] })).toBe(false)
    }
  })
})
