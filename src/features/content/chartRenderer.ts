// SPDX-License-Identifier: MPL-2.0
import { init, use, type ECharts } from 'echarts/core'
import {
  BarChart, BoxplotChart, CustomChart, GaugeChart, HeatmapChart, LineChart,
  PieChart, RadarChart, ScatterChart, type CustomSeriesOption,
} from 'echarts/charts'
import {
  DataZoomComponent, GraphicComponent, GridComponent, LegendComponent, MarkLineComponent,
  RadarComponent, TooltipComponent, VisualMapComponent,
} from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import type { HbsChartSpec, HbsChartValue } from '@hongbaoshu/frontend-api/plugin'
import { translateActiveUiText } from '@/i18n/I18nProvider'

use([BarChart, BoxplotChart, CustomChart, GaugeChart, HeatmapChart, LineChart, PieChart,
  RadarChart, ScatterChart, DataZoomComponent, GraphicComponent, GridComponent, LegendComponent,
  RadarComponent, TooltipComponent, VisualMapComponent, MarkLineComponent, SVGRenderer])

function palette(node: HTMLElement) {
  const style = getComputedStyle(node)
  const token = (key: string, fallback: string) => style.getPropertyValue(key).trim() || fallback
  const preset = document.documentElement.dataset.themePreset
  const ink = preset === 'eink'
  const colors = ink ? ['#161616', '#575757', '#868686', '#434343'] : preset === 'dark'
    ? ['#72c5c4', '#f2a87f', '#a7b8f6', '#d9ba62', '#c399e8', '#86c98a']
    : ['#16767b', '#b0542f', '#4166ae', '#aa7416', '#8651a4', '#397e45']
  return {
    ink, colors, primary: token('--text-primary', '#252523'), secondary: token('--text-secondary', '#63635f'),
    surface: token('--surface-1', '#fff'), grid: token('--border-subtle', '#e5e5e2'),
    accent: token('--accent', colors[1]!),
  }
}

const interval: CustomSeriesOption['renderItem'] = (_params, api) => {
  const x = api.value(0)
  const [a, y] = api.coord([x, api.value(1)])
  const [, z] = api.coord([x, api.value(2)])
  if (![a, y, z].every(Number.isFinite)) return
  const style = { stroke: api.visual('color'), lineWidth: 1.5 }
  return { type: 'group', children: [
    { type: 'line', shape: { x1: a, x2: a, y1: y, y2: z }, style },
    ...[y, z].map(b => ({ type: 'line' as const, shape: { x1: a - 4, x2: a + 4, y1: b, y2: b }, style })),
  ] }
}

const histogram: CustomSeriesOption['renderItem'] = (_params, api) => {
  const [x, y] = api.coord([api.value(0), api.value(2)])
  const [right, base] = api.coord([api.value(1), 0])
  return { type: 'rect', shape: { x, y, width: right - x, height: base - y },
    style: { fill: api.visual('color'), stroke: api.visual('borderColor'), lineWidth: 1 } }
}

function bounds(spec: HbsChartSpec) {
  let min = Infinity, max = -Infinity
  for (const s of spec.series) for (const v of s.values) {
    if (typeof v === 'number') { min = Math.min(min, v); max = Math.max(max, v) }
  }
  return { min: min === Infinity ? 0 : min, max: max === -Infinity ? 1 : max }
}

function scalarOptions(spec: HbsChartSpec, theme: ReturnType<typeof palette>, width: number, height: number) {
  const value = spec.series[0].values[0]
  const min = spec.min ?? 0, max = spec.max ?? 100
  const ratio = (Number(value) - min) / (max - min)
  const color = theme.colors[0]
  const text = value === null ? '—' : String(value) + (spec.unit ? ' ' + spec.unit : '')
  const fontSize = Math.min(30, Math.max(14, Math.floor(width / (text.length + 2))))
  if (spec.type === 'gauge') return { series: [{
    type: 'gauge', min, max, radius: '79%', axisLine: { lineStyle: { width: 10, color: [[1, theme.grid]] } },
    progress: { show: true, width: 10 }, splitNumber: 4, splitLine: { show: false }, axisTick: { show: false },
    axisLabel: { color: theme.secondary, distance: 15 }, pointer: { width: 4, length: '50%' },
    detail: { color: theme.primary, fontSize, formatter: () => text, offsetCenter: [0, '84%'] }, data: [{ value }],
  }] }
  const tank = spec.type === 'level'
  const barWidth = tank ? Math.min(width * .48, 148) : width * .84
  const h = tank ? height - 30 : 12
  const x = (width - barWidth) / 2, y = tank ? 15 : height * .65
  const graphics: object[] = [{
    type: 'text', left: 'center', top: spec.type === 'metric' ? 'middle' : tank ? 'center' : '14%',
    style: { text, fontSize, fontWeight: 500, fill: theme.primary }, z: 4,
  }]
  if (spec.type !== 'metric') graphics.push(
    { type: 'rect', shape: { x, y, width: barWidth, height: h, r: 6 }, style: { fill: theme.grid } },
    { type: 'rect', shape: { x, y: tank ? y + h * (1 - ratio) : y, width: tank ? barWidth : barWidth * ratio,
      height: tank ? h * ratio : h, r: tank ? [0, 0, 6, 6] : 6 }, style: { fill: color, opacity: tank ? .32 : 1 } },
    ...[min, max].map((v, i) => ({ type: 'text', x: tank ? x + barWidth + 6 : x + barWidth * i,
      y: tank ? y + (1 - i) * h : y + h + 7,
      style: { text: String(v), fill: theme.secondary, align: !tank && i ? 'right' : 'left', verticalAlign: tank ? 'middle' : 'top' } })),
  )
  return { graphic: graphics }
}

function chartOptions(spec: HbsChartSpec, node: HTMLElement, width: number, height: number, snapshot: boolean) {
  const theme = palette(node)
  const { type, series, x, unit, xUnit } = spec
  const labels = x.map(String)
  const compact = width < 440
  const base = {
    color: theme.colors, animation: false, backgroundColor: theme.surface,
    textStyle: { color: theme.primary, fontFamily: 'system-ui, sans-serif' },
    tooltip: { show: !snapshot, renderMode: 'richText', confine: true, trigger: 'item',
      backgroundColor: theme.surface, textStyle: { color: theme.primary }, borderColor: theme.grid },
  }
  if (series.every(s => s.values.every(v => v === null))) return { ...base, graphic: {
    type: 'text', left: 'center', top: 'middle',
    style: { text: translateActiveUiText('暂无观测值'), fill: theme.secondary },
  } }
  if (['metric', 'level', 'gauge', 'progress'].includes(type)) {
    return { ...base, ...scalarOptions(spec, theme, width, height) }
  }
  if (type === 'pie' || type === 'donut') return { ...base, series: [{
    type: 'pie', radius: [type === 'pie' ? '0%' : '37%', compact ? '52%' : '64%'],
    label: { color: theme.primary, width: Math.max(42, width * .17), overflow: 'truncate' },
    labelLine: { length: 8, length2: 5 },
    data: series[0].values.map((value, i) => ({ name: labels[i], value })),
  }] }
  const legend = series.length > 1 && type !== 'heatmap'
    ? { type: 'scroll', top: 0, textStyle: { color: theme.secondary }, pageTextStyle: { color: theme.secondary } } : undefined
  if (type === 'radar') {
    const max = Math.max(1, bounds(spec).max)
    return { ...base, legend, radar: { radius: '56%', center: ['50%', '55%'],
      axisName: { color: theme.secondary, width: width * .19, overflow: 'truncate' },
      indicator: labels.map(name => ({ name, max })) },
      series: [{ type, data: series.map(s => ({ name: s.name, value: s.values })) }] }
  }
  const horizontal = type === 'horizontalBar'
  const heat = type === 'heatmap'
  const numeric = type === 'histogram' || (['scatter', 'line', 'area'].includes(type) && typeof x[0] === 'number')
  const percent = type === 'percentBar'
  const zoom = !snapshot && !heat && type !== 'histogram' && x.length > 1
  const slider = zoom && x.length * (horizontal ? 22 : 46) > (horizontal ? height : width)
  const common = { nameTextStyle: { color: theme.secondary }, axisLabel: { hideOverlap: true, color: theme.secondary },
    axisLine: { lineStyle: { color: theme.grid } }, splitLine: { lineStyle: { color: theme.grid } } }
  const domain = { ...common, name: xUnit, nameLocation: 'middle', nameGap: 29,
    ...(numeric ? { type: 'value', scale: true } : { type: 'category', data: labels, axisLabel: {
      ...common.axisLabel, width: horizontal ? width * .22 : width * .25, overflow: 'truncate' } }) }
  const range = { ...common, type: 'value', name: percent ? '%' : unit, ...(percent && { min: 0, max: 100 }) }
  const zoomAxis = horizontal ? { yAxisIndex: 0 } : { xAxisIndex: 0 }
  const cartesian = {
    ...base, legend, grid: { left: horizontal && xUnit ? 40 : 12, top: legend ? 56 : 31,
      right: slider && horizontal ? 36 : 20, bottom: (xUnit && !horizontal ? 32 : 12) + (slider && !horizontal ? 26 : heat ? 33 : 0),
      outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
    xAxis: horizontal ? range : domain, yAxis: horizontal ? domain : range,
    ...(zoom && { dataZoom: [
      { type: 'inside', ...zoomAxis, filterMode: 'none', zoomOnMouseWheel: 'ctrl', moveOnMouseMove: true },
      { type: 'slider', show: slider, ...zoomAxis, filterMode: 'none', showDataShadow: false, showDetail: false, brushSelect: false,
        borderColor: theme.grid, fillerColor: theme.grid, ...(horizontal ? { width: 12, right: 6 } : { height: 12, bottom: 5 }) },
    ] }),
  }
  if (heat) {
    const { min, max } = bounds(spec)
    return { ...cartesian, yAxis: { ...common, type: 'category', data: series.map(s => s.name) },
      visualMap: { min, max: max === min ? min + 1 : max, orient: 'horizontal', left: 'center', bottom: 0,
        textStyle: { color: theme.secondary }, text: [String(max), String(min)],
        inRange: { color: [theme.grid, theme.colors[0]] } },
      series: [{ type: 'heatmap', data: series.flatMap((s, j) => s.values.flatMap((v, i) => v === null ? [] : [[i, j, v]])) }] }
  }
  if (type === 'histogram') return { ...cartesian, series: [{ type: 'custom', renderItem: histogram,
    encode: { x: [0, 1], y: 2 }, itemStyle: { borderColor: theme.surface },
    data: series[0].values.map((v, i) => [x[i], x[i + 1], v]) }] }
  const totals = percent ? x.map((_, i) => series.reduce((total, s) => total + Number(s.values[i]), 0)) : []
  const sets = series.map((s, column) => {
    const valueAt = (v: HbsChartValue, i: number) => {
      // ECharts prepends ordinal indices to box tuples. Keep quote and CSV data immutable.
      if (type === 'boxplot') return Array.isArray(v) ? [...v] : [null, null, null, null, null]
      return percent ? Number(v) / totals[i] * 100 : numeric ? [x[i], v] : v
    }
    const line = type === 'area' || type === 'line'
    return { name: s.name, type: line ? 'line' : type === 'scatter' || type === 'boxplot' ? type : 'bar',
      data: s.values.map(valueAt),
      ...(type === 'boxplot' && { itemStyle: { color: theme.surface, borderColor: theme.colors[column % theme.colors.length] } }),
      ...(line && { connectNulls: false, symbolSize: 7, ...(theme.ink && { lineStyle: { type: ['solid', 'dashed', 'dotted'][column % 3] } }) }),
      ...(type === 'area' && { areaStyle: { opacity: .15 } }),
      ...((type === 'stackedBar' || percent) && { stack: 'total' }),
      ...(column === 0 && spec.threshold !== undefined && { markLine: { silent: true, symbol: 'none',
        label: { position: 'insideEndTop', color: theme.accent }, lineStyle: { color: theme.accent }, data: [{ yAxis: spec.threshold }] } }),
    }
  })
  const intervals = series.flatMap((s, i) => !s.low || !s.high ? [] : [{
    type: 'custom', name: s.name, renderItem: interval, encode: { x: 0, y: [1, 2] }, silent: true,
    itemStyle: { color: theme.colors[i % theme.colors.length] }, z: 5, clip: true,
    data: s.values.map((_, j) => [numeric ? x[j] : j, s.low?.[j], s.high?.[j]]),
  }])
  return { ...cartesian, series: [...sets, ...intervals] }
}

export function renderChart(spec: HbsChartSpec, container: HTMLElement, select: (row: number, column: number) => void) {
  const chart = init(container, undefined, { renderer: 'svg' })
  const paint = () => chart.setOption(chartOptions(spec, container, container.clientWidth, container.clientHeight, false), { notMerge: true })
  try { paint() } catch (error) { chart.dispose(); throw error }
  chart.on('click', event => {
    if (event.componentType !== 'series' || event.dataIndex === undefined) return
    if (spec.type === 'heatmap' && Array.isArray(event.data)) select(Number(event.data[0]), Number(event.data[1]))
    else if (spec.type !== 'radar') select(event.dataIndex, event.seriesIndex ?? 0)
  })
  return {
    resize() { chart.resize() },
    dispose() { chart.dispose() },
    svg() { return svg(chart) },
    reset() { paint() },
  }
}
function svg(chart: ECharts) {
  return chart.renderToSVGString({ useViewBox: true })
}

export function renderChartSnapshot(spec: HbsChartSpec) {
  const width = 720, height = 360
  const chart = init(null, undefined, { renderer: 'svg', ssr: true, width, height })
  try {
    chart.setOption(chartOptions(spec, document.documentElement, width, height, true))
    return svg(chart)
  } finally { chart.dispose() }
}
