// SPDX-License-Identifier: MPL-2.0
import {
  INK_ORIGIN, LOGO_SIZE, clampUnit, loadProductLogoMotionAssets, loadProductLogoMotionImage, motionCanvas, smoothUnit,
  type InkShape, type Pigment,
} from './productLogoMotionAssets'

type Surface = ReturnType<typeof motionCanvas>
type Context = Surface['context']

export const CELEBRATION_STAGE_SCALE = 1.75
const STAGE_SIZE = Math.round(LOGO_SIZE * CELEBRATION_STAGE_SCALE) // 1792
const OFFSET_X = Math.round(LOGO_SIZE * 0.375) // 384 (symmetrical horizontal headroom)
const OFFSET_Y = Math.round(LOGO_SIZE * 0.5) // 512 (generous upward headroom)
const SPINE = INK_ORIGIN.x
const GOLD: Pigment = [226, 174, 88]
const SPARK_PALETTE = ['#e5b55d', '#f4d38a', '#cf5c36', '#e07248', '#d8a24f'] as const

// Continuous asynchronous ink emitter:
// High-velocity explosive jet at t=0 (~3-4x faster launch & density) smoothly
// decelerating into a lively steady continuous fountain.
const CRUISE_STROKE_RATE = 18 // strokes / sec in steady cruise
const SURGE_STROKE_COUNT = 72 // extra strokes in one explosive burst
const SURGE_STROKE_TAU = 0.52 // decay constant (s) -> ~138/s extra at t=0 (~156/s total)
const MAX_STROKE_LIFE = 1.15

const CRUISE_SPARK_RATE = 24 // flecks / sec in steady cruise
const SURGE_SPARK_COUNT = 115 // extra flecks in one explosive burst
const SURGE_SPARK_TAU = 0.46 // decay constant (s) -> ~250/s extra at t=0 (~274/s total)
const MAX_SPARK_LIFE = 0.95

const hash = (seed: number) => {
  const n = Math.sin(seed * 127.13 + 31.97) * 43758.5453
  return n - Math.floor(n)
}

interface BurstShape extends InkShape {
  mask: Surface
  gold: Surface
  red: Surface
  blend: Surface
  output: Surface
  isGold: boolean
}

function nativeLayer(source: CanvasImageSource, pixels: ImageData, x: number, y: number) {
  const layer = motionCanvas(pixels.width, pixels.height)
  const mask = new ImageData(pixels.width, pixels.height)
  for (let i = 3; i < pixels.data.length; i += 4) mask.data[i] = pixels.data[i] ? 255 : 0
  layer.context.putImageData(mask, 0, 0)
  layer.context.globalCompositeOperation = 'source-in'
  layer.context.drawImage(source, -x, -y)
  layer.context.globalCompositeOperation = 'source-over'
  return layer.canvas
}

function prepareBurstShapes(shapes: readonly InkShape[], redPigment: Pigment): BurstShape[] {
  const prepared = shapes.map(shape => {
    const data = shape.pixels.data
    const sums = [0, 0, 0, 0]
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue
      for (let c = 0; c < 3; c++) sums[c] += data[i + c] * data[i + 3]
      sums[3] += data[i + 3]
    }
    const average = sums.slice(0, 3).map(value => value / Math.max(1, sums[3]))
    const luminosity = Math.max(1, average[0] * 0.2126 + average[1] * 0.7152 + average[2] * 0.0722)
    const isGold = average[1] / Math.max(1, average[0]) > 0.62
    const goldPixels = new ImageData(shape.width, shape.height)
    const redPixels = new ImageData(shape.width, shape.height)
    for (let i = 0; i < data.length; i += 4) {
      const tone = data[i + 3] ? (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) / luminosity : 1
      for (let c = 0; c < 3; c++) {
        goldPixels.data[i + c] = Math.min(255, GOLD[c] * tone)
        redPixels.data[i + c] = Math.min(255, isGold ? redPigment[c] * tone : data[i + c])
      }
      goldPixels.data[i + 3] = redPixels.data[i + 3] = 255
    }
    const toSurface = (pixels: ImageData) => {
      const surface = motionCanvas(shape.width, shape.height)
      surface.context.putImageData(pixels, 0, 0)
      return surface
    }
    return {
      ...shape,
      isGold,
      mask: toSurface(shape.pixels),
      gold: toSurface(goldPixels),
      red: toSurface(redPixels),
      blend: motionCanvas(shape.width, shape.height),
      output: motionCanvas(shape.width, shape.height),
    }
  })
  // Sort by angle from spine so golden-ratio stepping alternates left/center/right evenly.
  prepared.sort((a, b) => Math.atan2(a.cy - INK_ORIGIN.y, a.cx - INK_ORIGIN.x) - Math.atan2(b.cy - INK_ORIGIN.y, b.cx - INK_ORIGIN.x))
  return prepared
}

function paintEruptingShape(shape: BurstShape, distance: number, scale: number, tailOpacity: number, headOpacity: number) {
  const { canvas, context } = shape.output
  const cx = shape.cx - shape.x
  const cy = shape.cy - shape.y
  const gradient = (target: Context, start: number, end: number) => target.createLinearGradient(
    cx + shape.ux * start, cy + shape.uy * start,
    cx + shape.ux * end, cy + shape.uy * end,
  )
  const radial = shape.radius * distance
  const pigment = gradient(shape.blend.context, (85 - radial) / scale, (275 - radial) / scale)
  pigment.addColorStop(0, '#000')
  pigment.addColorStop(0.38, 'rgba(0,0,0,0.82)')
  pigment.addColorStop(0.7, 'rgba(0,0,0,0.24)')
  pigment.addColorStop(1, 'rgba(0,0,0,0)')

  const blend = shape.blend.context
  blend.clearRect(0, 0, canvas.width, canvas.height)
  blend.drawImage(shape.gold.canvas, 0, 0)
  blend.globalCompositeOperation = 'destination-in'
  blend.fillStyle = pigment
  blend.fillRect(0, 0, canvas.width, canvas.height)
  blend.globalCompositeOperation = 'source-over'

  context.clearRect(0, 0, canvas.width, canvas.height)
  context.drawImage(shape.red.canvas, 0, 0)
  context.drawImage(shape.blend.canvas, 0, 0)
  context.globalCompositeOperation = 'destination-in'
  context.drawImage(shape.mask.canvas, 0, 0)
  if (tailOpacity < 1 || headOpacity < 1) {
    const extent = Math.hypot(shape.width, shape.height) * 0.52
    const fade = gradient(context, -extent, extent)
    fade.addColorStop(0, `rgba(0,0,0,${tailOpacity})`)
    fade.addColorStop(1, `rgba(0,0,0,${headOpacity})`)
    context.fillStyle = fade
    context.fillRect(0, 0, canvas.width, canvas.height)
  }
  context.globalCompositeOperation = 'source-over'
  return canvas
}

function drawEmittedStroke(
  ctx: Context,
  shape: BurstShape,
  age: number,
  pressure: number,
  seed: number,
) {
  // Explosive launch (~0.24-0.34s flight at peak pressure) smoothly easing to ~0.78-0.98s cruise.
  const duration = (0.76 + 0.22 * hash(seed + 1)) * (1 - 0.68 * pressure)
  const u = age / duration
  if (u <= 0 || u >= 1) return

  const exponent = 2.0 + 1.35 * pressure + 0.25 * hash(seed + 2)
  const launch = 1 - (1 - u) ** exponent
  const baseReach = shape.isGold ? 2.15 : 1.12 + 0.28 * (1 - 0.5 * shape.base)
  const reach = baseReach * (0.94 + 0.14 * hash(seed + 3) + 0.68 * pressure)
  const distance = reach * launch

  const scale = (0.16 + 0.84 * smoothUnit(u / (0.24 - 0.1 * pressure))) * (0.94 + 0.12 * hash(seed + 4) + 0.12 * pressure * Math.sin(Math.PI * u))
  const alpha = smoothUnit(u / 0.055) * (0.86 + 0.12 * (1 - pressure))
  const fadeStart = 0.38 + 0.08 * hash(seed + 5)
  const fade = smoothUnit((u - fadeStart) / (1 - fadeStart))
  const tailOpacity = 1 - fade ** 1.5
  const headOpacity = 1 - fade ** 0.72

  const angleJitter = (hash(seed + 6) * 2 - 1) * (0.09 + 0.09 * pressure)
  const lateralJitter = (hash(seed + 7) * 2 - 1) * (12 + 12 * pressure)
  const lift = (22 + 135 * pressure) * launch * (1 - 0.32 * shape.base)
  const streakStretch = 1 + 0.34 * pressure * (1 - u)

  const dx = shape.cx - INK_ORIGIN.x
  const dy = shape.cy - INK_ORIGIN.y
  const cos = Math.cos(angleJitter)
  const sin = Math.sin(angleJitter)
  const rx = dx * cos - dy * sin
  const ry = dx * sin + dy * cos

  ctx.save()
  ctx.globalAlpha = alpha
  ctx.translate(
    OFFSET_X + INK_ORIGIN.x + lateralJitter * (1 - 0.4 * u) + rx * distance,
    OFFSET_Y + INK_ORIGIN.y + ry * distance - lift,
  )
  ctx.rotate(angleJitter + (dx / 512) * 0.07 * launch)
  ctx.scale(scale, scale * streakStretch)
  ctx.drawImage(
    paintEruptingShape(shape, distance, scale, tailOpacity, headOpacity),
    shape.x - shape.cx,
    shape.y - shape.cy,
    shape.width,
    shape.height,
  )
  ctx.restore()
}

function drawEmittedSpark(
  ctx: Context,
  age: number,
  pressure: number,
  seed: number,
) {
  const duration = (0.56 + 0.24 * hash(seed + 1)) * (1 - 0.56 * pressure)
  const u = age / duration
  if (u <= 0 || u >= 1) return

  const spread = (hash(seed) * 2 - 1) * (0.64 + 0.42 * pressure)
  const angle = -Math.PI / 2 + spread
  const speed = (860 + 1650 * pressure) + hash(seed + 2) * (540 + 1350 * pressure)
  const drag = 1.65 + 0.9 * pressure + hash(seed + 3) * 0.65
  const gravity = 760 + hash(seed + 4) * 380
  const dragFactor = (1 - Math.exp(-drag * age)) / drag
  const vx0 = Math.cos(angle) * speed
  const vy0 = Math.sin(angle) * speed
  const sway = (hash(seed + 5) * 2 - 1) * 26
  const swayPhase = hash(seed + 6) * Math.PI * 2

  const x = OFFSET_X + INK_ORIGIN.x + vx0 * dragFactor + Math.sin(age * 11 + swayPhase) * sway * u
  const y = OFFSET_Y + INK_ORIGIN.y - 10 + vy0 * dragFactor + 0.5 * gravity * age * age
  const vx = vx0 * Math.exp(-drag * age)
  const vy = vy0 * Math.exp(-drag * age) + gravity * age
  const heading = Math.atan2(vy, vx)
  const currentSpeed = Math.hypot(vx, vy)
  const motionStretch = 1 + clampUnit(currentSpeed / 1800) * (0.9 + 0.9 * pressure)

  const appear = smoothUnit(u / 0.06)
  const vanish = 1 - smoothUnit((u - 0.42) / 0.58)
  const sizeBoost = 0.8 + 0.36 * pressure
  const sizeX = (9 + hash(seed + 7) * 11) * sizeBoost * motionStretch
  const sizeY = (3.4 + hash(seed + 8) * 4.2) * sizeBoost
  const scale = (0.45 + 0.72 * smoothUnit(u / 0.12)) * (1 - 0.38 * u)

  ctx.save()
  ctx.globalAlpha = appear * vanish * (0.74 + 0.24 * pressure)
  ctx.translate(x, y)
  ctx.rotate(heading)
  ctx.fillStyle = SPARK_PALETTE[Math.floor(hash(seed + 9) * SPARK_PALETTE.length)]
  ctx.beginPath()
  ctx.ellipse(0, 0, sizeX * scale, sizeY * scale, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
}

function pressureAt(seconds: number, surgeSeconds: readonly number[]) {
  let pressure = 0
  for (const start of surgeSeconds) {
    const dt = seconds - start
    if (dt >= 0) pressure = Math.max(pressure, Math.exp(-dt / SURGE_STROKE_TAU))
  }
  return clampUnit(pressure)
}

function drawContinuousStreams(
  ctx: Context,
  shapes: readonly BurstShape[],
  seconds: number,
  surgeSeconds: readonly number[],
) {
  const shapeCount = shapes.length
  const goldenStep = Math.max(1, Math.round(shapeCount * 0.6180339887))

  // 1. Steady continuous cruise stream (runs forever at constant spacing).
  const cruiseMin = Math.max(0, Math.floor((seconds - MAX_STROKE_LIFE) * CRUISE_STROKE_RATE))
  const cruiseMax = Math.floor(seconds * CRUISE_STROKE_RATE)
  for (let k = cruiseMin; k <= cruiseMax; k++) {
    const birth = (k + 0.2 + 0.55 * hash(k * 7.31 + 1.1)) / CRUISE_STROKE_RATE
    const age = seconds - birth
    if (age <= 0 || age >= MAX_STROKE_LIFE) continue
    const shape = shapes[(k * goldenStep) % shapeCount]
    drawEmittedStroke(ctx, shape, age, pressureAt(birth, surgeSeconds), k * 19.37 + 3.1)
  }

  // 2. Additive explosive surge streams (dense jet at burst start, exponentially tapering out).
  for (let sIndex = 0; sIndex < surgeSeconds.length; sIndex++) {
    const surgeStart = surgeSeconds[sIndex]
    const elapsedSinceSurge = seconds - surgeStart
    if (elapsedSinceSurge < 0 || elapsedSinceSurge > 5.5) continue
    for (let k = 0; k < SURGE_STROKE_COUNT; k++) {
      const birthOffset = -SURGE_STROKE_TAU * Math.log(1 - (k + 0.35) / SURGE_STROKE_COUNT) - 0.015
      const age = elapsedSinceSurge - birthOffset
      if (age <= 0 || age >= MAX_STROKE_LIFE) continue
      const pressure = Math.exp(-Math.max(0, birthOffset) / SURGE_STROKE_TAU)
      const shape = shapes[((k + sIndex * 5) * goldenStep) % shapeCount]
      drawEmittedStroke(ctx, shape, age, pressure, sIndex * 97.1 + k * 23.17 + 11.3)
    }
  }
}

function drawContinuousSparks(ctx: Context, seconds: number, surgeSeconds: readonly number[]) {
  // 1. Steady continuous gentle spark stream.
  const cruiseMin = Math.max(0, Math.floor((seconds - MAX_SPARK_LIFE) * CRUISE_SPARK_RATE))
  const cruiseMax = Math.floor(seconds * CRUISE_SPARK_RATE)
  for (let j = cruiseMin; j <= cruiseMax; j++) {
    const birth = (j + 0.15 + 0.65 * hash(j * 9.13 + 2.7)) / CRUISE_SPARK_RATE
    const age = seconds - birth
    if (age <= 0 || age >= MAX_SPARK_LIFE) continue
    drawEmittedSpark(ctx, age, pressureAt(birth, surgeSeconds), j * 29.7 + 4.3)
  }

  // 2. Additive high-pressure spark shower for each surge.
  for (let sIndex = 0; sIndex < surgeSeconds.length; sIndex++) {
    const surgeStart = surgeSeconds[sIndex]
    const elapsedSinceSurge = seconds - surgeStart
    if (elapsedSinceSurge < 0 || elapsedSinceSurge > 4.5) continue
    for (let j = 0; j < SURGE_SPARK_COUNT; j++) {
      const birthOffset = -SURGE_SPARK_TAU * Math.log(1 - (j + 0.3) / SURGE_SPARK_COUNT) - 0.01
      const age = elapsedSinceSurge - birthOffset
      if (age <= 0 || age >= MAX_SPARK_LIFE) continue
      const pressure = Math.exp(-Math.max(0, birthOffset) / SURGE_SPARK_TAU)
      drawEmittedSpark(ctx, age, pressure, sIndex * 131.7 + j * 31.3 + 17.9)
    }
  }
}

function drawSpineGlow(ctx: Context, seconds: number, surgeSeconds: readonly number[]) {
  const pressure = pressureAt(seconds, surgeSeconds)
  const shimmer = 0.5 + 0.28 * Math.sin(seconds * 5.7) + 0.22 * Math.sin(seconds * 9.3 + 1.2)
  const cx = OFFSET_X + INK_ORIGIN.x
  const cy = OFFSET_Y + INK_ORIGIN.y - 6
  const haloRadius = 32 + 12 * shimmer + 38 * pressure
  const halo = ctx.createRadialGradient(cx, cy, 4, cx, cy, haloRadius)
  halo.addColorStop(0, `rgba(244, 206, 122, ${0.32 + 0.12 * shimmer + 0.28 * pressure})`)
  halo.addColorStop(0.48, `rgba(218, 128, 68, ${0.13 + 0.06 * shimmer + 0.2 * pressure})`)
  halo.addColorStop(1, 'rgba(226, 174, 88, 0)')
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2)
  ctx.fill()

  const coreRadius = 11.5 + 2 * shimmer + 6.5 * pressure
  ctx.fillStyle = `rgba(216, 164, 86, ${0.84 + 0.14 * pressure})`
  ctx.beginPath()
  ctx.ellipse(cx, cy, coreRadius * 0.88, coreRadius * 1.04, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = `rgba(255, 232, 178, ${0.64 + 0.24 * pressure})`
  ctx.beginPath()
  ctx.ellipse(cx - 2, cy - 3, coreRadius * 0.38, coreRadius * 0.48, 0, 0, Math.PI * 2)
  ctx.fill()
}

function drawBookWithGleam(
  ctx: Context,
  bookNative: Surface['canvas'],
  gleam: Surface,
  seconds: number,
  surgeSeconds: readonly number[],
) {
  ctx.drawImage(bookNative, OFFSET_X, OFFSET_Y)
  const pressure = pressureAt(seconds, surgeSeconds)
  const shimmer = 0.5 + 0.5 * Math.sin(seconds * 3.1)

  const g = gleam.context
  g.clearRect(0, 0, LOGO_SIZE, LOGO_SIZE)
  g.drawImage(bookNative, 0, 0)
  g.globalCompositeOperation = 'source-atop'

  // Continuous warm golden glow radiating softly from the spine along the open book.
  const reach = 210 + 180 * pressure + 70 * shimmer
  const alpha = 0.2 + 0.36 * pressure + 0.08 * shimmer
  const glow = g.createRadialGradient(SPINE, 815, 18, SPINE, 815, reach)
  glow.addColorStop(0, `rgba(255, 232, 172, ${clampUnit(alpha * 1.15)})`)
  glow.addColorStop(0.55, `rgba(242, 198, 112, ${alpha * 0.72})`)
  glow.addColorStop(1, 'rgba(242, 198, 112, 0)')
  g.fillStyle = glow
  g.fillRect(0, 620, LOGO_SIZE, 300)
  g.globalCompositeOperation = 'source-over'
  ctx.drawImage(gleam.canvas, OFFSET_X, OFFSET_Y)
}

export async function createProductLogoCelebration(target: CanvasRenderingContext2D, signal: AbortSignal) {
  const [assets, image] = await Promise.all([loadProductLogoMotionAssets(), loadProductLogoMotionImage()])
  signal.throwIfAborted()

  const bookPixels = assets.book.getContext('2d')!.getImageData(0, 0, LOGO_SIZE, LOGO_SIZE)
  const bookNative = nativeLayer(image, bookPixels, 0, 0)
  const shapes = prepareBurstShapes(assets.shapes, assets.red)
  const gleam = motionCanvas(LOGO_SIZE)
  const scene = motionCanvas(STAGE_SIZE)

  const levels: Surface[] = []
  for (let size = STAGE_SIZE / 2; size > target.canvas.width; size /= 2) {
    levels.push(motionCanvas(Math.round(size)))
  }
  levels.push({ canvas: target.canvas, context: target })

  return (elapsedMs: number, surgeTimesMs: readonly number[] = [0]) => {
    const seconds = Math.max(0, elapsedMs) / 1000
    const surgeSeconds = surgeTimesMs.map(ms => Math.max(0, ms) / 1000)
    const ctx = scene.context
    ctx.clearRect(0, 0, STAGE_SIZE, STAGE_SIZE)

    drawContinuousStreams(ctx, shapes, seconds, surgeSeconds)
    drawContinuousSparks(ctx, seconds, surgeSeconds)
    drawSpineGlow(ctx, seconds, surgeSeconds)
    drawBookWithGleam(ctx, bookNative, gleam, seconds, surgeSeconds)

    let source: Surface['canvas'] = scene.canvas
    for (const { canvas, context } of levels) {
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.imageSmoothingQuality = 'high'
      context.drawImage(source, 0, 0, canvas.width, canvas.height)
      source = canvas
    }
  }
}
