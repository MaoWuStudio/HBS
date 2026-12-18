// SPDX-License-Identifier: MPL-2.0
import { createElement, useCallback, useMemo, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { agentUsageQueryKey, type AgentUsageDay, type AgentUsageDimension, type AgentUsageReadInput, type PredictionOperation } from '@shared/agents/agentUsage'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import type { PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import { presentProviderQuotaPools } from './providerQuotaPoolPresentation'
import { useProviderQuotas } from './useProviderQuotas'
import { useAgentUsage } from './useAgentUsage'
import { AgentUsageFilters } from './AgentUsageFilters'
import { PredictionUsagePanel } from './PredictionUsagePanel'
import { AgentUsageDetails } from './AgentUsageDetails'
import { useAgentUsageCalendar, type UsageSelection } from './AgentUsageCalendar'
import { AgentUsageAnalysis, useAnalysisView } from './AgentUsageBreakdown'
import { UsageActivitySummary, UsageTabs, type UsageTab } from './UsageTabs'
import { useUsagePeriod } from './AgentUsagePeriod'
import { usageFormatting, usageValue, type UsageFilters, type UsageMetric } from './agentUsagePresentation'
import { useAgentUsageText } from './useAgentUsageText'
import './agentUsageOverview.css'

const EMPTY_DAYS: AgentUsageDay[] = []

export function usePrototypeAgentOverview(workspacePath: string | null, enabled: boolean, onOpenBilling?: () => void, onOpenChannel?: (provider: string) => void) {
  const uiText = useAgentUsageText()
  const { locale } = useI18n()
  const [metric, setMetric] = useState<UsageMetric>('totalTokens')
  const [tab, setTab] = useState<UsageTab>('activity')
  const view = useAnalysisView()
  const [prediction, setPrediction] = useState<PredictionOperation>()
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const range = useUsagePeriod(enabled)
  const [filters, setFilters] = useState<UsageFilters>({})
  const [detail, setDetail] = useState<{ scope: string; selection?: UsageSelection; query: AgentUsageReadInput }>()
  // Quota changes and the toolbar mount must not rebuild every calendar cell.
  const { selected, baseQuery, query, scope, filtered, detailQuery } = useMemo(() => {
    const selected = workspacePath ? { ...filters, workspace: undefined } : filters
    const baseQuery = { workspacePath, ...(range.bounds && { ...range.bounds, summaryOnly: true as const }) }
    const query = { ...selected, ...baseQuery }
    const scope = agentUsageQueryKey(query)
    const filtered = scope !== agentUsageQueryKey(baseQuery)
    const detailQuery = { ...selected, workspacePath, ...range.bounds }
    return { selected, baseQuery, query, scope, filtered, detailQuery }
  }, [filters, workspacePath, range.bounds])
  // The workspace snapshot doubles as the list of choices. Keep its polling
  // independent of local filters so a new selection only needs one read.
  const choices = useAgentUsage(baseQuery, enabled)
  const scoped = useAgentUsage(query, enabled && filtered)
  const { snapshot, error, refresh } = filtered ? scoped : choices
  const models = useWorkbenchStore((state) => state.availableModels)
  const format = useMemo(() => usageFormatting(locale, uiText, models), [locale, uiText, models])
  const { number, channelLabels: labels } = format
  const days = snapshot?.days ?? EMPTY_DAYS
  const openSelection = useCallback((selection: UsageSelection) =>
    setDetail({ scope, selection, query: detailQuery }), [scope, detailQuery])
  const calendar = useAgentUsageCalendar(format, days, metric, setMetric, openSelection, choices.snapshot?.days, range.bounds, !!snapshot)
  const openDetails = (dimension?: AgentUsageDimension, key?: string) => {
    if (!snapshot) return
    setDetail({ scope, query: { ...detailQuery, since: snapshot.since, until: snapshot.until, ...(dimension && { [dimension]: key }) } })
  }
  let longestStreak = 0, currentStreak = 0, activeDays = 0
  let previous = NaN
  for (const day of days) {
    // Exact summaries omit empty days. Compare date labels independently of DST.
    const stamp = Date.parse(day.date)
    if (stamp - previous !== 86_400_000) currentStreak = 0
    currentStreak = day.active ? currentStreak + 1 : 0
    if (day.active) activeDays++
    longestStreak = Math.max(longestStreak, currentStreak)
    previous = stamp
  }
  if (range.bounds && days.at(-1)?.date !== range.dates.end) currentStreak = 0
  const dayCount = (count: number) => snapshot ? uiText('{{count}} 天', { count }) : '—'
  const change = (next: UsageFilters) => {
    setFilters(next)
    setDetail(undefined)
  }
  const quotas = useProviderQuotas(enabled, models)
  const [expandedQuotas, setExpandedQuotas] = useState<Set<string>>(new Set())
  const quotaItems = presentProviderQuotaPools(quotas.snapshot?.channels ?? [], locale, uiText, labels).map(pool => {
    const channel = pool.members[0]
    const { summary, subtitle: sub, details } = pool.presentation
    const reading = pool.members.some(member => member.reading)
    const refreshing = quotas.refreshingProviders.has(pool.provider)
    const kvs = details.map(item => ({ k: item.name, v: item.value, hasNote: Boolean(item.note), note: item.note }))
    const open = expandedQuotas.has(pool.provider)
    const btns = [
      ...(onOpenChannel && channel.provider !== 'claude-code' ? [{ label: uiText('管理渠道'), click: () => onOpenChannel(pool.provider) }] : []),
      ...(channel.provider === 'google' && onOpenBilling ? [{ label: uiText('账务连接'), click: onOpenBilling }] : []),
      ...(channel.recovery === 'claude_cli_refresh' && channel.status === 'refresh_required' ? [{ label: quotas.recovering ? uiText('正在刷新…') : uiText('刷新 CLI 凭据'), title: uiText('由官方 CLI 刷新现有登录，再重新读取额度'), click: () => { if (!quotas.recovering) void quotas.refreshClaudeCredentials() } }] : []),
      ...(channel.billingUrl ? [{ label: channel.source === 'claude_oauth' || channel.source === 'codex_usage' ? uiText('官网用量') : uiText('官网账单'), title: uiText('仅在官网查看，不执行登录授权或凭据刷新'), click: () => { void window.workbench.browserWorkbenchOpenExternalLink({ url: channel.billingUrl! }) } }] : []),
    ]
    const refreshLabel = uiText('刷新 {{name}} 的额度', { name: pool.name })
    const meta = createElement('span', { className: 'hbs-usage-quota', style: { display: 'inline-flex', alignItems: 'center', gap: 8, whiteSpace: 'normal', overflowWrap: 'anywhere' } },
      summary,
      createElement('button', { type: 'button', className: 'hbs-configuration-65', title: refreshing ? uiText('正在读取额度…') : refreshLabel, 'aria-label': refreshLabel, disabled: refreshing || quotas.recovering, onClick: () => { void quotas.refreshProvider(pool.provider) }, style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, flex: 'none', border: 0, borderRadius: 5, background: 'transparent', color: 'var(--text-tertiary)', opacity: refreshing ? .5 : 1 } }, refreshing ? '…' : createElement(RefreshCw, { size: 13, 'aria-hidden': true })))
    return { title: createElement('span', { title: pool.name }, pool.name), sub: createElement('span', { title: sub }, sub), meta, metaColor: reading ? 'var(--text-secondary)' : 'var(--text-faint)', hasChev: kvs.length > 0, chevLabel: uiText('额度详情'), chevOpen: open, chevClick: () => setExpandedQuotas(previous => { const next = new Set(previous); if (next.has(pool.provider)) next.delete(pool.provider); else next.add(pool.provider); return next }), kvOpen: open, kvs, btns }
  })
  const empty = snapshot && !activeDays
  const formTopbarActions = createElement(AgentUsageFilters, { key: workspacePath, format, snapshot: choices.snapshot, workspacePath, selected, change,
    range: { ...range, choose: value => { range.choose(value); setDetail(undefined) } },
    providers: quotas.snapshot?.channels.map(item => item.provider) ?? [] })
  const blocks: PrototypeFormBlockInput[] = [
    { content: createElement(UsageTabs, { format, tab, setToolbar, change: value => { setDetail(undefined); setTab(value) } }) },
  ]
  if (error) blocks.push({ content: createElement('div', { role: 'alert', className: 'hbs-usage-error' }, error), compactTop: true })
  if (tab === 'activity') blocks.push(
    { isStats: true, stats: [
      { label: uiText('已计量 Token'), value: empty ? '—' : number(snapshot?.totalTokens) },
      { label: uiText('模型请求'), value: snapshot ? number(usageValue(snapshot, 'requests')) : '—' },
      { label: uiText('缓存命中率'), value: snapshot ? format.cacheRate(snapshot) : '—' },
      { label: uiText('活跃天数'), value: dayCount(activeDays) },
      { label: uiText('最长连续天数'), value: dayCount(longestStreak) },
    ] },
    calendar,
    { content: empty ? createElement('span', { className: 'hbs-usage-empty', role: 'status' }, uiText('当前范围没有已记录的活动'))
      : snapshot ? createElement(UsageActivitySummary, { snapshot, format, currentStreak }) : null, compactTop: true },
    { title: uiText('各通道剩余额度 · 全局共享'), isList: true, items: quotaItems, isEmpty: quotaItems.length === 0, emptyText: quotas.loading ? uiText('正在读取额度…') : quotas.failed ? uiText('额度暂时刷新失败。') : uiText('尚未连接渠道。'), hasFooter: true, footerPlus: false, footerLabel: uiText('刷新全部额度'), footerClick: () => { if (!quotas.recovering) void quotas.refresh() }, hasBottom: quotas.failed, bottomText: uiText('额度暂时刷新失败。') },
  )
  else if (snapshot) blocks.push({ compactTop: true, content: tab === 'analysis'
    ? createElement(AgentUsageAnalysis, { key: scope, snapshot, format, toolbar, view, onDetails: openDetails })
    : createElement(PredictionUsagePanel, { key: scope, snapshot, format, toolbar, selected: prediction, setSelected: setPrediction,
      onDetails: operation => openDetails('operation', operation) }),
  })
  else if (!error) blocks.push({ content: createElement('span', { role: 'status', className: 'hbs-usage-loading' }, uiText('正在读取…')) })
  if (snapshot && detail?.scope === scope) blocks.push({ content: createElement(AgentUsageDetails, {
    key: scope, selection: detail.selection, format, query: detail.query, base: snapshot, close: () => setDetail(undefined),
  }) })
  return { blocks, values: { formTopbarActions }, refresh: () => { void refresh(); void quotas.refresh() } }
}
