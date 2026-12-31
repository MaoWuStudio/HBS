// SPDX-License-Identifier: MPL-2.0

type Sample = { at: number; pixels: Uint32Array }
type Tile = { pixels: Uint32Array; left: number; top: number }

// Only compare pixels from the same shared surface, before JPEG compression.
// A crop preserves the relative position of the change centre. It never
// supplies coordinates to Computer Use or replaces the current frame.
function changedTile(pixels: Uint32Array, latest: Uint32Array, width: number, height: number): Tile | 'redraw' | undefined {
  let l = width, r = -1, t = height, b = -1
  const w = Math.floor(width / 2), h = Math.floor(height / 2)
  for (let i = 0; i < latest.length; i++) {
    if (pixels[i] === latest[i]) continue
    const x = i % width, y = Math.floor(i / width)
    l = Math.min(l, x)
    r = Math.max(r, x)
    t = Math.min(t, y)
    b = Math.max(b, y)
    // A navigation or a large redraw cannot be represented by a local crop.
    if (r - l + 1 > w || b - t + 1 > h) return 'redraw'
  }
  if (r < 0) return
  // Keep the entire difference in view even if it touches a screen edge.
  const left = Math.max(r + 1 - w, Math.min(l, Math.floor((l + r + 1) / 4)))
  const top = Math.max(b + 1 - h, Math.min(t, Math.floor((t + b + 1) / 4)))
  return { pixels, left, top }
}

/** Lifetime is one capture source. The rolling history spans one second
 * of the negotiated duplex clock, including changes between audio packets. */
export class LiveFrameChanges {
  private samples: Sample[] = []
  private width = 0
  private height = 0

  clear() {
    this.samples = []
  }

  expire(now: number) {
    while (this.samples.length && now - this.samples[0]!.at >= 1000) this.samples.shift()
  }

  capture(latest: Uint32Array, width: number, height: number, now: number) {
    if (width !== this.width || height !== this.height) {
      this.clear()
      this.width = width
      this.height = height
    }
    this.expire(now)
    const tiles: Tile[] = []
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const sample = this.samples[i]!
      const tile = changedTile(sample.pixels, latest, width, height)
      if (tile === 'redraw') {
        this.samples.splice(0, i + 1)
        break
      }
      if (tile) tiles.unshift(tile)
    }
    this.samples.push({ at: now, pixels: latest })
    if (!tiles.length) return
    const w = Math.floor(width / 2), h = Math.floor(height / 2)
    const columns = Math.ceil(Math.sqrt(tiles.length))
    const rows = Math.ceil(tiles.length / columns)
    const sheet = document.createElement('canvas')
    sheet.width = columns * (w + 6) - 6
    sheet.height = rows * (h + 6) - 6
    const ctx = sheet.getContext('2d')
    if (!ctx) throw new Error('live_canvas_unavailable')
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, sheet.width, sheet.height)
    const image = ctx.createImageData(w, h)
    const result = new Uint32Array(image.data.buffer)
    for (const [i, tile] of tiles.entries()) {
      for (let y = 0; y < h; y++) {
        const from = (tile.top + y) * width + tile.left
        result.set(tile.pixels.subarray(from, from + w), y * w)
      }
      ctx.putImageData(image, i % columns * (w + 6), Math.floor(i / columns) * (h + 6))
    }
    return sheet
  }
}
