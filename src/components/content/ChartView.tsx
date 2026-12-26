// SPDX-License-Identifier: MPL-2.0
import { useContext, useEffect, useRef, useState } from 'react'
import { ChartNoAxesCombined, Code2, RotateCcw, Table2, TextQuote } from 'lucide-react'
import { chartObservation, type HbsChartSpec, type HbsChartValue } from '@hongbaoshu/frontend-api/plugin'
import { usePreviewVisible } from '@/features/chat/activity/ActivityPreview'
import { useMessagePresentationState } from '@/features/chat/activity/messagePresentationState'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { FigureActions } from './FigureActions'
import { ChartQuoteContext } from './ChartBlock'
import { CodeBlock } from './CodeBlock'
import './ChartView.css'

function display(value: HbsChartValue) {
  return value === null ? '—' : typeof value === 'number' ? String(value) : value.join(' / ')
}
function position(spec: HbsChartSpec, i: number) {
  return spec.type === 'histogram' ? spec.x[i] + ' – ' + spec.x[i + 1] : String(spec.x[i])
}
function reading(spec: HbsChartSpec, i: number, j: number) {
  const s = spec.series[j]
  const range = s.low && s.low[i] !== null ? ' [' + s.low[i] + ', ' + s.high?.[i] + ']' : ''
  return display(s.values[i]) + range
}
function observationText(spec: HbsChartSpec, i: number, j: number) {
  const v = chartObservation(spec, i, j)
  const what = v.value === null ? 'null' : reading(spec, i, j) + (v.unit ? ' ' + v.unit : '')
  const name = [...new Set([v.title, v.series, position(spec, i) + (v.xUnit ? ' ' + v.xUnit : '')].filter(Boolean))]
  return name.join(' · ') + ' = ' + what
}
function csv(spec: HbsChartSpec) {
  const escape = (v: string) => '"' + (/^\s*[=+@-]/u.test(v) ? "'" : '') + v.replaceAll('"', '""') + '"'
  const lines = [ [spec.xUnit || 'X', ...spec.series.map(s => s.name + (spec.unit ? ' (' + spec.unit + ')' : ''))].map(escape).join(',') ]
  spec.series[0].values.forEach((_, i) => {
    lines.push([spec.type !== 'histogram' && typeof spec.x[i] === 'number' ? spec.x[i] : escape(position(spec, i)),
      ...spec.series.map((s, j) => s.values[i] === null ? '' : typeof s.values[i] === 'number' && !s.low ? s.values[i] : escape(reading(spec, i, j)))].join(','))
  })
  return lines.join('\r\n')
}

type Mode = 'chart' | 'table' | 'source'
type Plot = ReturnType<typeof import('@/features/content/chartRenderer').renderChart>
export default function ChartView({ spec, source }: { spec: HbsChartSpec; source: string }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const theme = useThemeOptional()
  const quote = useContext(ChartQuoteContext)
  const [mode, setMode] = useMessagePresentationState<Mode>('chart-mode', 'chart')
  const [selection, setSelection] = useMessagePresentationState<[number, number] | null>('chart-point', null)
  const [error, setError] = useState(false)
  const box = useRef<HTMLElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const plot = useRef<Plot | null>(null)
  const visible = usePreviewVisible(box, mode === 'chart')
  const label = spec.title || t('content.diagram.label')
  const selected = selection && spec.series[selection[1]]?.values[selection[0]] !== undefined ? selection : null
  const scalar = ['metric', 'gauge', 'level', 'progress'].includes(spec.type)
  const point = selected ?? (scalar ? [0, 0] as const : null)
  const description = point ? observationText(spec, point[0], point[1]) : ''
  const rows = spec.series[0].values
  useEffect(() => {
    const element = stage.current
    if (!element || !visible) return
    let live = true
    let size: ResizeObserver | undefined
    setError(false)
    void import('@/features/content/chartRenderer').then(({ renderChart }) => {
      if (!live) return
      const instance = renderChart(spec, element, (i, j) => setSelection([i, j]))
      plot.current = instance
      if (typeof ResizeObserver !== 'undefined') {
        size = new ResizeObserver(() => {
          if (live && element.clientWidth && element.clientHeight) instance.resize()
        })
        size.observe(element)
      }
    }).catch(() => { if (live) setError(true) })
    return () => { live = false; size?.disconnect(); plot.current?.dispose(); plot.current = null }
  }, [visible, spec, theme, setSelection])
  return <figure className="hbs-chart-view" ref={box} aria-label={label} data-kind={spec.type}>
    <figcaption>
      <strong>{label}{spec.unit && ['pie', 'donut', 'radar', 'heatmap', 'percentBar'].includes(spec.type) ? ' · ' + spec.unit : ''}</strong>
      <div className="hbs-chart-tabs">
        {([['chart', uiText('图表'), ChartNoAxesCombined], ['table', uiText('数据'), Table2],
          ['source', t('content.diagram.source'), Code2]] as const).map(([value, name, Icon]) =>
          <button key={value} type="button" aria-label={name} data-hbs-tooltip={name} aria-pressed={mode === value} onClick={() => setMode(value)}><Icon size={15} /></button>)}
      </div>
      <div className="hbs-chart-actions">
        {mode === 'chart' && !scalar && <button type="button" aria-label={uiText('重置视图')} data-hbs-tooltip={uiText('重置视图')} onClick={() => plot.current?.reset()}><RotateCcw size={15} /></button>}
        <FigureActions owner={box} source={source} format={mode === 'chart' ? 'SVG' : mode === 'table' ? 'CSV' : 'JSON'}
          read={() => mode === 'table' ? csv(spec) : mode === 'source' ? source : plot.current!.svg()} />
      </div>
    </figcaption>
    {mode === 'chart' && !error && <div ref={stage} className="hbs-chart-stage" role="img" aria-label={label} />}
    {mode === 'chart' && error && <div role="status">{t('content.diagram.unavailable')}</div>}
    {(mode === 'source' || mode === 'chart' && error) && <CodeBlock language="chart" text={source} />}
    {mode === 'table' && <div className="hbs-chart-table"><table>
      <thead><tr><th scope="col">{spec.xUnit || 'X'}</th>{spec.series.map(s => <th key={s.name} scope="col">{s.name}</th>)}</tr></thead>
      <tbody>{rows.map((_, i) => <tr key={i}><th scope="row">{position(spec, i)}</th>
        {spec.series.map((s, j) => <td key={s.name}><button type="button"
          aria-pressed={point?.[0] === i && point[1] === j} aria-label={observationText(spec, i, j)}
          onClick={() => setSelection([i, j])}>{reading(spec, i, j)}</button></td>)}</tr>)}</tbody>
    </table></div>}
    {point && (!scalar || quote) && mode !== 'source' && <div className="hbs-chart-reading">
      <span aria-live="polite">{scalar ? '' : description}</span>
      {quote && <button type="button" onClick={() => quote(description)}><TextQuote size={15} />{uiText('引用')}</button>}
    </div>}
  </figure>
}
