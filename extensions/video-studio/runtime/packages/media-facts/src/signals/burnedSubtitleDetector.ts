// SPDX-License-Identifier: MPL-2.0
import type { GrayFrame } from './roiMotionDetector.ts'

// Accumulate scan-line evidence across uniformly sampled frames; glyph text may change while its baseline is stable.
export class SubtitleEvidence {
  private rows?: Uint32Array
  private count = 0

  add({ pixels, width, height }: GrayFrame) {
    if (!Number.isSafeInteger(width) || width < 2 || !Number.isSafeInteger(height) || height < 1 || pixels.length !== width * height) {
      throw new RangeError('字幕采样帧尺寸无效')
    }
    this.rows ??= new Uint32Array(height)
    if (this.rows.length !== height) throw new RangeError('采样画面高度不一致')
    const band = Math.floor(height * 0.82)
    let background = 0
    const density = (y: number) => {
      let edges = 0
      for (let i = y * width + 1; i < (y + 1) * width; i++) if (Math.abs(pixels[i]! - pixels[i - 1]!) >= 36) edges++
      return edges / (width - 1)
    }
    const reference = Math.floor(height * 0.60)
    for (let y = reference; y < band; y++) background += density(y)
    background /= Math.max(1, band - reference)
    for (let y = band; y < height; y++) {
      if (density(y) >= Math.max(0.055, background * 1.6)) this.rows[y] = this.rows[y]! + 1
    }
    this.count++
  }

  result() {
    let first = -1, active = 0, strength = 0
    const rows = this.rows ?? []
    for (let y = 0; y < rows.length; y++) {
      const support = rows[y]! / this.count
      if (support >= 0.50) { if (first < 0) first = y; active++; strength += support }
    }
    const hasBurnedInSubtitles = active >= Math.max(2, Math.ceil(rows.length * 0.007))
    return {
      hasBurnedInSubtitles, confidence: hasBurnedInSubtitles ? strength / active : 0,
      recommendedBottomCropRatio: hasBurnedInSubtitles ? Math.min(0.20, (rows.length - first + 1) / rows.length) : 0
    }
  }
}
