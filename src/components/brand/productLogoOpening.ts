// SPDX-License-Identifier: MPL-2.0
import {
  INK_ORIGIN, LOGO_SIZE, clampUnit, loadProductLogoMotionAssets, loadProductLogoMotionImage, motionCanvas, smoothUnit,
  type InkShape,
} from './productLogoMotionAssets'

type Surface = ReturnType<typeof motionCanvas>
type Context = Surface['context']
const SPINE = INK_ORIGIN.x
const TURN_END = .72

// The split identifies each pixel's owner. A binary mask keeps the PNG's native
// premultiplied colour even in dry-brush flecks with only one level of alpha.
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

function prepareBook(book: Surface['canvas'], source: HTMLImageElement) {
  const pixels = book.getContext('2d')!.getImageData(0, 0, LOGO_SIZE, LOGO_SIZE)
  const alpha = (x: number, y: number) => pixels.data[(y * LOGO_SIZE + x) * 4 + 3] ?? 0
  const lowerEdge = new Int16Array(LOGO_SIZE - SPINE).fill(-1)
  let left = SPINE, right = SPINE, top = LOGO_SIZE, bottom = 0
  for (let y = 0; y < LOGO_SIZE; y++) for (let x = 0; x < LOGO_SIZE; x++) {
    const a = alpha(x, y)
    if (!a) continue
    left = Math.min(left, x); right = Math.max(right, x)
    top = Math.min(top, y); bottom = y
    if (x >= SPINE && a >= 32) lowerEdge[x - SPINE] = y
  }
  const height = bottom - top + 1
  const flat = nativeLayer(source, pixels, 0, 0)
  const cut = (x: number, width: number) => {
    const layer = motionCanvas(width, height)
    layer.context.drawImage(flat, x, top, width, height, 0, 0, width, height)
    return layer.canvas
  }
  const rim = motionCanvas(SPINE, height)
  const glint = new ImageData(SPINE, height)
  for (let y = top; y <= bottom; y++) for (let x = left; x < SPINE; x++) {
    const edge = alpha(x, y) - (alpha(x, y + 3) + alpha(x, y + 8)) / 2
    if (edge > 0) glint.data.set([218, 207, 185, edge], 4 * ((y - top) * SPINE + x))
  }
  rim.context.putImageData(glint, 0, 0)

  // Only the exposed lower contour carries paper thickness. Its taper follows
  // the original ragged edge; six source pixels are 0.75 px on the welcome page.
  const foreEdge = motionCanvas(LOGO_SIZE - SPINE, height + 6)
  const paper = new ImageData(foreEdge.canvas.width, foreEdge.canvas.height)
  for (let x = SPINE; x <= right; x++) {
    const edge = lowerEdge[x - SPINE]
    if (edge < top) continue
    const depth = Math.round(2 + 4 * Math.sin(Math.PI * (x - SPINE) / (right - SPINE)))
    for (let y = Math.max(top, edge - depth); y <= edge + depth; y++) {
      const exposed = alpha(x, y - depth) - alpha(x, y)
      if (exposed > 0) paper.data.set([196, 188, 176, .7 * exposed], 4 * ((y - top) * paper.width + x - SPINE))
    }
  }
  foreEdge.context.putImageData(paper, 0, 0)
  return {
    flat, leftPage: cut(0, SPINE), rightPage: cut(SPINE, LOGO_SIZE - SPINE),
    rim: rim.canvas, foreEdge: foreEdge.canvas, face: motionCanvas(SPINE, height),
    top, height, leafWidth: SPINE - left, hingeY: top + height * .57, closedShift: (LOGO_SIZE - SPINE - right - 1) / 2,
  }
}

function prepareStrokes(shapes: readonly InkShape[], source: HTMLImageElement) {
  const strokes = shapes.map(shape => {
    let red = 0, green = 0
    const rgba = shape.pixels.data
    for (let i = 0; i < rgba.length; i += 4) {
      red += rgba[i] * rgba[i + 3]; green += rgba[i + 1] * rgba[i + 3]
    }
    return { ...shape, texture: nativeLayer(source, shape.pixels, shape.x, shape.y), gold: green > .62 * red }
  })
  const reds = strokes.filter(stroke => !stroke.gold)
  const low = Math.max(...reds.map(s => s.cy)), high = Math.min(...reds.map(s => s.cy))
  const width = Math.max(1, ...reds.map(s => Math.abs(s.cx - SPINE)))
  const order = (s: InkShape) => .84 * (low - s.cy) / Math.max(1, low - high) + .16 * Math.abs(s.cx - SPINE) / width
  reds.sort((a, b) => order(a) - order(b))
  return strokes.map(stroke => {
    if (stroke.gold) {
      const start = stroke.cx < SPINE ? .34 : .361
      return { ...stroke, start, end: start + .46 }
    }
    const rank = reds.indexOf(stroke) / Math.max(1, reds.length - 1)
    return { ...stroke, start: .414 + .161 * rank, end: .966 + .284 * rank }
  })
}

type Book = ReturnType<typeof prepareBook>
type Stroke = ReturnType<typeof prepareStrokes>[number]

function turnAt(seconds: number) {
  const t = clampUnit((seconds - .05) / (TURN_END - .05)), ramp = .22
  const ease = (u: number) => (u - ramp / Math.PI * Math.sin(Math.PI * u / ramp)) / (2 * (1 - ramp))
  if (t < ramp) return ease(t)
  if (t > 1 - ramp) return 1 - ease(1 - t)
  return (t - ramp / 2) / (1 - ramp)
}

// Integrate the tangent from the binding to the outer corner. Each strip
// gets its own depth, lift and projected height as the free edge uncurls.
function sheetColumns(page: Book, turn: number, seconds: number) {
  const angle = Math.PI * turn
  const bend = (.38 + .64 * smoothUnit((turn - .22) / .42)) * Math.sin(angle) ** .8
  const release = .84 * smoothUnit((turn - .46) / .21) * (1 - smoothUnit((seconds - .565) / .155))
  const strips = 56, step = page.leafWidth / strips
  const columns = []
  let x = 0, depth = 0
  for (let i = 0; i <= strips; i++) {
    if (i) {
      const r = (i - .5) / strips
      const tangent = angle + bend * (.23 - 1.26 * r ** 1.28) - release * (.1 + .9 * r ** 1.6)
      x += Math.cos(tangent) * step; depth += Math.sin(tangent) * step
    }
    const lens = 1550 / (1550 - depth * .48)
    const lip = 10 * (1 - turn) * (.14 + .86 * i / strips)
    columns.push({ sourceX: SPINE - step * i, x: x * lens, y: page.hingeY - depth * .55 * lens - lip, lens })
  }
  return columns
}

function drawBook(ctx: Context, cover: Surface, page: Book, seconds: number) {
  if (seconds >= TURN_END) { ctx.drawImage(page.flat, 0, 0); return 0 }
  const turn = turnAt(seconds), upright = Math.sin(Math.PI * turn)
  const columns = sheetColumns(page, turn, seconds)
  const spread = smoothUnit(-columns[columns.length - 1].x / page.leafWidth)
  const offset = page.closedShift * (1 - .64 * spread - .36 * smoothUnit(turn)), hinge = SPINE + offset
  if (seconds < .234) {
    ctx.globalAlpha = 1 - smoothUnit(seconds / .234)
    ctx.drawImage(page.foreEdge, hinge, page.top)
    ctx.globalAlpha = 1
  }
  ctx.drawImage(page.rightPage, hinge, page.top)
  ctx.save()
  ctx.globalCompositeOperation = 'source-atop'
  const contact = ctx.createLinearGradient(hinge, 0, hinge + 80 + 110 * upright, 0)
  contact.addColorStop(0, `rgba(32,23,17,${.13 * (1 - turn) + .24 * upright})`)
  contact.addColorStop(1, 'rgba(32,23,17,0)')
  ctx.fillStyle = contact
  ctx.fillRect(hinge, page.top, page.rightPage.width, page.height)
  ctx.restore()

  const face = page.face.context
  face.clearRect(0, 0, SPINE, page.height); face.drawImage(page.leftPage, 0, 0)
  face.save()
  face.globalCompositeOperation = 'source-atop'
  face.globalAlpha = .74 * (1 - smoothUnit(turn / .46)) + .08 * upright
  face.drawImage(page.rim, 0, 0); face.restore()
  const leaf = cover.context
  leaf.clearRect(0, 0, LOGO_SIZE, LOGO_SIZE)
  leaf.save()
  for (let i = 1; i < columns.length; i++) {
    const inner = columns[i - 1], outer = columns[i]
    // Shared integer screen edges prevent hairline cracks between adjacent strips.
    const x0 = Math.round(hinge + inner.x), x1 = Math.round(hinge + outer.x)
    if (x0 === x1) continue
    const width = inner.sourceX - outer.sourceX, lens = (inner.lens + outer.lens) / 2
    const a = (x0 - x1) / width, b = (inner.y - outer.y) / width
    leaf.setTransform(a, b, 0, lens, x0 - a * inner.sourceX, inner.y - b * inner.sourceX + lens * (page.top - page.hingeY))
    leaf.drawImage(page.face.canvas, outer.sourceX, 0, width, page.height, outer.sourceX, 0, width, page.height)
  }
  leaf.restore()
  leaf.save()
  leaf.globalCompositeOperation = 'source-atop'
  const light = leaf.createLinearGradient(0, page.hingeY - page.leafWidth * .68, 0, page.hingeY + page.height * .35)
  const strength = .045 * (1 - turn) + .135 * upright
  light.addColorStop(0, `rgba(255,242,215,${strength})`)
  light.addColorStop(.63, `rgba(255,242,215,${strength * .61})`)
  light.addColorStop(1, 'rgba(255,242,215,0)')
  leaf.fillStyle = light; leaf.fillRect(0, 0, LOGO_SIZE, LOGO_SIZE); leaf.restore()
  ctx.drawImage(cover.canvas, 0, 0)
  return offset
}

function drawStroke(ctx: Context, stroke: Stroke, seconds: number, offset: number) {
  if (seconds <= stroke.start) return
  if (seconds >= stroke.end) { ctx.drawImage(stroke.texture, stroke.x + offset, stroke.y); return }
  const t = (seconds - stroke.start) / (stroke.end - stroke.start)
  const growth = .72 * smoothUnit(t) + .28 * (1 - (1 - t) ** 2)
  const along = .052 + .948 * growth, across = .09 + .91 * growth ** .83
  const travel = stroke.radius * growth * (.96 + .04 * growth)
  const { ux, uy } = stroke, shear = (along - across) * ux * uy
  ctx.save()
  ctx.globalAlpha = smoothUnit(t / (stroke.gold ? .37 : .46))
  ctx.transform(across + (along - across) * ux * ux, shear, shear, across + (along - across) * uy * uy,
    INK_ORIGIN.x + offset + ux * travel, INK_ORIGIN.y + uy * travel)
  ctx.drawImage(stroke.texture, stroke.x - stroke.cx, stroke.y - stroke.cy)
  ctx.restore()
}

export async function createProductLogoOpening(target: CanvasRenderingContext2D, signal: AbortSignal) {
  const [assets, image] = await Promise.all([loadProductLogoMotionAssets(), loadProductLogoMotionImage()])
  signal.throwIfAborted()
  const book = prepareBook(assets.book, image), strokes = prepareStrokes(assets.shapes, image)
  const scene = motionCanvas(LOGO_SIZE), cover = motionCanvas(LOGO_SIZE)
  const levels: Surface[] = []
  for (let size = LOGO_SIZE / 2; size > target.canvas.width; size /= 2) levels.push(motionCanvas(size))
  levels.push({ canvas: target.canvas, context: target })
  return (elapsedMs: number) => {
    const seconds = elapsedMs / 1000
    scene.context.clearRect(0, 0, LOGO_SIZE, LOGO_SIZE)
    const offset = drawBook(scene.context, cover, book, seconds)
    for (const stroke of strokes) drawStroke(scene.context, stroke, seconds, offset)
    let source = scene.canvas
    // Successive half-size samples retain the feathered edges at small display sizes.
    for (const { canvas, context } of levels) {
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.drawImage(source, 0, 0, canvas.width, canvas.height)
      source = canvas
    }
  }
}
