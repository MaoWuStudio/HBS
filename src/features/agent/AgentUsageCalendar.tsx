// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Info } from 'lucide-react'
import type { AgentUsageDay } from '@shared/agents/agentUsage'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { segList, type PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import { buildAgentUsageWeeks } from './agentUsageActivity'
import { metricLabels, usageValue, type UsageFormat, type UsageMetric } from './agentUsagePresentation'

const unknownBackground = 'repeating-linear-gradient(135deg,var(--surface-2),var(--surface-2) 2px,var(--text-faint) 2px,var(--text-faint) 3px)'
const levels = [28, 50, 72, 100].map(value => `color-mix(in srgb, var(--accent) ${value}%, transparent)`)
export interface UsageSelection { start: string; end: string }

function dateKey(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

// The worker returns sparse exact ranges. Fill only the visible sheet, without
// inventing usage on missing dates or allocating a cell for every year in a query.
function sheet(days: AgentUsageDay[], since: number, until: number, offset: number) {
  const last = new Date(until)
  last.setDate(last.getDate() - offset * 364)
  const first = new Date(last)
  first.setDate(first.getDate() - 364)
  const byDate = new Map(days.map(day => [day.date, day]))
  const visible: AgentUsageDay[] = []
  for (const cursor = new Date(Math.max(since, first.getTime())); cursor < last; cursor.setDate(cursor.getDate() + 1)) {
    const date = dateKey(cursor)
    visible.push(byDate.get(date) ?? {
      date, active: false, measuredRequests: 0, unmeasuredRequests: 0, totalTokens: 0, backgroundRequests: 0, operations: 0,
    })
  }
  return { visible, earlier: first.getTime() > since }
}

export function useAgentUsageCalendar(
  format: UsageFormat, days: AgentUsageDay[], metric: UsageMetric, setMetric: (metric: UsageMetric) => void,
  open: (selection: UsageSelection) => void, range?: AgentUsageDay[],
  bounds?: { since: number; until: number }, ready = true,
): PrototypeFormBlockInput {
  const { tip } = useWorkbenchUi()
  const { number, text, locale } = format
  const [mode, setMode] = useState('每日')
  const [page, setPage] = useState({ since: 0, until: 0, offset: 0 })
  const offset = page.since === bounds?.since && page.until === bounds.until ? page.offset : 0
  const { visible, earlier } = useMemo(() => bounds
    ? sheet(days, bounds.since, bounds.until, offset)
    : { visible: days.length ? days : range ?? [], earlier: false }, [days, range, bounds, offset])
  const missing = days.some(day => day.unmeasuredRequests)
    ? days.some(day => day.measuredRequests) ? text('部分请求未提供完整用量。') : text('所有请求均缺少完整用量。')
    : null
  const { months, heat } = useMemo(() => {
    // Keep the workspace calendar's geometry during a filtered read. No
    // amounts, actions or tooltips from another scope are displayed.
    const calendar = visible
    const { weeks, offset } = buildAgentUsageWeeks(calendar)
    const strip = bounds && calendar.length <= 35 && mode === '每日'
    const positive = days.map(day => usageValue(day, metric)).filter((value): value is number => value !== null && value > 0).sort((a, b) => a - b)
    const cuts = [.35, .65, .88].map(value => positive[Math.floor(positive.length * value)] ?? 0)
    const monthFormatter = new Intl.DateTimeFormat(locale, { month: 'short' })
    const months = strip ? [] : calendar.flatMap((day, index) => {
      if (index && day.date.slice(0, 7) === calendar[index - 1].date.slice(0, 7)) return []
      const column = Math.floor((index + offset) / 7) + 1
      if (column > weeks.length - 3) return []
      return [{ name: monthFormatter.format(new Date(`${day.date}T00:00:00`)), column: `${column} / span 4` }]
    })
    if (months.length > 1 && Number.parseInt(months[1].column, 10) < 5) months.shift()
    const periods = strip ? calendar.map(day => ({ start: day.date, end: day.date, cells: [day] })) : weeks
    if (!ready) return { months, heat: periods.map(week => ({
      cells: week.cells.map(day => ({ hidden: !day, bg: 'var(--surface-2)' })),
    })) }
    let running = 0, measured = 0, unmeasured = 0
    if (mode === '累计' && earlier) {
      for (const day of days) {
        if (day.date >= calendar[0].date) break
        running += usageValue(day, metric) ?? 0
        measured += day.measuredRequests
        unmeasured += day.unmeasuredRequests
      }
    }
    const columns = periods.map(week => {
      if (mode !== '累计') { running = 0; measured = 0; unmeasured = 0 }
      for (const day of week.cells) {
        if (!day) continue
        running += usageValue(day, metric) ?? 0
        measured += day.measuredRequests
        unmeasured += day.unmeasuredRequests
      }
      return { ...week, value: metric === 'totalTokens' && !measured && unmeasured ? null : running, missing: unmeasured }
    })
    const maximum = Math.max(1, ...columns.map(column => column.value ?? 0))
    const detail = (value: number | null, missing: number) => {
      if (metric !== 'totalTokens') return `${text(metricLabels[metric])} · ${number(value)}`
      if (value === null) return text('有调用，Token 用量未完整上报')
      return `${number(value)} tokens${missing ? text(' · 部分请求用量未知') : ''}`
    }
    const heat = columns.map(column => {
      if (mode === '每日') return { cells: column.cells.map(day => {
        if (!day) return { hidden: true }
        const value = usageValue(day, metric)
        const level = value == null || value <= 0 ? -1 : value <= cuts[0] ? 0 : value <= cuts[1] ? 1 : value <= cuts[2] ? 2 : 3
        const description = day.active ? detail(value, day.unmeasuredRequests) : text('无活动')
        const bg = value === null ? unknownBackground : level < 0 ? 'var(--surface-2)' : levels[level]
        return { label: `${day.date} · ${description}`, bg, partial: metric === 'totalTokens' && value !== null && day.unmeasuredRequests > 0,
          ...tip(day.date, undefined, description), click: () => open({ start: day.date, end: day.date }) }
      }) }
      const label = mode === '累计' ? text('截至 {{date}} 累计', { date: column.end }) : `${column.start} — ${column.end}`
      const description = detail(column.value, column.missing)
      const height = column.value === null ? 0 : Math.ceil(column.value / maximum * 7)
      return { label: `${label} · ${description}`, ...tip(label, undefined, description),
        click: () => open({ start: mode === '累计' && bounds ? dateKey(new Date(bounds.since)) : mode === '累计' ? calendar[0].date : column.start, end: column.end }),
        cells: Array.from({ length: 7 }, (_, index) => ({ bg: column.value === null && index === 6 ? unknownBackground : index >= 7 - height ? 'var(--accent)' : 'var(--surface-2)' })) }
    })
    return { months, heat }
  }, [days, visible, earlier, bounds, ready, locale, metric, mode, number, open, text, tip])
  return {
    isHeat: true, heatSegs: segList(['每日', '每周', '累计'], mode, setMode, text), heatColumnCount: heat.length || 52, months, heat,
    heatTitle: <ThemedSelect className="hbs-usage-select" aria-label={text('活动指标')} value={metric} onChange={event => setMetric(event.target.value as UsageMetric)}>
      {Object.entries(metricLabels).map(([key, name]) => <option key={key} value={key}>{text(name)}</option>)}
    </ThemedSelect>,
    heatLegend: <div className="hbs-usage-legend">
      {bounds && visible.length > 0 && <span className="hbs-usage-span">
        {(earlier || offset > 0) && <button type="button" className="hbs-usage-btn" aria-label={text('查看更早日期')} disabled={!earlier}
          onClick={() => setPage({ ...bounds, offset: offset + 1 })}><ChevronLeft size={13} /></button>}
        {visible[0].date} — {visible.at(-1)!.date}
        {(earlier || offset > 0) && <button type="button" className="hbs-usage-btn" aria-label={text('查看更晚日期')} disabled={!offset}
          onClick={() => setPage({ ...bounds, offset: offset - 1 })}><ChevronRight size={13} /></button>}
      </span>}
      {mode === '每日' && <span>{text('低')}{levels.map(bg => <i key={bg} style={{ background: bg }} />)}{text('高')}</span>}
      {metric === 'totalTokens' && <span><i style={{ background: unknownBackground }} />{text('用量未知')}</span>}
      {missing && <span className="hbs-usage-legend-note"><span>{missing}</span>
        <span tabIndex={0} aria-label={missing} role="img" data-hbs-tooltip={missing}><Info size={13} aria-hidden="true" /></span>
      </span>}
      <button type="button" className="hbs-usage-btn" disabled={!ready || !visible.length} onClick={() => open({ start: visible[0].date, end: visible.at(-1)!.date })}>{text('查看明细')}</button>
    </div>,
  }
}
