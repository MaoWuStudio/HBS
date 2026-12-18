// SPDX-License-Identifier: MPL-2.0
import type { DefaultTreeAdapterTypes } from 'parse5'

type Element = DefaultTreeAdapterTypes.Element
type Point = { x: number; y: number }
type Matrix = [number, number, number, number, number, number]
type Shape = { points: Point[]; closed: boolean; filled: boolean; stroked: boolean }
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi
const attribute = (node: Element, name: string) => node.attrs.find(item => item.name === name)?.value
const property = (node: Element, name: string) => (attribute(node, 'style') ?? '').split(';')
  .map(part => part.split(/:(.*)/s)).filter(([key]) => key.trim().toLowerCase() === name).at(-1)?.[1]?.replace(/\s*!important\s*$/i, '').trim()
  ?? attribute(node, name)
const subtract = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y })
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const length = (point: Point) => Math.hypot(point.x, point.y)
const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y
const apply = (m: Matrix, p: Point): Point => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] })

function multiply(a: Matrix, b: Matrix): Matrix {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]]
}

function numbers(text: string): number[] | undefined {
  if (text.replace(NUMBER, '').replace(/[\s,]/g, '')) return undefined
  const values = (text.match(NUMBER) ?? []).map(Number)
  return values.every(Number.isFinite) ? values : undefined
}

function transform(text: string | undefined): Matrix | undefined {
  if (!text || text === 'none') return IDENTITY
  const operations = [...text.matchAll(/([a-zA-Z]+)\(([^)]*)\)/g)]
  if (text.replace(/([a-zA-Z]+)\(([^)]*)\)/g, '').trim() || !operations.length) return undefined
  let matrix = IDENTITY
  for (const [, operation, raw] of operations) {
    const argument = operation === 'rotate' ? raw.replace(/^\s*([-+]?[\d.]+)deg\s*$/, '$1')
      : operation === 'translate' ? raw.replace(/([-+]?[\d.]+)px\b/g, '$1') : raw
    const values = numbers(argument)
    if (!values) return undefined
    let next: Matrix
    if (operation === 'matrix' && values.length === 6) next = values as Matrix
    else if (operation === 'translate' && [1, 2].includes(values.length)) next = [1, 0, 0, 1, values[0], values[1] ?? 0]
    else if (operation === 'scale' && [1, 2].includes(values.length)) next = [values[0], 0, 0, values[1] ?? values[0], 0, 0]
    else if (operation === 'rotate' && [1, 3].includes(values.length)) {
      const angle = values[0] * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle)
      const x = values[1] ?? 0, y = values[2] ?? 0
      next = [c, s, -s, c, x - c * x + s * y, y - s * x - c * y]
    } else return undefined
    matrix = multiply(matrix, next)
  }
  return matrix
}

/** Deliberately handles straight-line geometry only. Curves, compound paths,
 * masks and external references remain unknown, never matched by an icon name. */
function pathPoints(text: string): Pick<Shape, 'points' | 'closed'> | undefined {
  const tokenPattern = /[MmLlHhVvZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi
  if (text.replace(tokenPattern, '').replace(/[\s,]/g, '')) return undefined
  const tokens = text.match(tokenPattern) ?? [], points: Point[] = []
  let index = 0, command = '', current: Point = { x: 0, y: 0 }, closed = false
  while (index < tokens.length) {
    if (/^[a-z]$/i.test(tokens[index])) command = tokens[index++]
    const kind = command.toUpperCase(), relative = command !== kind
    if (kind === 'Z') { closed = true; if (index !== tokens.length) return undefined; break }
    if (!['M', 'L', 'H', 'V'].includes(kind) || !points.length && kind !== 'M' || kind === 'M' && points.length) return undefined
    const count = kind === 'M' || kind === 'L' ? 2 : 1
    const values = tokens.slice(index, index + count).map(Number)
    if (values.length !== count || !values.every(Number.isFinite)) return undefined
    index += count
    current = kind === 'H' ? { x: values[0] + (relative ? current.x : 0), y: current.y }
      : kind === 'V' ? { x: current.x, y: values[0] + (relative ? current.y : 0) }
        : { x: values[0] + (relative ? current.x : 0), y: values[1] + (relative ? current.y : 0) }
    points.push(current)
    if (kind === 'M') command = relative ? 'l' : 'L'
  }
  if (closed && points.length > 1 && length(subtract(points[0], points.at(-1)!)) < 1e-8) points.pop()
  return points.length ? { points, closed } : undefined
}

function checkMark(points: Point[]): boolean {
  if (points.length !== 3) return false
  const [left, right] = [points[0], points[2]].sort((a, b) => a.x - b.x), elbow = points[1]
  const down = subtract(elbow, left), up = subtract(right, elbow)
  return down.x > 0 && down.y > 0 && up.x > 0 && up.y < 0
    && Math.abs(down.x - down.y) < length(down) * 0.08
    && Math.abs(up.x + up.y) < length(up) * 0.08 && length(up) > length(down) * 1.2
}

function filledCheck(points: Point[]): boolean {
  if (points.length !== 6) return false
  const turns = points.map((p, i) => cross(subtract(p, points[(i + 5) % 6]), subtract(points[(i + 1) % 6], p)))
  const positive = turns.filter(value => value > 0).length, negative = turns.filter(value => value < 0).length
  if (!(positive === 1 && negative === 5 || negative === 1 && positive === 5)) return false
  const corner = turns.findIndex(value => positive === 1 ? value > 0 : value < 0)
  const at = (offset: number) => points[(corner + offset) % 6]
  const elbow = middle(at(0), at(3)), first = middle(at(1), at(2)), second = middle(at(4), at(5))
  const caps = [subtract(at(1), at(2)), subtract(at(4), at(5))], arms = [subtract(first, elbow), subtract(second, elbow)]
  return checkMark([first, elbow, second]) && length(caps[0]) > 0
    && Math.abs(length(caps[0]) - length(caps[1])) < length(caps[0]) * 0.08
    && caps.every((cap, i) => Math.abs(dot(cap, arms[i])) < length(cap) * length(arms[i]) * 0.08 && length(arms[i]) > length(cap) * 2)
}

function filledPlus(points: Point[], angle: number): boolean {
  if (points.length !== 12) return false
  const c = Math.cos(angle), s = Math.sin(angle)
  const rotated = points.map(p => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c }))
  const extent = Math.max(...rotated.map(p => p.x)) - Math.min(...rotated.map(p => p.x))
  if (extent <= 0) return false
  const close = (a: number, b: number) => Math.abs(a - b) < extent * 0.001
  const unique = (values: number[]) => values.sort((a, b) => a - b).filter((v, i, all) => !i || !close(v, all[i - 1]))
  const xs = unique(rotated.map(p => p.x)), ys = unique(rotated.map(p => p.y))
  if (xs.length !== 4 || ys.length !== 4 || !close(xs[0] + xs[3], xs[1] + xs[2]) || !close(ys[0] + ys[3], ys[1] + ys[2])) return false
  if (xs[2] - xs[1] >= (xs[3] - xs[0]) / 2 || ys[2] - ys[1] >= (ys[3] - ys[0]) / 2) return false
  const expected = ['1,0', '2,0', '2,1', '3,1', '3,2', '2,2', '2,3', '1,3', '1,2', '0,2', '0,1', '1,1']
  const actual = rotated.map(p => `${xs.findIndex(x => close(x, p.x))},${ys.findIndex(y => close(y, p.y))}`)
  const start = expected.indexOf(actual[0])
  return start >= 0 && [1, -1].some(direction => actual.every((point, index) => point === expected[(start + index * direction + 12) % 12]))
}

export function readSimpleSvgSymbol(root: Element): '✓' | '×' | '+' | undefined {
  const shapes: Shape[] = []
  const pending = [{ node: root, matrix: IDENTITY, fill: 'black', stroke: 'none', width: '1', fillOpacity: '1', strokeOpacity: '1' }]
  while (pending.length) {
    let { node, matrix, fill, stroke, width, fillOpacity, strokeOpacity } = pending.pop()!
    if (['title', 'desc', 'defs'].includes(node.tagName)) continue
    if (property(node, 'display') === 'none' || property(node, 'visibility') === 'hidden' || property(node, 'opacity') === '0') continue
    if (['mask', 'clip-path', 'filter'].some(name => property(node, name) && property(node, name) !== 'none')) return undefined
    const local = transform(property(node, 'transform'))
    if (!local) return undefined
    matrix = multiply(matrix, local)
    fill = property(node, 'fill') ?? fill; stroke = property(node, 'stroke') ?? stroke; width = property(node, 'stroke-width') ?? width
    fillOpacity = property(node, 'fill-opacity') ?? fillOpacity; strokeOpacity = property(node, 'stroke-opacity') ?? strokeOpacity
    if (node.tagName === 'svg' || node.tagName === 'g') {
      for (const child of node.childNodes) if ('tagName' in child) pending.push({ node: child, matrix, fill, stroke, width, fillOpacity, strokeOpacity })
      continue
    }
    let geometry: Pick<Shape, 'points' | 'closed'> | undefined
    if (node.tagName === 'path') geometry = pathPoints(attribute(node, 'd') ?? '')
    else if (node.tagName === 'polyline' || node.tagName === 'polygon') {
      const values = numbers(attribute(node, 'points') ?? '')
      if (values && values.length % 2 === 0) geometry = { points: Array.from({ length: values.length / 2 }, (_, i) => ({ x: values[i * 2], y: values[i * 2 + 1] })), closed: node.tagName === 'polygon' }
    } else if (node.tagName === 'line') {
      const values = ['x1', 'y1', 'x2', 'y2'].map(name => Number(attribute(node, name) ?? 0))
      if (values.every(Number.isFinite)) geometry = { points: [{ x: values[0], y: values[1] }, { x: values[2], y: values[3] }], closed: false }
    }
    if (!geometry) return undefined
    const filled = !['none', 'transparent'].includes(fill) && Number(fillOpacity) > 0 && geometry.closed
    const stroked = !['none', 'transparent'].includes(stroke) && Number(strokeOpacity) > 0 && Number(width) > 0
    if (filled || stroked) shapes.push({ ...geometry, points: geometry.points.map(point => apply(matrix, point)), filled, stroked })
  }
  if (shapes.length === 1) {
    const shape = shapes[0]
    if (shape.filled && filledCheck(shape.points) || !shape.closed && shape.stroked && checkMark(shape.points)) return '✓'
    if (shape.filled && filledPlus(shape.points, 0)) return '+'
    if (shape.filled && filledPlus(shape.points, Math.PI / 4)) return '×'
  }
  if (shapes.length === 2 && shapes.every(shape => shape.stroked && !shape.closed && shape.points.length === 2)) {
    const [a, b] = shapes.map(shape => subtract(shape.points[1], shape.points[0]))
    const [ma, mb] = shapes.map(shape => middle(shape.points[0], shape.points[1]))
    if (length(a) > 0 && length(b) > 0 && length(subtract(ma, mb)) < Math.min(length(a), length(b)) * 0.001
      && Math.abs(dot(a, b)) < length(a) * length(b) * 0.001) {
      if (Math.min(Math.abs(a.x), Math.abs(a.y)) < length(a) * 0.001) return '+'
      if (Math.abs(Math.abs(a.x) - Math.abs(a.y)) < length(a) * 0.001) return '×'
    }
  }
  return undefined
}
