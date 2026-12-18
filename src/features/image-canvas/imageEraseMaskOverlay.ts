// SPDX-License-Identifier: MPL-2.0

export interface EraseBrushStroke {
  readonly points: readonly (readonly [number, number])[]
  readonly radius: number
}

export interface EraseSelectionSummary {
  readonly pixelBox: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  readonly normBox: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
  readonly regionLabel: string
  readonly anchorText: string
}

const NINE_GRID = [
  ['左上', '上', '右上'],
  ['左', '中', '右'],
  ['左下', '下', '右下'],
] as const

export function computeEraseStrokesBounds(
  strokes: readonly EraseBrushStroke[],
  imageWidth: number,
  imageHeight: number,
): EraseSelectionSummary | null {
  if (!strokes.length || imageWidth <= 0 || imageHeight <= 0) return null

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const stroke of strokes) {
    const r = Math.max(1, stroke.radius)
    for (const [px, py] of stroke.points) {
      if (px - r < minX) minX = px - r
      if (py - r < minY) minY = py - r
      if (px + r > maxX) maxX = px + r
      if (py + r > maxY) maxY = py + r
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null

  const clampedX1 = Math.max(0, Math.min(imageWidth, minX))
  const clampedY1 = Math.max(0, Math.min(imageHeight, minY))
  const clampedX2 = Math.max(clampedX1 + 1, Math.min(imageWidth, maxX))
  const clampedY2 = Math.max(clampedY1 + 1, Math.min(imageHeight, maxY))

  const normX1 = clampedX1 / imageWidth
  const normY1 = clampedY1 / imageHeight
  const normX2 = clampedX2 / imageWidth
  const normY2 = clampedY2 / imageHeight

  const centerX = (normX1 + normX2) / 2
  const centerY = (normY1 + normY2) / 2
  const col = centerX < 0.34 ? 0 : centerX < 0.67 ? 1 : 2
  const row = centerY < 0.34 ? 0 : centerY < 0.67 ? 1 : 2
  const regionLabel = NINE_GRID[row]![col]!

  const pctX1 = Math.round(normX1 * 100)
  const pctY1 = Math.round(normY1 * 100)
  const pctX2 = Math.round(normX2 * 100)
  const pctY2 = Math.round(normY2 * 100)

  return {
    pixelBox: {
      x: Math.round(clampedX1),
      y: Math.round(clampedY1),
      w: Math.round(clampedX2 - clampedX1),
      h: Math.round(clampedY2 - clampedY1),
    },
    normBox: { x1: normX1, y1: normY1, x2: normX2, y2: normY2 },
    regionLabel,
    anchorText: `擦除选区 · ${regionLabel} · x ${pctX1}%–${pctX2}%, y ${pctY1}%–${pctY2}%`,
  }
}

export function drawEraseMaskStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly EraseBrushStroke[],
  displayWidth: number,
  displayHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): void {
  ctx.clearRect(0, 0, displayWidth, displayHeight)
  if (!strokes.length || naturalWidth <= 0 || naturalHeight <= 0) return

  const scaleX = displayWidth / naturalWidth
  const scaleY = displayHeight / naturalHeight
  const avgScale = (scaleX + scaleY) / 2

  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = '#E5484D'
  ctx.fillStyle = '#E5484D'

  for (const stroke of strokes) {
    if (!stroke.points.length) continue
    const lineWidth = Math.max(4, stroke.radius * 2 * avgScale)
    ctx.lineWidth = lineWidth
    if (stroke.points.length === 1) {
      const [px, py] = stroke.points[0]!
      ctx.beginPath()
      ctx.arc(px * scaleX, py * scaleY, lineWidth / 2, 0, Math.PI * 2)
      ctx.fill()
      continue
    }
    ctx.beginPath()
    const [firstX, firstY] = stroke.points[0]!
    ctx.moveTo(firstX * scaleX, firstY * scaleY)
    for (let i = 1; i < stroke.points.length; i += 1) {
      const [px, py] = stroke.points[i]!
      ctx.lineTo(px * scaleX, py * scaleY)
    }
    ctx.stroke()
  }
  ctx.restore()
}

export type SpatialArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

/**
 * Edge-based 2D spatial focus candidate selection (`spatial-navigation` guide):
 * prefers candidates overlapping on the perpendicular axis before weighted distance fallback,
 * and returns null when no candidate exists so native scrolling can proceed.
 */
export function findSpatialFocusCandidate(
  container: HTMLElement,
  current: HTMLElement,
  key: SpatialArrowKey,
  selector: string,
): HTMLElement | null {
  const candidates = [...container.querySelectorAll<HTMLElement>(selector)].filter((el) => {
    if (el === current || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
      return false
    }
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) {
      return false
    }
    return true
  })
  if (!candidates.length) return null

  const curRect = current.getBoundingClientRect()
  const tolerance = 2
  const horizontal = key === 'ArrowLeft' || key === 'ArrowRight'

  interface ScoredCandidate {
    readonly el: HTMLElement
    readonly gap: number
    readonly perpOffset: number
    readonly overlapsPerp: boolean
  }

  const directional: ScoredCandidate[] = []

  for (const el of candidates) {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 && r.height <= 0) continue

    let inDirection = false
    let gap = 0
    if (key === 'ArrowRight') {
      inDirection = r.left >= curRect.right - tolerance
      gap = Math.max(0, r.left - curRect.right)
    } else if (key === 'ArrowLeft') {
      inDirection = r.right <= curRect.left + tolerance
      gap = Math.max(0, curRect.left - r.right)
    } else if (key === 'ArrowDown') {
      inDirection = r.top >= curRect.bottom - tolerance
      gap = Math.max(0, r.top - curRect.bottom)
    } else {
      inDirection = r.bottom <= curRect.top + tolerance
      gap = Math.max(0, curRect.top - r.bottom)
    }
    if (!inDirection) continue

    const overlapsPerp = horizontal
      ? Math.min(r.bottom, curRect.bottom) > Math.max(r.top, curRect.top)
      : Math.min(r.right, curRect.right) > Math.max(r.left, curRect.left)

    const perpOffset = horizontal
      ? Math.abs((r.top + r.bottom) / 2 - (curRect.top + curRect.bottom) / 2)
      : Math.abs((r.left + r.right) / 2 - (curRect.left + curRect.right) / 2)

    directional.push({ el, gap, perpOffset, overlapsPerp })
  }

  if (!directional.length) return null

  const aligned = directional.filter((c) => c.overlapsPerp)
  if (aligned.length > 0) {
    aligned.sort((a, b) => (a.gap !== b.gap ? a.gap - b.gap : a.perpOffset - b.perpOffset))
    return aligned[0]!.el
  }

  const weight = 2.5
  directional.sort(
    (a, b) => a.gap + weight * a.perpOffset - (b.gap + weight * b.perpOffset),
  )
  return directional[0]!.el
}
