// SPDX-License-Identifier: MPL-2.0
import markDataUrl from '@/assets/brand/hongbaoshu-mark.png?inline'

export const LOGO_SIZE = 1024
export const INK_ORIGIN = { x: 504, y: 790 }

export interface InkShape {
  x: number
  y: number
  width: number
  height: number
  cx: number
  cy: number
  ux: number
  uy: number
  radius: number
  base: number
  index: number
  pixels: ImageData
}

type Region = { id: number; count: number; cx: number; cy: number; x0: number; y0: number; x1: number; y1: number }
export type Pigment = readonly [number, number, number]
export interface LogoMotionAssets {
  book: HTMLCanvasElement | OffscreenCanvas
  inverseBook: HTMLCanvasElement | OffscreenCanvas
  shapes: readonly InkShape[]
  red: Pigment
}

export function motionCanvas(width: number, height = width) {
  const canvas = typeof document === 'undefined' ? new OffscreenCanvas(width, height) : document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The product activity mark requires a 2D canvas')
  return { canvas, context }
}

export const clampUnit = (value: number) => Math.max(0, Math.min(1, value))
export function smoothUnit(value: number) {
  const t = clampUnit(value)
  return t * t * (3 - 2 * t)
}

// Transparent space between the approved mark's ink and dry-brush pages.
// Only partitions existing pixels; it does not redraw the brand silhouette.
function pageBoundary(x: number) {
  const points = [[0, 640], [278, 640], [410, 718], [493, 790], [515, 790], [600, 710], [740, 640], [1024, 640]]
  for (let i = 1; i < points.length; i++) {
    if (x > points[i][0]) continue
    const [a, b] = points[i - 1], [c, d] = points[i]
    return b + (d - b) * (x - a) / (c - a)
  }
  return 640
}

function closestRegion(x: number, y: number, regions: readonly Region[]) {
  let distance = Infinity, owner = 0
  regions.forEach((region, index) => {
    const dx = Math.max(region.x0 - x, 0, x - region.x1)
    const dy = Math.max(region.y0 - y, 0, y - region.y1)
    const candidate = dx * dx + dy * dy + .012 * ((x - region.cx) ** 2 + (y - region.cy) ** 2)
    if (candidate < distance) { distance = candidate; owner = index }
  })
  return owner
}

function prepareMark(image: HTMLImageElement | ImageBitmap): LogoMotionAssets {
  const size = LOGO_SIZE
  const original = motionCanvas(size)
  original.context.drawImage(image, 0, 0, size, size)
  const pixels = original.context.getImageData(0, 0, size, size).data
  const boundary = Float64Array.from({ length: size }, (_, x) => pageBoundary(x))
  const ink = new Uint8Array(size * size), seeds = new Uint8Array(size * size)
  const labels = new Int32Array(size * size).fill(-1), queue = new Int32Array(size * size)
  const regions: Region[] = [], redTotals = [0, 0, 0, 0]
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const at = y * size + x, i = at * 4
    if (!pixels[i + 3] || y >= boundary[x]) continue
    ink[at] = 1
    if (pixels[i + 3] >= 32 && pixels[i] - pixels[i + 1] > 32 && pixels[i] - pixels[i + 2] > 38) seeds[at] = 1
    if (pixels[i + 3] >= 128 && pixels[i] - pixels[i + 1] > 75) {
      for (let c = 0; c < 3; c++) redTotals[c] += pixels[i + c] * pixels[i + 3]
      redTotals[3] += pixels[i + 3]
    }
  }
  for (let start = 0; start < seeds.length; start++) {
    if (!seeds[start] || labels[start] !== -1) continue
    const id = regions.length
    let head = 0, tail = 1, count = 0, sx = 0, sy = 0, x0 = size, y0 = size, x1 = 0, y1 = 0
    labels[start] = id; queue[0] = start
    while (head < tail) {
      const at = queue[head++], y = Math.floor(at / size), x = at - y * size
      count++; sx += x; sy += y
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
      for (let yy = Math.max(0, y - 1); yy <= Math.min(size - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(size - 1, x + 1); xx++) {
          const next = yy * size + xx
          if (seeds[next] && labels[next] === -1) { labels[next] = id; queue[tail++] = next }
        }
      }
    }
    regions.push({ id, count, cx: sx / count, cy: sy / count, x0, y0, x1, y1 })
  }
  // Small dry-brush flecks follow the nearest main mark, without losing pixels.
  const main = regions.filter((region) => region.count >= 150)
  if (!main.length || !redTotals[3]) throw new Error('Could not prepare the approved product mark')
  const owners = regions.map((region) => {
    const index = main.indexOf(region)
    return index < 0 ? closestRegion(region.cx, region.cy, main) : index
  })
  const pixelOwner = new Int16Array(size * size).fill(-1), bounds = main.map((region) => ({ ...region }))
  for (let at = 0; at < ink.length; at++) {
    if (!ink[at]) continue
    const x = at % size, y = Math.floor(at / size)
    const owner = labels[at] >= 0 ? owners[labels[at]] : closestRegion(x, y, main)
    pixelOwner[at] = owner
    const bound = bounds[owner]
    bound.x0 = Math.min(bound.x0, x); bound.y0 = Math.min(bound.y0, y)
    bound.x1 = Math.max(bound.x1, x); bound.y1 = Math.max(bound.y1, y)
  }
  const shapes = bounds.map((bound) => new ImageData(bound.x1 - bound.x0 + 1, bound.y1 - bound.y0 + 1))
  const bookPixels = new ImageData(size, size), inversePixels = new ImageData(size, size)
  for (let at = 0; at < ink.length; at++) {
    const i = at * 4
    if (!pixels[i + 3]) continue
    const owner = pixelOwner[at]
    if (owner >= 0) {
      const bound = bounds[owner], x = at % size, y = Math.floor(at / size)
      const target = ((y - bound.y0) * shapes[owner].width + x - bound.x0) * 4
      for (let c = 0; c < 4; c++) shapes[owner].data[target + c] = pixels[i + c]
    } else {
      for (let c = 0; c < 4; c++) bookPixels.data[i + c] = inversePixels.data[i + c] = pixels[i + c]
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2]
      if (Math.max(r, g, b) - Math.min(r, g, b) < 48 && (r + g + b) / 3 < 170) {
        inversePixels.data[i] = 247; inversePixels.data[i + 1] = 241; inversePixels.data[i + 2] = 231
      }
    }
  }
  const book = motionCanvas(size), inverseBook = motionCanvas(size)
  book.context.putImageData(bookPixels, 0, 0); inverseBook.context.putImageData(inversePixels, 0, 0)
  return {
    book: book.canvas, inverseBook: inverseBook.canvas,
    red: [redTotals[0] / redTotals[3], redTotals[1] / redTotals[3], redTotals[2] / redTotals[3]],
    shapes: bounds.map((bound, index) => {
      const dx = bound.cx - INK_ORIGIN.x, dy = bound.cy - INK_ORIGIN.y, radius = Math.hypot(dx, dy)
      return { x: bound.x0, y: bound.y0, width: shapes[index].width, height: shapes[index].height, cx: bound.cx, cy: bound.cy, ux: dx / radius, uy: dy / radius, radius, base: smoothUnit((bound.cy - 540) / 160), index, pixels: shapes[index] }
    }),
  }
}

let prepared: Promise<LogoMotionAssets> | undefined
let decoding: Promise<HTMLImageElement> | undefined

/** Share the inline browser decode with native-pixel painters only while it is in flight. */
export function loadProductLogoMotionImage() {
  if (!decoding) {
    decoding = (async () => {
      const image = new Image()
      image.src = markDataUrl
      await image.decode()
      return image
    })().finally(() => { decoding = undefined })
  }
  return decoding
}

/** Shared immutable geometry; per-instance drawing buffers belong to the renderer. */
export function loadProductLogoMotionAssets() {
  if (!prepared) {
    prepared = (async () => {
      if (typeof document === 'undefined') {
        // The same bundled PNG is available without network access in the worker
        // and in a packaged file:// window.
        const bytes = Uint8Array.fromBase64(markDataUrl.slice(markDataUrl.indexOf(',') + 1))
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        try { return prepareMark(bitmap) } finally { bitmap.close() }
      }
      // Inline asset also keeps canvas readable in the packaged file:// renderer.
      return prepareMark(await loadProductLogoMotionImage())
    })().catch((error: unknown) => { prepared = undefined; throw error })
  }
  return prepared
}
