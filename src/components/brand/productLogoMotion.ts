// SPDX-License-Identifier: MPL-2.0
import { INK_ORIGIN, LOGO_SIZE, clampUnit, loadProductLogoMotionAssets, motionCanvas, smoothUnit, type InkShape, type Pigment } from './productLogoMotionAssets'

// Accepted full-burst design: ~2.5 s flights, a complete new burst every 1.11 s.
const PERIOD_SECONDS = 3
const BURST_SPACING = .37
const GOLD: Pigment = [208, 160, 93]
const hash = (value: number) => { const n = Math.sin(value * 127.13 + 31.97) * 43758.5453; return n - Math.floor(n) }
type Surface = ReturnType<typeof motionCanvas>
type PaintShape = InkShape & { mask: Surface; gold: Surface; red: Surface; blend: Surface; output: Surface; isGold: boolean }
type Emission = { distance: number; scale: number; alpha: number; tailOpacity: number; headOpacity: number }

function prepareShape(shape: InkShape, resolution: number, red: Pigment): PaintShape {
  const source = shape.pixels.data, sums = [0, 0, 0, 0]
  for (let i = 0; i < source.length; i += 4) {
    if (!source[i + 3]) continue
    for (let c = 0; c < 3; c++) sums[c] += source[i + c] * source[i + 3]
    sums[3] += source[i + 3]
  }
  const average = sums.slice(0, 3).map((value) => value / sums[3])
  const luminosity = average[0] * .2126 + average[1] * .7152 + average[2] * .0722
  const isGold = average[1] / average[0] > .62
  const goldPixels = new ImageData(shape.width, shape.height), redPixels = new ImageData(shape.width, shape.height)
  for (let i = 0; i < source.length; i += 4) {
    const tone = source[i + 3] ? (source[i] * .2126 + source[i + 1] * .7152 + source[i + 2] * .0722) / luminosity : 1
    for (let c = 0; c < 3; c++) {
      goldPixels.data[i + c] = GOLD[c] * tone
      redPixels.data[i + c] = isGold ? red[c] * tone : source[i + c]
    }
    goldPixels.data[i + 3] = redPixels.data[i + 3] = 255
  }
  const width = Math.max(1, Math.ceil(shape.width * resolution / LOGO_SIZE))
  const height = Math.max(1, Math.ceil(shape.height * resolution / LOGO_SIZE))
  const temporary = motionCanvas(shape.width, shape.height)
  const resize = (data: ImageData) => {
    temporary.context.putImageData(data, 0, 0)
    const result = motionCanvas(width, height)
    result.context.imageSmoothingQuality = 'high'
    result.context.drawImage(temporary.canvas, 0, 0, width, height)
    return result
  }
  return { ...shape, isGold, mask: resize(shape.pixels), gold: resize(goldPixels), red: resize(redPixels), blend: motionCanvas(width, height), output: motionCanvas(width, height) }
}

function prepareGilt(book: HTMLCanvasElement | OffscreenCanvas) {
  const size = book.width
  const sample = motionCanvas(size)
  sample.context.drawImage(book, 0, 0)
  const pixels = sample.context.getImageData(0, 0, size, size).data
  const top = new Float32Array(size).fill(-1), bottom = new Float32Array(size).fill(-1)
  for (let x = 0; x < size; x++) for (let y = 0; y < size; y++) {
    if (pixels[(y * size + x) * 4 + 3] < 85) continue
    if (top[x] < 0) top[x] = y
    bottom[x] = y
  }
  const left: number[] = [], right: number[] = []
  for (let x = 0; x < size; x++) if (top[x] >= 0) (x < 504 / LOGO_SIZE * size ? left : right).push(x)
  const radius = Math.max(1, Math.round(3 * size / 512)), stride = Math.max(1, Math.round(size / 256))
  const smoothed = (values: Float32Array, x: number) => {
    const neighbors: number[] = []
    for (let j = Math.max(0, x - radius); j <= Math.min(size - 1, x + radius); j++) if (values[j] >= 0) neighbors.push(values[j])
    neighbors.sort((a, b) => a - b)
    return neighbors[Math.floor(neighbors.length / 2)]
  }
  const center = { x: 504 / LOGO_SIZE * size, y: 894 / LOGO_SIZE * size }
  const points = [center]
  const add = (xs: readonly number[], ys: Float32Array) => xs.forEach((x, i) => { if (i % stride === 0 || i === xs.length - 1) points.push({ x, y: smoothed(ys, x) }) })
  add([...left].reverse(), bottom); add(left, top); add(right, top); add([...right].reverse(), bottom); points.push(center)
  const segments: Array<{ x: number; y: number; dx: number; dy: number; length: number; distance: number }> = []
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy)
    if (length) { segments.push({ x: a.x, y: a.y, dx, dy, length, distance: total }); total += length }
  }
  const fields: Array<{ index: number; alpha: number; phase: number; edge: number }> = []
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const index = (y * size + x) * 4
    if (!pixels[index + 3]) continue
    let best = Infinity, phase = 0
    for (const segment of segments) {
      const t = clampUnit(((x - segment.x) * segment.dx + (y - segment.y) * segment.dy) / segment.length ** 2)
      const distance = (x - segment.x - t * segment.dx) ** 2 + (y - segment.y - t * segment.dy) ** 2
      if (distance < best) { best = distance; phase = (segment.distance + t * segment.length) / total }
    }
    fields.push({ index, alpha: pixels[index + 3], phase, edge: Math.exp(-best / (20 * (size / 512) ** 2)) })
  }
  return { ...motionCanvas(size), pixels: new ImageData(size, size), fields }
}

function emissionAt(shape: PaintShape, beat: number, wave: number): Emission | null {
  const seed = shape.index * 9.31 + wave * 4.17, base = shape.base
  const delay = .015 + .075 * hash(seed) + .020 * (1 - base) - .025 * base
  const duration = .82 + .09 * hash(seed + 13) + .05 * base
  const u = (beat - wave * BURST_SPACING - delay) / duration
  if (u <= 0 || u >= 1) return null
  const fadeStart = .43 + .04 * hash(seed + 29) + .03 * base
  const fade = smoothUnit((u - fadeStart) / (1 - fadeStart))
  const reach = shape.isGold ? 2.4 : 1 + .22 * (1 - .64 * base)
  return {
    distance: reach * (1 - (1 - u) ** (1.85 + .35 * hash(seed + 23) + .35 * base)),
    scale: .12 + .88 * smoothUnit(u / (.32 - .065 * base)), alpha: smoothUnit(u / .075),
    tailOpacity: 1 - fade ** (1.65 + .45 * base), headOpacity: 1 - fade ** (.65 + .20 * base),
  }
}

function paintPigment(shape: PaintShape, emission: Emission) {
  const { canvas, context } = shape.output
  const sx = canvas.width / shape.width, sy = canvas.height / shape.height
  const cx = shape.cx - shape.x, cy = shape.cy - shape.y
  const gradient = (target: Surface['context'], start: number, end: number) => target.createLinearGradient(
    (cx + shape.ux * start) * sx, (cy + shape.uy * start) * sy,
    (cx + shape.ux * end) * sx, (cy + shape.uy * end) * sy,
  )
  const radial = shape.radius * emission.distance
  const pigment = gradient(shape.blend.context, (65 - radial) / emission.scale, (230 - radial) / emission.scale)
  pigment.addColorStop(0, '#000'); pigment.addColorStop(.35, 'rgba(0,0,0,.76)'); pigment.addColorStop(.65, 'rgba(0,0,0,.22)'); pigment.addColorStop(1, 'rgba(0,0,0,0)')
  const blend = shape.blend.context
  blend.clearRect(0, 0, canvas.width, canvas.height); blend.drawImage(shape.gold.canvas, 0, 0)
  blend.globalCompositeOperation = 'destination-in'; blend.fillStyle = pigment; blend.fillRect(0, 0, canvas.width, canvas.height); blend.globalCompositeOperation = 'source-over'
  context.clearRect(0, 0, canvas.width, canvas.height)
  context.drawImage(shape.red.canvas, 0, 0); context.drawImage(shape.blend.canvas, 0, 0)
  context.globalCompositeOperation = 'destination-in'; context.drawImage(shape.mask.canvas, 0, 0)
  if (emission.tailOpacity < 1 || emission.headOpacity < 1) {
    const extent = Math.hypot(shape.width, shape.height) * .52, fade = gradient(context, -extent, extent)
    fade.addColorStop(0, `rgba(0,0,0,${emission.tailOpacity})`); fade.addColorStop(1, `rgba(0,0,0,${emission.headOpacity})`)
    context.fillStyle = fade; context.fillRect(0, 0, canvas.width, canvas.height)
  }
  context.globalCompositeOperation = 'source-over'
  return canvas
}

/** Only this instance owns mutable paint buffers; the source geometry is cached. */
export async function createProductLogoMotion(target: HTMLCanvasElement | OffscreenCanvas, pixelSize: number) {
  const assets = await loadProductLogoMotionAssets()
  const context = target.getContext('2d')
  if (!context) throw new Error('The product activity mark requires a 2D canvas')
  target.width = pixelSize; target.height = pixelSize
  const resize = (image: HTMLCanvasElement | OffscreenCanvas) => {
    const result = motionCanvas(pixelSize)
    result.context.imageSmoothingQuality = 'high'
    result.context.drawImage(image, 0, 0, pixelSize, pixelSize)
    return result.canvas
  }
  const book = resize(assets.book), inverseBook = resize(assets.inverseBook)
  const shapes = assets.shapes.map((shape) => prepareShape(shape, pixelSize, assets.red))
  const gilt = prepareGilt(book)
  const scale = pixelSize / LOGO_SIZE

  return {
    draw(seconds: number, inverse: boolean) {
      context.setTransform(1, 0, 0, 1, 0, 0); context.clearRect(0, 0, pixelSize, pixelSize); context.scale(scale, scale)
      const beat = seconds / PERIOD_SECONDS, launchBeat = beat / BURST_SPACING, phase = launchBeat % 1, cycle = Math.floor(launchBeat)
      for (let wave = cycle - Math.ceil(1.1 / BURST_SPACING); wave <= cycle + 1; wave++) for (const shape of shapes) {
        const emission = emissionAt(shape, beat, wave)
        if (!emission) continue
        context.save(); context.globalAlpha = emission.alpha
        context.translate(INK_ORIGIN.x + (shape.cx - INK_ORIGIN.x) * emission.distance, INK_ORIGIN.y + (shape.cy - INK_ORIGIN.y) * emission.distance)
        context.scale(emission.scale, emission.scale)
        context.drawImage(paintPigment(shape, emission), shape.x - shape.cx, shape.y - shape.cy, shape.width, shape.height)
        context.restore()
      }
      const pulse = .5 + .5 * Math.sin(launchBeat * Math.PI * 2), radius = 12 + 1.8 * pulse
      const halo = context.createRadialGradient(INK_ORIGIN.x, INK_ORIGIN.y - 3, 2, INK_ORIGIN.x, INK_ORIGIN.y - 3, 23)
      halo.addColorStop(0, 'rgba(226,181,95,.26)'); halo.addColorStop(1, 'rgba(226,181,95,0)')
      context.fillStyle = halo; context.beginPath(); context.arc(INK_ORIGIN.x, INK_ORIGIN.y - 3, 23, 0, Math.PI * 2); context.fill()
      context.fillStyle = '#d0a05d'; context.beginPath(); context.ellipse(INK_ORIGIN.x, INK_ORIGIN.y - 3, radius * .85, radius, 0, 0, Math.PI * 2); context.fill()
      context.fillStyle = 'rgba(247,217,154,.58)'; context.beginPath(); context.ellipse(INK_ORIGIN.x - 2, INK_ORIGIN.y - 6, 4.3, 5.7, 0, 0, Math.PI * 2); context.fill()
      context.drawImage(inverse ? inverseBook : book, 0, 0, LOGO_SIZE, LOGO_SIZE)
      const breath = .06 + .05 * Math.sin(Math.PI * phase) ** 2
      for (const field of gilt.fields) {
        const delta = (phase - field.phase + 1) % 1, near = Math.min(delta, 1 - delta)
        const front = Math.exp(-.5 * (near / .075) ** 2), tail = delta < .32 ? Math.exp(-delta / .13) * .30 : 0
        const light = clampUnit(front * .9 + tail), hot = front * field.edge * .25
        const coverage = clampUnit(breath * (.3 + .7 * field.edge) + light * (.30 + .70 * field.edge))
        gilt.pixels.data[field.index] = GOLD[0] + (255 - GOLD[0]) * hot
        gilt.pixels.data[field.index + 1] = GOLD[1] + (232 - GOLD[1]) * hot
        gilt.pixels.data[field.index + 2] = GOLD[2] + (169 - GOLD[2]) * hot
        gilt.pixels.data[field.index + 3] = field.alpha * coverage
      }
      gilt.context.putImageData(gilt.pixels, 0, 0)
      context.save(); context.globalAlpha = .35; context.filter = `blur(${9 * scale}px)`; context.drawImage(gilt.canvas, 0, 0, LOGO_SIZE, LOGO_SIZE); context.restore()
      context.drawImage(gilt.canvas, 0, 0, LOGO_SIZE, LOGO_SIZE)
    },
  }
}
