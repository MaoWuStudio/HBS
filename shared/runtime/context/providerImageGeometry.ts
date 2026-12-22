// SPDX-License-Identifier: MPL-2.0

type Size = Readonly<{ width: number; height: number }>

function roundEven(value: number): number {
  const whole = Math.floor(value)
  return value - whole === 0.5 && whole % 2 === 0 ? whole : Math.round(value)
}

// https://developers.openai.com/api/docs/guides/images-vision
// Apply the dimension limit before fitting the patch grid. A 30k limit is a
// rejection threshold, not a request to resample an original attachment.
export function openAIImagePatches(size: Size, maxEdge: number, cap: number): number {
  const scale = Math.min(1, maxEdge / Math.max(size.width, size.height))
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))
  const count = Math.ceil(width / 32) * Math.ceil(height / 32)
  if (count <= cap || cap === 30_000) return Math.min(count, cap)

  const perPixel = Math.sqrt(cap / (width * height))
  const shrink = 32 * Math.min(Math.floor(width * perPixel) / width, Math.floor(height * perPixel) / height)
  // An extreme aspect ratio can leave no whole patch on one axis.
  if (shrink <= 0) return cap
  const patches = (edge: number) => Math.ceil(Math.floor(edge * shrink) / 32)
  return Math.min(cap, patches(width) * patches(height))
}

// https://api-docs.deepseek.com/zh-cn/quick_start/token_usage/
// Flash 4.1 uses 14 px patches merged 3×3, one separator per row and two
// framing tokens. Portrait and landscape therefore have different costs.
export function deepSeekImageTokens({ width, height }: Size): number {
  const minScale = Math.max(1, Math.sqrt(295_936 / (width * height)))
  const w = Math.floor(width * minScale)
  const h = Math.floor(height * minScale)
  const tokens = Math.ceil(h / 42) * (Math.ceil(w / 42) + 1) + 2
  if (tokens <= 1024) return tokens

  // Solve rows * (columns + 1) <= 1022 at the original aspect ratio,
  // then round the resized dimensions down to full encoder patches.
  const aspect = h / w
  const columns = Math.sqrt(1022 / aspect + 0.25) - 0.5
  const rows = columns * aspect
  if (rows < 1 || columns < 1) return 1024
  const scale = Math.min(Math.floor(columns) * 42 / w, Math.floor(rows) * 42 / h)
  const groups = (edge: number) => Math.ceil(Math.floor(edge * scale / 14) / 3)
  return groups(h) * (groups(w) + 1) + 2
}

// https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
// Both limits apply after padding. Search in pixels, not rounded patch counts.
export function claudeImageTokens(size: Size, edge: number, budget: number): number {
  const long = Math.max(size.width, size.height)
  const aspect = long / Math.min(size.width, size.height)
  const count = (width: number) =>
    Math.ceil(width / 28) * Math.ceil(Math.max(1, roundEven(width / aspect)) / 28)
  let lo = 1
  let hi = Math.min(edge, long)
  if (count(hi) <= budget) return count(hi)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (count(mid) > budget) hi = mid
    else lo = mid
  }
  return count(lo)
}

// https://help.aliyun.com/zh/model-studio/vision
// Bailian rounds to the nearest grid first, then down/up at the area
// boundaries. The two extra tokens are vision_bos and vision_eos.
export function qwenImageTokens({ width, height }: Size, grid: number, min: number, max: number): number {
  const w = Math.max(1, roundEven(width / grid))
  const h = Math.max(1, roundEven(height / grid))
  const area = w * h
  if (area >= min && area <= max) return area + 2
  const scale = Math.sqrt((area < min ? min : max) / (width * height))
  const round = area < min ? Math.ceil : Math.floor
  const resized = Math.max(1, round(width * scale)) * Math.max(1, round(height * scale))
  return Math.min(max, resized) + 2
}
