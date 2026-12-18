// SPDX-License-Identifier: MPL-2.0
import { Bell, ChevronRight, Clock3, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isLegacyCacheMaintenance, isPredictionOperation, type AgentUsageReadInput, type AgentUsageSnapshot } from '@shared/agents/agentUsage'
import type { UsageCommand, UsageGovernance, UsageIncident, UsageObservation, UsagePolicy, UsageRule, UsageScope } from '@shared/agents/usageGovernance'
import { enhanceDateField } from '@/components/ui/portable/calendar'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { readBackgroundTasks } from '@/features/extensions/backgroundTasks'
import type { BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { UsageModelVerification } from './ModelCapabilityDialog'
import { AgentUsageDetails } from './AgentUsageDetails'
import { handleUsageNotice } from './agentUsageNavigation'
import { defaultUsagePolicy, deliveryLabels, indicators, usageScopeLabel, UsageRuleEditor } from './UsageRuleEditor'
import { usageRange, type UsageFormat } from './agentUsagePresentation'
import './usageGovernance.css'

type Draft = { id?: string; revision?: number; policy: UsagePolicy }
const deliveryStates = {
  pending: '待提醒', muted: '已静音', record: '仅记录', desktop: '工作台已提醒', secretary: '已交秘书处理',
  quiet: '免打扰时段，已延后', cooldown: '冷却中', summary: '汇总提醒', unavailable: '通知不可用',
}

function localTime(ms: number) {
  const value = new Date(ms)
  return new Date(ms - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function WindowForm({ format, query, show }: { format: UsageFormat; query: AgentUsageReadInput; show: (query: AgentUsageReadInput) => void }) {
  const { locale, text } = format
  const enhance = useCallback((node: HTMLInputElement | null) => node ? enhanceDateField(node, { locale }) : undefined, [locale])
  const [now] = useState(() => Date.now())
  const [invalid, setInvalid] = useState(false)
  return <form className="hbs-usage-editor" onSubmit={event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const since = new Date(String(data.get('since'))).getTime(), until = new Date(String(data.get('until'))).getTime()
    if (!(since < until)) { setInvalid(true); return }
    show({ ...query, since, until })
  }}>
    <fieldset>
      <label className="hbs-usage-wide">{text('开始时间')}<input ref={enhance} type="datetime-local" name="since" required defaultValue={localTime(now - 3600000)} /></label>
      <label className="hbs-usage-wide">{text('结束时间')}<input ref={enhance} type="datetime-local" name="until" required defaultValue={localTime(now + 60000)} /></label>
    </fieldset>
    <p>{usageScopeLabel(format, query)}</p>
    <p>{text('按请求开始时间统计，不含结束时刻。')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
    {invalid && <p role="alert">{text('结束时间应晚于开始时间。')}</p>}
    <button type="submit" className="hbs-usage-btn" data-primary>{text('查看明细')}</button>
  </form>
}

function ruleName(format: UsageFormat, policy: UsagePolicy) {
  const { text, number } = format
  const compare = policy.indicator === 'cache' ? ' < ' : policy.indicator === 'balance' ? ' ≤ ' : ' ≥ '
  return text(indicators[policy.indicator]) + compare + number(policy.threshold) + (policy.indicator === 'cache' ? '%' : '') + ' · ' + text('{{n}} 分钟', { n: number(policy.minutes) })
}

function Observation({ format, value, indicator, initial = false }: {
  format: UsageFormat; value: UsageObservation; indicator: UsagePolicy['indicator']; initial?: boolean
}) {
  const { text, number, cacheRate } = format
  const { metrics, baseline, contributor, balance } = value
  const line = (m: typeof metrics) => [
    text('缓存配对请求') + ' ' + number(m.cacheMeasuredRequests) + ' / ' + number(m.measuredRequests + m.unmeasuredRequests), cacheRate(m),
    text('未缓存输入') + ' ' + number(m.cacheMeasuredInputTokens === null || m.cachedInputTokens === null ? null : m.cacheMeasuredInputTokens - m.cachedInputTokens),
    text('输出') + ' ' + number(m.outputTokens),
  ].join(' · ')
  if (value.value === null) return <p>{text('证据不足，无法判断。')}</p>
  if (balance) return <p>{number(value.value)} {balance.unit} · {new Date(balance.observedAt).toLocaleString(format.locale)}</p>
  const unit = indicator === 'cache' ? '%' : indicator === 'trend' ? text(' 个百分点') : indicator === 'tokens' ? ' Token' : ''
  const count = indicator === 'requests' ? text('{{count}} 次请求', { count: number(value.value) }) : number(value.value) + unit
  return <>
    <p>{text(initial ? '触发时' : '当前值')} · {count}
      {metrics.unmeasuredRequests > 0 && ' · ' + text('用量不完整') + ' ' + number(metrics.unmeasuredRequests)}
      {value.running > 0 && ' · ' + text('采样中') + ' ' + number(value.running)}
    </p>
    {(indicator === 'cache' || indicator === 'trend') && <p>{line(metrics)}</p>}
    {baseline && <p>{text('上一等长窗口')} · {line(baseline)}</p>}
    {contributor && <p>{text('主要来源')} · {contributor.provider} / {contributor.model} · {text('{{count}} 次请求', { count: number(contributor.requests) })}</p>}
  </>
}

interface PanelProps {
  format: UsageFormat
  base: AgentUsageSnapshot | null
  query: AgentUsageReadInput
  providers: string[]
}

export function UsageGovernancePanel({ format, query, base, providers }: PanelProps) {
  const { text } = format
  const ui = useWorkbenchUi()
  const [tab, setTab] = useState<'rules' | 'window' | null>(null)
  const [detail, setDetail] = useState<AgentUsageReadInput>()
  const [data, setData] = useState<UsageGovernance>()
  const [tasks, setTasks] = useState<BackgroundTaskInfo[] | null>([])
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<Draft>()
  const [busy, setBusy] = useState(false)
  const [channels, setChannels] = useState<Record<string, RendererApiProviderConfig>>()
  const [target, setTarget] = useState('')
  const choices = Object.entries(channels ?? {}).flatMap(([provider, channel]) => {
    const ids = new Set([channel.defaultModel, ...(channel.modelAllowlist ?? []),
      ...(base?.groups.model ?? []).filter(group => group.provider === provider).map(group => group.model)])
    return [...ids].flatMap(model => model ? [{ provider, model, id: JSON.stringify([provider, model]), channel }] : [])
  })
  const selected = choices.find(choice => choice.id === target) ?? choices[0]
  // The usage snapshot can refresh in the background. Keep the exact reviewed target until Back.
  const [inspection, setInspection] = useState<typeof selected>()
  const testsButton = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const returnScroll = useRef<number | undefined>(undefined)
  const changed = useRef(false)
  const generation = useRef(0)
  const pendingClick = useRef(0)
  const opener = useRef<HTMLButtonElement | null>(null)
  const open = !!tab && !detail
  const { rootRef, closeRef, onKeyDownCapture, onKeyDown } = usePrototypeModalFocus(open)
  useNativeSurfaceOverlay(open)
  useLayoutEffect(() => {
    if (!open || inspection || returnScroll.current === undefined) return
    if (list.current) list.current.scrollTop = returnScroll.current
    returnScroll.current = undefined
    const trigger = testsButton.current ?? closeRef.current
    trigger?.focus({ preventScroll: true })
  }, [open, inspection, closeRef])
  useLayoutEffect(() => {
    // The rule editor replaces its button and form. Keep Escape inside the drawer.
    if (open && document.activeElement === document.body) closeRef.current?.focus({ preventScroll: true })
  }, [open, draft, closeRef])
  const providersKey = JSON.stringify(providers)
  const bridge = window.workbench
  // The detail drawer temporarily replaces the form. Preserve its original toolbar origin.
  useLayoutEffect(() => {
    if (tab || detail || !opener.current) return
    if (document.activeElement === document.body) opener.current.focus({ preventScroll: true })
    opener.current = null
  }, [tab, detail])
  const refresh = useCallback(async () => {
    const request = ++generation.current
    try {
      const result = await bridge.manageUsage({ action: 'read', includeRoutines: true, providers: JSON.parse(providersKey) as string[] })
      if (generation.current === request) { setData(result); setError('') }
    } catch (reason) {
      if (generation.current === request) {
        setData(undefined)
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }
  }, [bridge, providersKey])
  useEffect(() => {
    if (tab !== 'rules') return
    let active = true
    if (typeof bridge.governProviderModel === 'function' && typeof bridge.loadConfig === 'function') {
      void bridge.loadConfig().then(config => { if (active) setChannels(config.providers) }, () => { if (active) setChannels(undefined) })
    }
    void readBackgroundTasks().then(items => { if (active) setTasks(items) }, () => { if (active) setTasks(null) })
    void refresh()
    const stop = bridge.onUsageRulesChanged?.(() => { void refresh() })
    return () => { active = false; generation.current++; stop?.() }
  }, [tab, refresh, bridge])
  const showIncident = useCallback(async (id: string) => {
    const request = ++pendingClick.current
    try {
      const result = await bridge.manageUsage({ action: 'read' })
      if (request !== pendingClick.current) return
      const match = result.incidents.find(item => item.id === id)
      if (!match) throw new Error('missing')
      setDetail(match.observation.query)
    } catch {
      if (request === pendingClick.current) ui.notify(text('这段用量已清理或暂时不可用。'), 'error')
    }
  }, [bridge, text, ui])
  useEffect(() => handleUsageNotice(id => { void showIncident(id) }), [showIncident])
  useEffect(() => () => { pendingClick.current++ }, [bridge])
  const mutate = async (command: UsageCommand) => {
    if (busy) return
    setBusy(true)
    try {
      await bridge.manageUsage(command)
      setDraft(undefined)
      changed.current = false
      await refresh()
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const close = async () => {
    if (inspection) { closeRef.current?.click(); return }
    if (busy) return
    if (draft) {
      if (changed.current && !await ui.confirm({ title: text('放弃修改？'), body: text('未保存的规则修改会丢失。'), label: text('放弃修改'), tone: 'danger' })) return
      changed.current = false
      setDraft(undefined)
      return
    }
    pendingClick.current++
    setTab(null)
    setChannels(undefined)
    setData(undefined)
    setTasks([])
    setError('')
  }
  const { evidence: _evidence, date: _date, since: _since, until: _until, rootRunId: _root, cohort: _cohort, ...scope } = query
  const current: UsageScope | undefined = isLegacyCacheMaintenance(scope) ? undefined
    : Object.fromEntries(Object.entries(scope).filter(([, value]) => value != null))
  const action = (label: string, click: () => void) => <button type="button" className="hbs-usage-btn" disabled={busy} onClick={click}>{text(label)}</button>
  const ruleView = (rule: UsageRule & { current: UsageObservation }) => {
    const { id, revision, policy, muted, paused } = rule
    const limit = policy.action === 'limit'
    const incomplete = limit && policy.indicator === 'tokens' && isPredictionOperation(policy.scope.operation)
      && (rule.current.metrics.unmeasuredRequests > rule.current.running || rule.current.reservedTokens === null)
    const reached = policy.enabled && (rule.current.triggered || incomplete)
    const status = !policy.enabled ? '已停用' : paused ? '已手动暂停' : incomplete ? '用量缺测，已限制新请求'
      : reached ? limit ? '已限制新请求' : '已达到条件' : '已启用'
    const remove = async () => {
      if (await ui.confirm({ title: text('删除规则？'), body: text('将停止该规则的提醒和限制，历史记录保留。'), label: text('删除规则'), tone: 'danger' })) {
        await mutate({ action: 'remove', id, revision })
      }
    }
    return <article key={id}>
      <h4>{ruleName(format, policy)}</h4>
      <p>{usageScopeLabel(format, policy.scope, data?.routines, tasks)}</p>
      <p><b>{text(status)}</b> · {text(limit ? '限制新请求' : '仅观察')} · {text(muted ? '已静音' : deliveryLabels[policy.delivery])}</p>
      {policy.enabled && <Observation value={rule.current} indicator={policy.indicator} format={format} />}
      {policy.enabled && !!rule.current.reservedTokens && <p>{text('在途预留')} · {format.number(rule.current.reservedTokens)} Token</p>}
      <div className="hbs-usage-bar">
        {action('编辑', () => setDraft({ id, revision, policy }))}
        {action(policy.enabled ? '停用规则' : '启用规则', () => void mutate({ action: 'save', id, revision, policy: { ...policy, enabled: !policy.enabled } }))}
        {policy.delivery !== 'record' && action(muted ? '取消静音' : '静音', () => void mutate({ action: muted ? 'unmute' : 'mute', id, revision }))}
        {limit && policy.enabled && !paused && action('暂停新请求', () => void mutate({ action: 'pause', id, revision }))}
        {limit && policy.enabled && (paused || reached) && action('恢复并重新计量', () => void mutate({ action: 'resume', id, revision }))}
        {action('删除规则', () => void remove())}
      </div>
    </article>
  }
  const incidentView = (event: UsageIncident) => {
    const { query } = event.observation
    const clock = (ms: number) => new Date(ms).toLocaleString(format.locale)
    return <article key={event.id}>
      <h4>{ruleName(format, event.policy)}</h4>
      <p>{usageScopeLabel(format, event.policy.scope, data?.routines, tasks)}</p>
      <p>{usageRange(format.locale, query.since, query.until)}</p>
      <p>{text(event.endedAt ? '已结束' : '持续中')} · {text(deliveryStates[event.delivery])}{event.sentAt && ' · ' + clock(event.sentAt)}</p>
      <Observation value={event.observation} indicator={event.policy.indicator} format={format} initial />
      {event.latest.value !== event.observation.value && <p>{text('最近一次')} · {clock(event.latest.query.until - 1)} · {format.number(event.latest.value)}</p>}
      {action('查看这段用量', () => void showIncident(event.id))}
    </article>
  }
  return <>
    <button type="button" className="hbs-usage-btn" aria-label={text('按时段查看')} data-hbs-tooltip={text('按时段查看')} onClick={event => { opener.current = event.currentTarget; setTab('window') }}>
      <Clock3 size={15} />
    </button>
    <button type="button" className="hbs-usage-btn" aria-label={text('用量提醒与预算')} data-hbs-tooltip={text('用量提醒与预算')} onClick={event => { opener.current = event.currentTarget; setTab('rules') }}>
      <Bell size={15} />
    </button>
    {(open || inspection) && createPortal(<div className="hbs-usage-backdrop" style={open ? undefined : { display: 'none' }} onClick={event => { if (event.target === event.currentTarget) void close() }}>
      <div className="hbs-usage-drawer hbs-usage-governance" ref={rootRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={text(inspection ? '验证与限额' : tab === 'rules' ? '用量提醒与预算' : '按时段查看')} onKeyDownCapture={onKeyDownCapture} onKeyDown={onKeyDown}>
        {inspection && <UsageModelVerification provider={inspection.provider} model={inspection.model}
          channelName={inspection.channel.displayName || inspection.provider} closeRef={closeRef} onBack={() => setInspection(undefined)}
          members={inspection.channel.authType === 'oauth' ? inspection.channel.oauthAccounts ?? [] : inspection.channel.apiKeys} />}
        <div className="hbs-usage-bar" hidden={!!inspection}>
          <strong>{text(tab === 'window' ? '按时段查看' : draft ? draft.id ? '编辑规则' : '新建规则' : '用量提醒与预算')}</strong>
          <button type="button" className="hbs-usage-btn" ref={inspection ? undefined : closeRef} aria-label={text('关闭')} onClick={() => void close()}><X size={16} /></button>
        </div>
        <div className="hbs-usage-content" key={draft ? 'edit' : 'view'} ref={list} hidden={!!inspection}>
          {error && <p role="alert">{error}</p>}
          {tab === 'rules' && tasks === null && <p role="alert">{text('无法读取插件任务。')}</p>}
          {tab === 'window' ? <WindowForm format={format} query={query} show={setDetail} /> : draft
            ? <UsageRuleEditor draft={draft.policy} current={current ?? draft.policy.scope} balances={data?.balances ?? []} routines={data?.routines} tasks={tasks ?? []} busy={busy} format={format}
              save={policy => void mutate({ action: 'save', ...draft, policy })} dirty={() => { changed.current = true }} cancel={() => void close()} />
            : data ? <>
              <header><h3>{text('监测规则')}</h3>
                {current && <button className="hbs-usage-btn" type="button" data-primary onClick={() => setDraft({ policy: defaultUsagePolicy(current) })}>{text('新建规则')}</button>}
              </header>
              {!data.rules.length && <p>{text('当前仅统计')}</p>}
              {data.rules.map(ruleView)}
              {selected && <>
                <header><h3>{text('模型自动验证')}</h3></header>
                <div className="hbs-usage-bar hbs-usage-target">
                  <ThemedSelect aria-label={text('验证目标')} value={selected.id} onChange={event => setTarget(event.target.value)}>
                    {choices.map(choice => <option value={choice.id} key={choice.id}>{choice.channel.displayName || choice.provider} · {choice.model}</option>)}
                  </ThemedSelect>
                  <button type="button" className="hbs-usage-btn" ref={testsButton} disabled={busy} onClick={() => {
                    returnScroll.current = list.current?.scrollTop ?? 0
                    setTarget(selected.id)
                    setInspection(selected)
                  }}>{text('验证与限额')}<ChevronRight size={13} /></button>
                </div>
              </>}
              <header><h3>{text('异常记录')}</h3></header>
              {!data.incidents.length && <p>{text('暂无异常记录')}</p>}
              {data.incidents.map(incidentView)}
            </> : !error && <p role="status">{text('正在读取…')}</p>}
        </div>
      </div>
    </div>, document.body)}
    {base && detail && <AgentUsageDetails key={JSON.stringify(detail)} format={format} base={base} query={detail} close={() => setDetail(undefined)} />}
  </>
}
