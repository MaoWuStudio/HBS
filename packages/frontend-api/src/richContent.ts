// SPDX-License-Identifier: Apache-2.0
/** Portable data only. Do not forward a caller's chart options to a drawing engine. */
const kinds = [
  'line', 'area', 'scatter', 'bar', 'horizontalBar', 'stackedBar', 'percentBar', 'histogram',
  'pie', 'donut', 'radar', 'heatmap', 'boxplot', 'gauge', 'level', 'progress', 'metric',
] as const
export type HbsChartKind = typeof kinds[number]
export type HbsBox = readonly [number, number, number, number, number]
export type HbsChartValue = number | HbsBox | null
export interface HbsChartSeries {
  readonly name: string
  readonly values: readonly HbsChartValue[]
  readonly low?: readonly (number | null)[]
  readonly high?: readonly (number | null)[]
}
export interface HbsChartSpec {
  readonly type: HbsChartKind
  readonly title: string
  readonly unit: string
  readonly xUnit: string
  readonly x: readonly string[] | readonly number[]
  readonly series: readonly HbsChartSeries[]
  readonly min?: number
  readonly max?: number
  readonly threshold?: number
}
export type HbsRichBlockRequest = {
  type: 'rich-content:render'
  language: 'chart' | 'mermaid'
  source: string
}
export interface HbsRichBlockImage {
  readonly mediaType: 'image/svg+xml'
  readonly dataUrl: string
  readonly label: string
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const invalid = (field: string): never => { throw new TypeError('Invalid chart: ' + field) }
function label(v: unknown, field: string, fallback?: string): string {
  if ((v === undefined || v === '' && fallback === '') && fallback !== undefined) return fallback
  return typeof v === 'string' && v.trim() ? v : invalid(field)
}
function readValue(v: unknown, box: boolean): HbsChartValue {
  if (v === null) return null
  if (!box) return finite(v) ? v : invalid('values')
  if (!Array.isArray(v) || v.length !== 5 || !v.every(finite) ||
    v.some((x, i) => i > 0 && x < v[i - 1]!)) return invalid('boxplot [min, Q1, median, Q3, max]')
  return [v[0]!, v[1]!, v[2]!, v[3]!, v[4]!]
}
function numberList(raw: unknown, count: number): (number | null)[] {
  if (!Array.isArray(raw) || raw.length !== count) return invalid('interval length')
  return Array.from(raw, v => v === null || finite(v) ? v : invalid('interval'))
}

/** Parse the chart fence or its JSON value. Numeric X coordinates retain their spacing. */
export function parseHbsChart(input: unknown): HbsChartSpec {
  const raw: unknown = typeof input === 'string' ? JSON.parse(input) : input
  if (!record(raw)) return invalid('object')
  const type = kinds.find(k => k === raw.type)
  if (!type) return invalid('type')
  const title = label(raw.title, 'title', '')
  const unit = label(raw.unit, 'unit', '')
  const xUnit = label(raw.xUnit, 'xUnit', '')
  const scalar = ['level', 'gauge', 'progress', 'metric'].includes(type)
  const single = scalar || type === 'pie' || type === 'donut' || type === 'histogram'
  const entries: unknown = scalar && raw.value !== undefined
    ? [{ name: title || type, values: [raw.value] }] : raw.series
  const axis: unknown = raw.x ?? (scalar ? [title || type] : undefined)
  if (!Array.isArray(axis) || !axis.length || !Array.isArray(entries) || !entries.length ||
    (single && entries.length !== 1) || (scalar && axis.length !== 1)) return invalid('x / series')
  const x = axis.every(finite) ? Array.from(axis) : Array.from(axis, v => label(v, 'x'))
  const bins = type === 'histogram'
  if (bins && (typeof x[0] !== 'number' || x.length < 2)) return invalid('bin edges')
  if ((bins || (typeof x[0] === 'number' && (type === 'line' || type === 'area'))) &&
    x.some((v, i) => i > 0 && v <= x[i - 1]!)) return invalid('increasing x')
  if (type === 'radar' && x.length < 3) return invalid('radar dimensions')
  const count = x.length - Number(bins)
  const series = Array.from(entries, (s): HbsChartSeries => {
    if (!record(s) || !Array.isArray(s.values) || s.values.length !== count) return invalid('series length')
    const name = label(s.name, 'series name', entries.length === 1 ? title || type : undefined)
    const values = Array.from(s.values, v => readValue(v, type === 'boxplot'))
    if (['pie', 'donut', 'percentBar', 'radar', 'histogram'].includes(type) &&
      values.some(v => !finite(v) || v < 0)) return invalid('nonnegative observations')
    if (type === 'stackedBar' && values.includes(null)) return invalid('stack requires complete observations')
    if (s.low === undefined && s.high === undefined) return { name, values }
    if (!['line', 'scatter', 'bar'].includes(type) || (type === 'bar' && entries.length !== 1)) return invalid('interval chart type')
    const low = numberList(s.low, count)
    const high = numberList(s.high, count)
    values.forEach((v, i) => {
      const a = low[i], b = high[i]
      if (v === null ? a !== null || b !== null : !finite(v) || !finite(a) || !finite(b) || a > v || b < v) invalid('low / high')
    })
    return { name, values, low, high }
  })
  if (new Set(series.map(s => s.name)).size !== series.length) return invalid('duplicate series name')
  if (type !== 'scatter' && new Set<number | string>(x).size !== x.length) return invalid('duplicate x')
  if (type === 'percentBar' && x.some((_, i) => !series.some(s => Number(s.values[i]) > 0))) return invalid('empty percentage base')
  if ((type === 'pie' || type === 'donut') && !series[0]!.values.some(v => Number(v) > 0)) return invalid('empty total')
  const result = { type, title, unit, xUnit, x, series }
  if (scalar && type !== 'metric') {
    const min = raw.min === undefined ? 0 : raw.min
    const max = raw.max === undefined ? 100 : raw.max
    const v = series[0]!.values[0]
    if (!finite(min) || !finite(max) || min >= max || !finite(v) || v < min || v > max) return invalid('min / value / max')
    return { ...result, min, max }
  }
  if (raw.threshold !== undefined) {
    if (!finite(raw.threshold) || !['line', 'area', 'bar', 'scatter'].includes(type)) return invalid('threshold')
    return { ...result, threshold: raw.threshold }
  }
  return result
}

/** A snapshot of the selected observation, independent of displayed precision and zoom. */
export function chartObservation(spec: HbsChartSpec, row: number, column: number) {
  const s = spec.series[column]
  const v = s?.values[row]
  const x = spec.x[row]
  if (!s || v === undefined || x === undefined || !Number.isInteger(row) || !Number.isInteger(column)) return invalid('observation')
  const range = spec.type === 'histogram' ? [x, spec.x[row + 1]] as const : undefined
  const low = s.low?.[row], high = s.high?.[row]
  return { title: spec.title, series: s.name, row, column, x, xUnit: spec.xUnit, value: v, unit: spec.unit,
    ...(range && { range }), ...(finite(low) && finite(high) && { low, high }) }
}

/** A local, non-executable preview. The caller owns layout, controls and the request transport. */
export async function renderRichBlock(
  request: (block: HbsRichBlockRequest) => Promise<unknown>,
  language: HbsRichBlockRequest['language'],
  source: string,
): Promise<HTMLImageElement> {
  const result = await request({ type: 'rich-content:render', language, source })
  if (!record(result) || result.mediaType !== 'image/svg+xml' || typeof result.label !== 'string' ||
    typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/svg+xml;charset=utf-8,')) {
    throw new TypeError('Invalid rich block response')
  }
  const image = document.createElement('img')
  image.alt = result.label
  image.src = result.dataUrl
  return image
}
