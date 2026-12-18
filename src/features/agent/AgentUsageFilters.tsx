// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { Ellipsis, RotateCcw, SlidersHorizontal, X } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { agentUsageDimensions, type AgentUsageDimension, type AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { clearAgentUsage } from './useAgentUsage'
import { UsageGovernancePanel } from './UsageGovernancePanel'
import { AgentUsagePeriod, type useUsagePeriod } from './AgentUsagePeriod'
import { groupLabel, usageDimensionLabels, type UsageFilters, type UsageFormat } from './agentUsagePresentation'

function UsageActions({ format, onClear }: { format: UsageFormat; onClear: () => void }) {
  const { text } = format
  const ui = useWorkbenchUi()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const clear = async () => {
    const bridge = window.workbench
    setOpen(false)
    button.current?.focus()
    const ok = await ui.confirm({
      title: text('清理使用统计'),
      body: [text('将清除当前本地资料中所有工作区和全部日期的使用统计，无法撤销。聊天记录、渠道设置和官方账单不受影响。'),
        text('预测学习记录和画像也会保留。')].join(' '),
      label: text('确认清理'), tone: 'danger',
    })
    if (!ok || bridge !== window.workbench) return
    setBusy(true)
    try {
      await clearAgentUsage(bridge)
      onClear()
      ui.notify(text('已清理使用统计'), 'success')
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : text('清理使用统计失败'), 'error')
    } finally { setBusy(false) }
  }
  return <div>
    <button ref={button} className="hbs-usage-btn" type="button" disabled={busy} aria-label={text('更多统计操作')} data-hbs-tooltip={open ? undefined : text('更多统计操作')} aria-expanded={open} onClick={() => setOpen(!open)}><Ellipsis size={16} /></button>
    {open && <AnchoredPopup align="end" className="hbs-usage-menu" onDismiss={() => setOpen(false)} initialFocus="button">
      <button type="button" className="hbs-usage-btn" onClick={() => void clear()}>{text('清理使用统计')}</button>
    </AnchoredPopup>}
  </div>
}

interface FilterProps {
  range: ReturnType<typeof useUsagePeriod>
  format: UsageFormat
  snapshot: AgentUsageSnapshot | null
  selected: UsageFilters
  workspacePath: string | null
  providers: string[]
  change: (value: UsageFilters) => void
}

export function AgentUsageFilters({ format, snapshot, selected, workspacePath, providers, change, range }: FilterProps) {
  const { text } = format
  const [expanded, setExpanded] = useState(false)
  const [draft, setDraft] = useState<UsageFilters>({})
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    setExpanded(false)
    trigger.current?.focus({ preventScroll: true })
  }
  const dateRange = !range.bounds && snapshot?.days.length ? `${snapshot.days[0].date} — ${snapshot.days.at(-1)!.date}` : undefined
  const workspaceNames = { unbound: text('无工作区'), unknown: text('归属未知') }
  const dimensions = agentUsageDimensions.filter(dimension => dimension !== 'provider' && selected[dimension] !== undefined)
  const count = dimensions.length + Number(Boolean(selected.workspace))
  const describe = (dimension: AgentUsageDimension) => {
    const value = selected[dimension]
    if (value === undefined) return ''
    const group = snapshot?.groups[dimension]?.find(item => item.key === value)
    return group ? groupLabel(format, dimension, group) : format.name(dimension, value)
  }
  const summary = [selected.workspace && workspaceNames[selected.workspace],
    ...dimensions.map(key => `${text(usageDimensionLabels[key])} · ${describe(key)}`)].filter(Boolean).join('  /  ')
  const selector = (dimension: AgentUsageDimension, compact = false) => {
    const groups = snapshot?.groups?.[dimension] ?? []
    const current = (compact ? draft : selected)[dimension]
    // The empty group key is meaningful. Keep it distinct from "all".
    return <ThemedSelect key={dimension} aria-label={text(usageDimensionLabels[dimension])}
      data-active={current !== undefined || undefined}
      value={current === undefined ? '' : `=${current}`}
      onChange={event => {
        const value = event.target.value ? event.target.value.slice(1) : undefined
        if (compact) setDraft({ ...draft, [dimension]: value })
        else change({ ...selected, [dimension]: value })
      }}>
      <option value="">{text(compact ? '全部' : '全部渠道')}</option>
      {current !== undefined && !groups.some(group => group.key === current) && <option value={`=${current}`}>{format.name(dimension, current)}</option>}
      {groups.map(group => <option key={group.key} value={`=${group.key}`}>{groupLabel(format, dimension, group)}</option>)}
    </ThemedSelect>
  }
  const field = (key: keyof UsageFilters) => {
    const label = text(key === 'workspace' ? '工作区归属' : usageDimensionLabels[key])
    return <div key={key} className="hbs-usage-field">
      <div>
        <span>{label}</span>
        {draft[key] !== undefined && <button className="hbs-usage-btn" type="button"
          aria-label={text('移除筛选 {{label}}', { label })} data-hbs-tooltip={text('移除筛选 {{label}}', { label })} onClick={event => {
            event.currentTarget.closest('.hbs-usage-field')?.querySelector('select')?.focus()
            setDraft({ ...draft, [key]: undefined })
          }}><X size={12} aria-hidden="true" /></button>}
      </div>
      {key === 'workspace' ? <ThemedSelect aria-label={label} data-active={!!draft.workspace || undefined} value={draft.workspace ?? ''}
        onChange={event => setDraft({ ...draft, workspace: event.target.value === 'unknown' ? 'unknown' : event.target.value === 'unbound' ? 'unbound' : undefined })}>
        <option value="">{text('全部')}</option>
        {Object.entries(workspaceNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </ThemedSelect> : selector(key, true)}
    </div>
  }
  return <div className="hbs-usage-filters">
    <div className="hbs-usage-bar">
      <AgentUsagePeriod format={format} range={range} description={dateRange} />
      {selector('provider')}
      <div className="hbs-usage-filter-anchor" onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setExpanded(false)
      }}>
        <button className="hbs-usage-btn" type="button" ref={trigger} onClick={() => { setDraft(selected); setExpanded(!expanded) }}
          aria-haspopup="dialog" aria-controls={expanded ? panelId : undefined} aria-expanded={expanded}
          aria-label={text('筛选')} aria-description={summary || undefined} data-hbs-tooltip={expanded ? undefined : summary || undefined}
          data-hbs-tooltip-placement="top" data-active={count > 0 || undefined}>
          <SlidersHorizontal size={14} aria-hidden="true" /><span className="hbs-usage-filter-label">{text('筛选')}</span>
          {count > 0 && <span className="hbs-usage-count">{count}</span>}
        </button>
        {expanded && <AnchoredPopup id={panelId} className="hbs-usage-panel" role="dialog" aria-label={text('筛选')}
          style={{ width: 438 }} onDismiss={() => setExpanded(false)} initialFocus="button[data-close]">
          <div className="hbs-usage-panel-heading">
            <strong>{text('筛选')}</strong>
            <button type="button" data-close className="hbs-usage-btn" aria-label={text('关闭筛选')} data-hbs-tooltip={text('关闭筛选')} onClick={close}><X size={15} /></button>
          </div>
          <div className="hbs-usage-secondary">
            {field('executor')}{field('trigger')}{field('origin')}{field('mode')}
            {!workspacePath && field('workspace')}{field('kind')}
            {field('packageId')}{field('installationId')}{field('taskId')}{field('appId')}{field('operation')}
            {field('model')}{field('evidence')}{field('measurement')}
          </div>
          <div className="hbs-usage-bar hbs-usage-panel-actions">
            <button type="button" className="hbs-usage-btn" onClick={() => setDraft({})}>{text('重置筛选')}</button>
            <button type="button" className="hbs-usage-btn" data-primary onClick={() => { change({ ...draft, provider: selected.provider }); close() }}>{text('应用')}</button>
          </div>
        </AnchoredPopup>}
      </div>
      {count > 0 && <button type="button" className="hbs-usage-btn hbs-usage-reset" data-hbs-tooltip={text('重置筛选')} data-hbs-tooltip-placement="top" aria-label={text('重置筛选')}
        onClick={() => { trigger.current?.focus(); change({ provider: selected.provider }) }}><RotateCcw size={14} aria-hidden="true" /></button>}
      <UsageGovernancePanel format={format} query={{ ...selected, workspacePath }} base={snapshot} providers={providers} />
      <UsageActions format={format} onClear={() => change({})} />
    </div>
  </div>
}
