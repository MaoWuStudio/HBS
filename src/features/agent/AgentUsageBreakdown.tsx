// SPDX-License-Identifier: MPL-2.0
import { memo, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChartNoAxesColumn, Check, ChevronRight, Copy, Pin, PinOff, Table2 } from 'lucide-react'
import {
  agentUsageDimensions, isLegacyCacheMaintenance, type AgentUsageDimension, type AgentUsageGroup,
  type AgentUsageMetrics, type AgentUsageSnapshot,
} from '@shared/agents/agentUsage'
import { CACHE_TTLS } from '@shared/providers/cacheUsage'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { groupLabel, metricLabels, usageDimensionLabels, usageValue, type UsageFormat } from './agentUsagePresentation'
import './agentUsageAnalysis.css'

const labels = {
  ...metricLabels, rate: '缓存命中率', retries: '已记录重试',
  inputTokens: '输入', outputTokens: '输出', cachedInputTokens: '缓存读取', cacheCreationInputTokens: '缓存写入',
}
type Metric = keyof typeof labels
const quick = [['requests', '请求'], ['totalTokens', 'Token'], ['rate', '命中率'], ['retries', '重试']] as const
const more = ['backgroundRequests', 'operations', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheCreationInputTokens'] as const
const hints: Record<Metric, string> = {
  requests: '模型请求包含重试。同一操作可能发出多次请求。',
  totalTokens: '仅统计用量完整的请求。输入扣除缓存读取后加上输出。',
  rate: '同批可配对请求的缓存读取总量除以输入总量。',
  retries: '已标记为重试的请求数。重试后仍可能成功。',
  backgroundRequests: '模型在后台收到的请求数，含重试。',
  operations: '主机记录的任务执行次数，包含未调用模型的操作。',
  inputTokens: '按上报值统计，输入已包含缓存读取和写入。',
  outputTokens: '按上报值统计，缺少记录时显示横线。',
  cachedInputTokens: '缓存读取只统计有对应输入的记录。',
  cacheCreationInputTokens: '普通输入只统计读写齐全的请求。按时长列出的写入已包含在写入总量内，仅统计已上报的明细。',
}

function value(item: AgentUsageMetrics, metric: Metric) {
  if (metric === 'rate') return item.cacheMeasuredInputTokens && item.cachedInputTokens != null
    ? item.cachedInputTokens / item.cacheMeasuredInputTokens : null
  if (metric === 'requests') return usageValue(item, metric)
  return item[metric]
}

function display(item: AgentUsageMetrics, metric: Metric, format: UsageFormat) {
  return metric === 'rate' ? format.cacheRate(item) : format.number(value(item, metric))
}

function coverage(item: AgentUsageMetrics, key: 'measuredRequests' | 'cacheMeasuredRequests', format: UsageFormat) {
  return format.number(item[key]) + ' / ' + format.number(usageValue(item, 'requests'))
}

function rankedGroups(snapshot: AgentUsageSnapshot, dimension: AgentUsageDimension, metric: Metric, format: UsageFormat) {
  const names = new Set<string>(), duplicates = new Set<string>()
  const rows = snapshot.groups[dimension].map(group => {
    const name = group.key === '' ? format.text('未归属') : format.name(dimension, group.key, group)
    if (names.has(name)) duplicates.add(name)
    names.add(name)
    return { group, name, full: group.key === '' ? name : groupLabel(format, dimension, group), amount: value(group, metric) }
  })
  for (const row of rows) if (duplicates.has(row.name)) row.name = row.full
  return rows.sort((a, b) => (b.amount ?? -1) - (a.amount ?? -1))
}

interface Column {
  label: string
  read: (item: AgentUsageMetrics) => string
}
function tableColumns(snapshot: AgentUsageSnapshot, metric: Metric, format: UsageFormat) {
  const { text, number } = format
  const column = (key: Metric): Column => ({ label: text(labels[key]), read: item => display(item, key, format) })
  const columns: Column[] = [
    column('requests'), column('totalTokens'),
    { label: text('已计量请求'), read: item => coverage(item, 'measuredRequests', format) },
    { label: text('可配对请求'), read: item => coverage(item, 'cacheMeasuredRequests', format) },
    column('rate'), column('retries'), column('inputTokens'), column('outputTokens'),
    column('cachedInputTokens'), column('cacheCreationInputTokens'), column('backgroundRequests'), column('operations'),
  ]
  if (snapshot.cacheMeasuredInputTokens != null) columns.push({ label: text('配对输入'), read: item => number(item.cacheMeasuredInputTokens) })
  if (snapshot.partialCacheRequests) columns.push({ label: text('缓存部分上报'), read: item => number(item.partialCacheRequests) })
  if (snapshot.ordinaryInputTokens !== undefined) columns.push({ label: text('普通输入'), read: item => number(item.ordinaryInputTokens) })
  for (const ttl of CACHE_TTLS) {
    if (snapshot.cacheWriteTokensByTtl?.[ttl] !== undefined) {
      columns.push({ label: text('缓存写入') + ' · ' + ttl, read: item => number(item.cacheWriteTokensByTtl?.[ttl]) })
    }
  }
  const active = column(metric)
  return [active, ...columns.filter(entry => entry.label !== active.label)]
}

function IdentifierButton({ id, format }: { id: string; format: UsageFormat }) {
  const { copy, copied } = useCopyFeedback(id)
  const ui = useWorkbenchUi()
  const label = format.text(copied ? '已复制' : '复制标识')
  return <button type="button" className="hbs-usage-btn" aria-label={label} data-hbs-tooltip={copied ? label : id}
    onClick={() => void copy(() => navigator.clipboard.writeText(id)).catch(() => ui.notify(format.text('复制失败'), 'error'))}>
    {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
  </button>
}

type Rows = ReturnType<typeof rankedGroups>

// The inspector changes on every hover. Keep the potentially long table out of that render path.
const AnalysisList = memo(function AnalysisList({ format, snapshot, dimension, metric, rows, table, pin, setPin, setPreview }: {
  format: UsageFormat; snapshot: AgentUsageSnapshot; dimension: AgentUsageDimension; metric: Metric; rows: Rows
  table: boolean; pin?: string; setPin: (key?: string) => void; setPreview: (key?: string) => void
}) {
  const { text } = format
  const list = useRef<HTMLDivElement>(null)
  const total = value(snapshot, metric)
  const largest = metric === 'rate' ? 1 : rows[0]?.amount || 1
  const heading = text('按{{name}}分布', { name: text(usageDimensionLabels[dimension]) })
  const columns = table ? tableColumns(snapshot, metric, format) : []
  // Legacy reads are listed in their own operation/kind but excluded from the default aggregate.
  const additive = metric !== 'rate' && !(metric === 'cachedInputTokens'
    && (dimension === 'operation' || dimension === 'kind') && rows.some(({ group }) =>
      isLegacyCacheMaintenance(dimension === 'operation' ? { operation: group.key } : { kind: group.key })))

  const toggle = (key: string) => {
    setPin(key === pin ? undefined : key)
    setPreview(undefined)
  }
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 :
      event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : undefined
    if (next === undefined) return
    event.preventDefault()
    list.current?.querySelectorAll<HTMLButtonElement>('.hbs-analysis-row')[(next + rows.length) % rows.length].focus()
  }

  const renderRow = ({ group, name, full, amount }: Rows[number], index: number) => {
    const selected = group.key === pin
    const reading = display(group, metric, format)
    const share = additive && total && amount !== null ? text('占比 {{value}}', { value: format.share(amount, total) }) : ''
    const tip = [full, share].filter(Boolean).join(' · ')
    const pointer = {
      onPointerEnter: (event: React.PointerEvent) => { if (pin === undefined && event.pointerType !== 'touch') setPreview(group.key) },
      onPointerLeave: () => { if (pin === undefined) setPreview(undefined) },
    }
    const button = <button type="button" key={group.key} className="hbs-analysis-row"
      aria-label={[full, text(labels[metric]) + ' ' + reading, share].filter(Boolean).join(' · ')}
      data-hbs-tooltip={tip} aria-pressed={selected}
      tabIndex={group.key === (pin ?? rows[0].group.key) ? 0 : -1}
      onKeyDown={event => navigate(event, index)}
      onFocus={() => setPreview(group.key)} onBlur={() => setPreview(undefined)}
      onClick={() => toggle(group.key)} {...(table ? {} : pointer)}>
      <span className="hbs-analysis-name"><span>{name}</span>{selected && <Pin size={13} aria-hidden="true" />}</span>
      {!table && <>
        <span aria-hidden="true" className="hbs-analysis-track">
          {amount !== null && <span style={{ width: String(amount / largest * 100) + '%' }} />}
        </span>
        <span>{reading}</span>
      </>}
    </button>
    return table ? <tr key={group.key} {...pointer} data-selected={selected || undefined}>
      <th scope="row">{button}</th>
      {columns.map(column => <td key={column.label} onClick={event => {
        event.currentTarget.closest('tr')?.querySelector('button')?.focus({ preventScroll: true })
        toggle(group.key)
      }}>{column.read(group)}</td>)}
    </tr> : button
  }

  return <div ref={list} data-pinned={pin !== undefined || undefined} className={'hbs-analysis-list' + (table ? ' hbs-usage-table' : '')}
    role="region" aria-label={heading}>
    {table ? <table aria-label={heading}>
      <thead><tr><th scope="col">{text(usageDimensionLabels[dimension])}</th>
        {columns.map((column, index) => <th key={column.label} scope="col" aria-sort={index === 0 ? 'descending' : undefined}>{column.label}</th>)}
      </tr></thead>
      <tbody>{rows.map(renderRow)}</tbody>
      <tfoot><tr><th scope="row">{text('合计')}</th>
        {columns.map(column => <td key={column.label}>{column.read(snapshot)}</td>)}
      </tr></tfoot>
    </table> : rows.map(renderRow)}
  </div>
})

export function useAnalysisView() {
  const [dimension, setDimension] = useState<AgentUsageDimension>('provider')
  const [metric, setMetric] = useState<Metric>('requests')
  const [table, setTable] = useState(false)
  return { dimension, setDimension, metric, setMetric, table, setTable }
}

interface AnalysisProps {
  view: ReturnType<typeof useAnalysisView>
  format: UsageFormat
  snapshot: AgentUsageSnapshot
  toolbar?: HTMLElement | null
  onDetails: (dimension?: AgentUsageDimension, key?: string) => void
}

export function AgentUsageAnalysis({ view, format, snapshot, toolbar, onDetails }: AnalysisProps) {
  const { text, number } = format
  const { dimension, setDimension, metric, setMetric, table, setTable } = view
  const [pin, setPin] = useState<string>()
  const [preview, setPreview] = useState<string>()
  const metrics = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => rankedGroups(snapshot, dimension, metric, format), [snapshot, dimension, metric, format])
  const pinned = rows.find(row => row.group.key === pin)
  const current = pinned ?? rows.find(row => row.group.key === preview)
  const item = current?.group ?? snapshot
  const legacy = snapshot.groups.operation.some(group => isLegacyCacheMaintenance({ operation: group.key }))
  const rateHint = [text(hints.rate), legacy && text('历史缓存维护计入总用量，默认命中率排除这类请求。')].filter(Boolean).join(' ')
  const viewLabel = text(table ? '查看图表' : '查看数据表')
  const otherMetric = more.find(key => key === metric)

  const switchMetric = (next: Metric) => {
    setPreview(undefined)
    setMetric(next)
  }
  const clearPin = () => {
    setPreview(undefined)
    setPin(undefined)
    metrics.current?.querySelector<HTMLElement>('button[aria-pressed="true"],select[data-active]')?.focus({ preventScroll: true })
  }
  const controls = <div className="hbs-analysis-controls">
    <ThemedSelect aria-label={text('分布维度')} className="hbs-usage-select" value={dimension} onChange={event => {
      const next = agentUsageDimensions.find(key => key === event.target.value)
      if (next) { setDimension(next); setPin(undefined); setPreview(undefined) }
    }}>
      {agentUsageDimensions.map(key => <option key={key} value={key}>{text('按{{name}}分布', { name: text(usageDimensionLabels[key]) })}</option>)}
    </ThemedSelect>
    <button type="button" className="hbs-usage-btn" aria-label={viewLabel} data-hbs-tooltip={viewLabel}
      onClick={() => { setTable(!table); setPreview(undefined) }}>
      {table ? <ChartNoAxesColumn size={16} aria-hidden="true" /> : <Table2 size={16} aria-hidden="true" />}
    </button>
  </div>

  const name = current?.name ?? text('合计')
  const identifier = pinned && identifierFor(dimension, pinned.group)
  return <section className="hbs-usage-analysis" onKeyDown={event => {
    if (event.key === 'Escape' && current && !event.defaultPrevented) {
      event.stopPropagation()
      clearPin()
    }
  }}>
    {toolbar ? createPortal(controls, toolbar) : controls}
    <div className="hbs-analysis-top">
      <div className="hbs-analysis-total">
        <strong>{rows.length ? display(snapshot, metric, format) : '—'}</strong>
        <span>{text(labels[metric])}</span>
        <FieldInfo label={text(labels[metric])} hint={metric === 'rate' ? rateHint : text(hints[metric])} />
      </div>
      <div className="hbs-analysis-metrics" role="group" aria-label={text('分析指标')} ref={metrics}>
        {quick.map(([key, label]) => <button key={key} type="button" className="hbs-usage-btn" aria-pressed={metric === key}
          onClick={() => switchMetric(key)}>{text(label)}</button>)}
        <ThemedSelect className="hbs-usage-select" aria-label={text('更多指标')} value={otherMetric ?? ''} data-active={otherMetric ? true : undefined}
          onChange={event => {
            const next = more.find(key => key === event.target.value)
            if (next) switchMetric(next)
          }}>
          <option value="" hidden disabled>{text('更多指标')}</option>
          {more.map(key => <option key={key} value={key}>{text(labels[key])}</option>)}
        </ThemedSelect>
      </div>
    </div>
    {!rows.length ? <p className="hbs-analysis-empty" role="status">{text('当前范围没有已记录的活动')}</p> : <>
      <AnalysisList key={dimension + ':' + metric + ':' + table} format={format} snapshot={snapshot} dimension={dimension}
        metric={metric} rows={rows} table={table} pin={pinned?.group.key} setPin={setPin} setPreview={setPreview} />
      <div className="hbs-analysis-summary">
        <div className="hbs-analysis-inspector">
          <strong data-hbs-tooltip={current?.full}>{name}</strong>
          {identifier && <IdentifierButton id={identifier} format={format} />}
          {pinned && <button type="button" className="hbs-usage-btn" onClick={clearPin}
            aria-label={text('取消固定')} data-hbs-tooltip={text('取消固定')}><PinOff size={14} aria-hidden="true" /></button>}
          <button type="button" className="hbs-usage-btn" aria-label={text('查看明细')}
            onClick={() => pinned ? onDetails(dimension, pinned.group.key) : onDetails()}>
            {text('查看明细')}<ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
        <dl>
          <div><dt>{text('模型请求')}</dt><dd>{number(usageValue(item, 'requests'))}</dd></div>
          <div><dt>{text('已计量请求')}<FieldInfo label={text('已计量请求')} hint={text('有完整输入、缓存读取和输出记录的请求数 / 总请求数。')} /></dt>
            <dd>{coverage(item, 'measuredRequests', format)}</dd></div>
          <div><dt>{text('可配对请求')}<FieldInfo label={text('可配对请求')} hint={text('能配对缓存读取和对应输入的请求数 / 总请求数。')} /></dt>
            <dd>{coverage(item, 'cacheMeasuredRequests', format)}</dd></div>
          <div><dt>{text('缓存命中率')}<FieldInfo label={text('缓存命中率')} hint={rateHint} /></dt><dd>{format.cacheRate(item)}</dd></div>
          <div><dt>{text('已记录重试')}</dt><dd>{number(item.retries)}</dd></div>
        </dl>
      </div>
    </>}
  </section>
}

function identifierFor(dimension: AgentUsageDimension, group: AgentUsageGroup) {
  switch (dimension) {
    case 'provider': case 'packageId': case 'installationId': case 'appId': case 'taskId': return group.key
    case 'model': return group.model
  }
}
