// SPDX-License-Identifier: MPL-2.0
import { ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, SlidersHorizontal, Table2, X } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { agentUsageDimensions, agentUsageQueryKey, isLegacyCacheMaintenance, isPredictionOperation, type AgentUsageDetail, type AgentUsageReadInput, type AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { CACHE_TTLS } from '@shared/providers/cacheUsage'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useWorkbenchUi } from '@/components/ui/workbenchUi'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useI18n } from '@/i18n/I18nProvider'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { openExtensionApp } from '@/features/extensions/extensionWorkbenchViews'
import { useAgentUsage } from './useAgentUsage'
import { groupLabel, predictionEventLabels, usageDimensionLabels, usageRange, usageValue, type UsageFormat } from './agentUsagePresentation'
import { ChannelCopy } from './ChannelFeedback'
import { auxiliaryIssueLabel, useAuxiliaryText } from './auxiliaryRoutingText'
import type { UsageSelection } from './AgentUsageCalendar'
import './agentUsageDetails.css'

const taskSteps: Record<string, string> = {
  start: '提交任务', query: '查询进度', poll: '查询进度', resume: '交付结果', cancel: '取消执行',
  cache: '读取缓存', compute: '处理资料',
}
const diagnosticLabels = {
  first: '首轮请求', tools: '工具变化', system: '系统块变化', rewritten: '历史前缀改写',
  options: '请求选项变化', key: '缓存键变化', compaction: '压缩后请求',
}
const tierNames = { off: '关闭推理', low: '低', mid: '中', high: '高', xhigh: '极高', max: '最大' }

function ChatLink({ sessionId, format }: { sessionId: string; format: UsageFormat }) {
  const { text } = format
  const actions = useHbsSessionActions()
  const navigate = useNavigate()
  const ui = useWorkbenchUi()
  const open = async () => {
    try {
      const result = await actions.activate({ sessionId })
      if (result.ok) navigate('/', { state: { hbsSessionId: sessionId } })
      else if (result.error.code !== 'cancelled') ui.notify(result.error.message, 'error')
    } catch { ui.notify(text('无法打开会话'), 'error') }
  }
  return <button type="button" className="hbs-usage-btn" onClick={() => void open()}>{text('打开会话')}<ArrowUpRight size={13} /></button>
}

function AppLink({ item, format }: { item: AgentUsageDetail; format: UsageFormat }) {
  const { text } = format
  const { extensions } = useInstalledExtensions()
  const navigate = useNavigate()
  const secretary = item.executor === 'secretary'
  const owner = extensions.find(extension => extension.enabled && (secretary
    ? extension.packageId === 'hbs.secretary' && (!item.installationId || extension.id === item.installationId)
    : extension.packageId === item.packageId && extension.id === item.installationId))
  const appId = secretary ? 'secretary' : item.appId
  if (!owner || !appId || !owner.contributes.apps.some(app => app.id === appId)) return <small>{text('原应用不可用')}</small>
  const thread = secretary && item.sessionId ? { thread: item.sessionId } : undefined
  const label = secretary ? thread ? text('打开秘书对话') : text('打开秘书') : text('打开插件')
  return <button className="hbs-usage-btn" type="button" onClick={() => openExtensionApp(owner, appId, navigate, thread)}>{label}<ArrowUpRight size={13} /></button>
}

function RouteTrace({ item, format }: { item: AgentUsageDetail; format: UsageFormat }) {
  const text = useAuxiliaryText()
  const trace = item.routeTrace
  if (!trace?.length) return null
  const stamp = new Intl.DateTimeFormat(format.locale, { dateStyle: 'short', timeStyle: 'medium' })
  return <ol className="hbs-usage-route" aria-label={text('执行路径')}>
    {trace.map((step, index) => {
      const channel = format.channel(step.provider)
      const used = !step.reason && index === trace.length - 1 && step.attempts > 0 && item.status === 'completed'
      const validTime = step.retryAt !== undefined && Number.isFinite(new Date(step.retryAt).getTime())
      return <li key={index}>
        <span>{index ? text('备用 {{n}}', { n: index }) : text('首选')}</span>
        <div>
          <span>{channel}{channel !== step.provider && ' (' + step.provider + ')'} · {step.model}</span>
          <small>{[
            step.attempts ? text('模型采样 {{n}} 次', { n: format.number(step.attempts) }) : text('未采样'),
            step.reason && text(auxiliaryIssueLabel(step.reason)), used && text('已采用'),
            validTime && text('恢复时间') + ' ' + stamp.format(step.retryAt),
          ].filter(Boolean).join(' · ')}</small>
        </div>
      </li>
    })}
  </ol>
}

type Facts = [string, string][]

function Metrics({ pairs }: { pairs: Facts }) {
  return <dl className="hbs-usage-metrics hbs-usage-facts">
    {pairs.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
  </dl>
}

function cacheBreakdown(format: UsageFormat, metrics: AgentUsageSnapshot | AgentUsageDetail): Facts {
  const { text, number } = format
  const values: Facts = []
  if (metrics.partialCacheRequests) values.push([text('缓存部分上报'), number(metrics.partialCacheRequests)])
  if (metrics.ordinaryInputTokens !== undefined) values.push([text('普通输入'), number(metrics.ordinaryInputTokens)])
  for (const ttl of CACHE_TTLS) {
    const n = metrics.cacheWriteTokensByTtl?.[ttl]
    if (n !== undefined) values.push([text('缓存写入') + ' · ' + ttl, number(n)])
  }
  return values
}

function Summary({ format, snapshot, query, taskSteps }: {
  format: UsageFormat; snapshot: AgentUsageSnapshot; query: AgentUsageReadInput; taskSteps: boolean
}) {
  const { number, text } = format
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const attempts = usageValue(snapshot, 'requests')
  const prediction = isPredictionOperation(query.operation) && snapshot.predictions?.[query.operation]
  const overview: Facts = []
  if (attempts) {
    if (snapshot.measuredRequests) overview.push([text('已计量 Token'), number(snapshot.totalTokens)])
    overview.push([text('已计量请求'), number(snapshot.measuredRequests) + ' / ' + number(attempts)])
    if (snapshot.cachedInputTokens !== null) overview.push([text('缓存读取'), number(snapshot.cachedInputTokens)])
    if (snapshot.cacheCreationInputTokens !== null) overview.push([text('缓存写入'), number(snapshot.cacheCreationInputTokens)])
  }
  if (!attempts && snapshot.operations) overview.push([text(taskSteps ? '已记录操作' : '任务执行'), number(snapshot.operations)])
  const more: Facts = []
  if (attempts && snapshot.operations) more.push([text(taskSteps ? '已记录操作' : '任务执行'), number(snapshot.operations)])
  if (attempts) {
    more.push([text('后台请求'), number(snapshot.backgroundRequests)], [text('已记录重试'), number(snapshot.retries)])
    if (snapshot.inputTokens !== null || snapshot.outputTokens !== null) {
      more.push([text('输入'), number(snapshot.inputTokens)], [text('输出'), number(snapshot.outputTokens)])
    }
    more.push([text('缓存配对请求'), number(snapshot.cacheMeasuredRequests) + ' / ' + number(attempts)])
    if (snapshot.cacheMeasuredRequests) more.push([text('缓存命中率'), format.cacheRate(snapshot)])
    more.push(...cacheBreakdown(format, snapshot))
  }
  if (prediction) {
    if (prediction.operations) more.push([text('符合条件'), number(prediction.eligible)])
    more.push([text('发起采样'), number(prediction.started)])
    if (prediction.estimatedRequests) more.push([text('预估输入合计'), number(prediction.estimatedInputTokens)],
      [text('已预估请求'), number(prediction.estimatedRequests) + ' / ' + number(attempts)])
    if (prediction.reasoningTokens != null) more.push([text('推理 Token'), number(prediction.reasoningTokens)])
    if (prediction.cacheMeasuredInputTokens != null && prediction.cachedInputTokens != null) {
      more.push([text('未缓存输入'), number(prediction.cacheMeasuredInputTokens - prediction.cachedInputTokens)])
    }
  }
  return <div className="hbs-usage-overview-row">
    <Metrics pairs={overview} />
    {more.length > 0 && <div>
      <button type="button" className="hbs-usage-btn" ref={button} aria-label={text('更多用量指标')}
        data-hbs-tooltip={open ? undefined : text('更多用量指标')} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        <Table2 size={15} aria-hidden="true" />
      </button>
      {open && <AnchoredPopup role="dialog" className="hbs-usage-panel hbs-usage-extra" aria-label={text('更多用量指标')}
        initialFocus="button" align="end" style={{ width: 360 }} onDismiss={() => setOpen(false)}>
        <div className="hbs-usage-panel-heading">
          <strong>{text('更多用量指标')}</strong>
          <button type="button" className="hbs-usage-btn" aria-label={text('关闭')} onClick={() => { setOpen(false); button.current?.focus() }}>
            <X aria-hidden="true" size={15} />
          </button>
        </div>
        <Metrics pairs={more} />
      </AnchoredPopup>}
    </div>}
  </div>
}

function RecordFilters({ format, query, snapshot, push }: {
  format: UsageFormat; query: AgentUsageReadInput; snapshot: AgentUsageSnapshot; push: (next: AgentUsageReadInput) => void
}) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const dimensions = (['executor', 'trigger', 'operation', 'packageId', 'installationId', 'taskId'] as const)
    .filter(key => query[key] === undefined && snapshot.groups[key].length > 1)
  if (!dimensions.length || query.rootRunId) return null
  const { text, number } = format
  return <div>
    <button type="button" className="hbs-usage-btn" ref={button} aria-label={text('筛选记录')}
      data-hbs-tooltip={open ? undefined : text('筛选记录')} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
      <SlidersHorizontal size={15} aria-hidden="true" />
    </button>
    {open && <AnchoredPopup role="dialog" aria-label={text('筛选记录')} className="hbs-usage-panel"
      style={{ width: 390 }} align="end" initialFocus="button" onDismiss={() => setOpen(false)}>
      <div className="hbs-usage-panel-heading"><strong>{text('筛选记录')}</strong>
        <button type="button" className="hbs-usage-btn" aria-label={text('关闭')} onClick={() => { setOpen(false); button.current?.focus() }}>
          <X aria-hidden="true" size={15} />
        </button>
      </div>
      <div className="hbs-usage-secondary">
        {dimensions.map(dimension => <label key={dimension} className="hbs-usage-field">
          {text(usageDimensionLabels[dimension])}
          <ThemedSelect className="hbs-usage-select" aria-label={text(usageDimensionLabels[dimension])}
            value="" onChange={event => {
              if (event.target.value) push({ ...query, [dimension]: event.target.value.slice(1) })
            }}>
            <option value="">{text('全部')}</option>
            {snapshot.groups[dimension].map(item => <option key={item.key} value={'=' + item.key}>
              {groupLabel(format, dimension, item)} · {text('{{count}} 次请求', { count: number(usageValue(item, 'requests')) })}
            </option>)}
          </ThemedSelect>
        </label>)}
      </div>
    </AnchoredPopup>}
  </div>
}

function Receipt({ item, format, query, push }: {
  item: AgentUsageDetail; format: UsageFormat; query: AgentUsageReadInput; push: (next: AgentUsageReadInput) => void
}) {
  const { text, name, number } = format
  const stats: Facts = []
  const { t } = useI18n()
  if (item.providerCredits !== undefined) {
    stats.push([t('prototype.directory.model3d'), t('prototype.quota.credits', { amount: number(item.providerCredits) })])
  }
  const requests = item.measuredRequests + item.unmeasuredRequests
  if (requests > 1) stats.push([text('模型请求'), number(requests)])
  if (item.retries) stats.push([text('已记录重试'), number(item.retries)])
  if (item.reasoningTierChange) {
    const { from, to, previousCacheReadInputTokens: cached, previousCacheMeasuredInputTokens: measured } = item.reasoningTierChange
    stats.push([text('推理档位'), text(tierNames[from]) + ' → ' + text(tierNames[to])])
    stats.push([text('切档前缓存读取'), cached === undefined ? text('未知') : number(cached)])
    if (measured && cached !== undefined) stats.push([text('切档前命中率'), format.share(cached, measured)])
  }
  if (requests && (item.inputTokens !== null || item.outputTokens !== null || item.cacheCreationInputTokens !== null || item.cachedInputTokens !== null)) {
    stats.push([text('输入'), number(item.inputTokens)], [text('输出'), number(item.outputTokens)])
    if (item.cachedInputTokens !== null || item.reasoningTierChange) {
      stats.push([text(item.reasoningTierChange ? '切档后缓存读取' : '缓存读取'), item.cachedInputTokens === null ? text('未知') : number(item.cachedInputTokens)])
    }
    if (item.cacheCreationInputTokens !== null) stats.push([text('缓存写入'), number(item.cacheCreationInputTokens)])
    if (item.cacheMeasuredRequests) stats.push([text(item.reasoningTierChange ? '切档后命中率' : '缓存命中率'), format.cacheRate(item)])
    if (requests > 1) stats.push([text('已计量请求'), number(item.measuredRequests) + ' / ' + number(requests)],
      [text('缓存配对请求'), number(item.cacheMeasuredRequests) + ' / ' + number(requests)])
    stats.push(...cacheBreakdown(format, item))
  }
  if (item.prediction?.estimatedInputTokens != null) stats.push([text('预估输入'), number(item.prediction.estimatedInputTokens)])
  if (item.prediction?.reasoningTokens != null) stats.push([text('推理 Token'), number(item.prediction.reasoningTokens)])
  const ids = [
    ['渠道', item.provider], ['模型', item.model], ['插件', item.packageId], ['安装实例', item.installationId], ['应用页', item.appId],
    ['插件任务', item.taskId], ['任务步骤', item.stepId], ['能力', item.capability], ['提供方', item.providerInstallationId], ['适配器', item.adapterId],
  ] as const
  const source = [item.executor !== 'unknown' && text('执行方') + ' · ' + name('executor', item.executor),
    item.origin !== 'unknown' && text('发起方') + ' · ' + name('origin', item.origin)].filter(Boolean)
  const tags = [item.operation && name('operation', item.operation), item.kind !== 'unknown' && name('kind', item.kind),
    item.trigger !== 'unknown' && name('trigger', item.trigger), item.mode !== 'unknown' && name('mode', item.mode),
    name('status', item.status), name('evidence', item.evidence)].filter(Boolean)
  return <section className="hbs-usage-receipt" aria-label={text('选中记录')}>
    <div className="hbs-usage-bar">
      {item.sessionId && (item.executor === 'chat' || isLegacyCacheMaintenance(item)) && <ChatLink sessionId={item.sessionId} format={format} />}
      {(!item.sessionId || !isLegacyCacheMaintenance(item) && !['chat', 'secretary'].includes(item.executor)) && <small>{text('无可用的会话关联')}</small>}
      {(item.executor === 'plugin' || item.executor === 'secretary') && <AppLink item={item} format={format} />}
      {!query.rootRunId && <button type="button" className="hbs-usage-btn" onClick={() => push({ workspacePath: query.workspacePath, workspace: query.workspace, rootRunId: item.rootRunId })}>{text('查看关联执行')}</button>}
    </div>
    {stats.length > 0 && <Metrics pairs={stats} />}
    {requests > 0 && !item.measuredRequests && item.providerCredits === undefined && !(item.capability === 'audio.generate' && item.output?.durationMs != null) &&
      <p>{text(item.capability === 'model3d.generate' || item.capability === 'audio.generate' ? '用量未知' : '未提供完整 Token 用量')}</p>}
    {item.output && <p>{[
      item.output.items != null && text('{{count}} 个结果', { count: number(item.output.items) }),
      item.output.durationMs != null && text('{{count}} 秒', { count: number(item.output.durationMs / 1000) }),
      item.output.characters != null && text('{{count}} 个字符', { count: number(item.output.characters) }),
      item.output.pages != null && text('{{count}} 页', { count: number(item.output.pages) }),
    ].filter(Boolean).join(' · ')}</p>}
    {item.kind === 'modality' && !item.output && !requests && <p>{text('用量未知')}</p>}
    {!!item.prediction?.events.length && <p>{item.prediction.events.map(key => text(predictionEventLabels[key])).join(' · ')}</p>}
    {!!item.diagnostics?.length && <p>{text('同期观察，仅供排查')} · {item.diagnostics.map(key => text(diagnosticLabels[key])).join(' · ')}</p>}
    {!!item.routeTrace?.length && <RouteTrace item={item} format={format} />}
    {!!source.length && <p>{source.join('　')}</p>}
    <p>{[...new Set(tags)].join(' · ')}</p>
    {ids.map(([label, id]) => id && <div className="hbs-usage-id" key={label}>
      <span>{text(label)}</span><code>{id}</code>
      <ChannelCopy value={id} label={text('复制{{name}}', { name: text(label) })} />
    </div>)}
  </section>
}

const pageSize = 4
type Cursor = Pick<AgentUsageDetail, 'runId' | 'startedAt' | 'kind' | 'stepId' | 'model' | 'provider'> & { fromEnd: number }

function RecordPages({ first, size, format, change }: {
  first: number; size: number; format: UsageFormat; change: (index: number) => void
}) {
  const { text, number } = format
  const [draft, setDraft] = useState<string>()
  const page = first / pageSize + 1
  const pages = Math.ceil(size / pageSize)
  return <div className="hbs-usage-pager">
    <button className="hbs-usage-btn" type="button" aria-label={text('上一组')} disabled={!first}
      onClick={() => change(first - pageSize)}><ChevronLeft aria-hidden="true" size={15} /></button>
    <input type="number" min={1} step={1} max={pages} required aria-label={text('页码')} value={draft ?? String(page)}
      onChange={event => setDraft(event.currentTarget.value)}
      onFocus={event => event.currentTarget.select()} onBlur={() => setDraft(undefined)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') {
          event.preventDefault()
          if (event.currentTarget.reportValidity()) {
            change((event.currentTarget.valueAsNumber - 1) * pageSize)
            setDraft(undefined)
            event.currentTarget.select()
          }
        } else if (event.key === 'Escape' && draft !== undefined) {
          event.stopPropagation()
          setDraft(undefined)
        }
      }} />
    <span aria-live="polite">/ {number(pages)}</span>
    <button className="hbs-usage-btn" type="button" aria-label={text('下一组')} disabled={first + pageSize >= size}
      onClick={() => change(first + pageSize)}><ChevronRight aria-hidden="true" size={15} /></button>
  </div>
}

function UsageRows({ snapshot, format, query, push, initial, remember }: {
  snapshot: AgentUsageSnapshot; format: UsageFormat; query: AgentUsageReadInput; push: (query: AgentUsageReadInput) => void
  initial?: Cursor; remember: (item: Cursor) => void
}) {
  const { text, name, number } = format
  const stamp = new Intl.DateTimeFormat(format.locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const { details } = snapshot
  const [cursor, setCursor] = useState(initial)
  const { runs, polls } = useMemo(() => {
    const taskRows = details.filter(item => item.operation === 'plugin_task')
    return { runs: new Set(taskRows.map(item => item.rootRunId)).size,
      polls: taskRows.filter(item => item.kind === 'operation' && (item.stepId === 'query' || item.stepId === 'poll')).length }
  }, [details])
  // New observations are prepended. Preserve distinct attempts sharing a timestamp and run ID.
  const matches = (row: AgentUsageDetail) => cursor && row.runId === cursor.runId && row.startedAt === cursor.startedAt
    && row.kind === cursor.kind && row.stepId === cursor.stepId && row.model === cursor.model && row.provider === cursor.provider
  const previous = cursor ? details.length - cursor.fromEnd : -1
  const selected = details[previous] && matches(details[previous]) ? previous : cursor ? Math.max(0, details.findIndex(matches)) : 0
  const first = Math.floor(selected / pageSize) * pageSize
  const change = (index: number) => {
    const { runId, startedAt, kind, stepId, model, provider } = details[index]
    const next = { runId, startedAt, kind, stepId, model, provider, fromEnd: details.length - index }
    remember(next)
    setCursor(next)
  }
  const current = details[selected]
  if (!current) return <p role="status">{text('无已记录用量')}</p>
  return <>
    <Summary format={format} snapshot={snapshot} query={query} taskSteps={runs > 0} />
    {runs > 0 && <p>{text('插件任务运行 {{count}} 次', { count: number(runs) })}
      {polls > 0 && ' · ' + text('查询进度 {{count}} 次', { count: number(polls) })}</p>}
    <div className="hbs-usage-records-bar hbs-usage-bar">
      <strong>{text('使用记录')} <small>{number(details.length)}</small></strong>
      <RecordFilters query={query} snapshot={snapshot} push={push} format={format} />
      {details.length > pageSize && <RecordPages first={first} size={details.length} format={format} change={change} />}
    </div>
    <div className="hbs-usage-records">
      {details.slice(first, first + pageSize).map((item, index) => {
        const localStep = item.taskId && item.kind === 'operation' && item.stepId && Object.hasOwn(taskSteps, item.stepId)
          ? text(taskSteps[item.stepId]) : undefined
        const caption = [stamp.format(item.startedAt), item.executor !== 'unknown' && name('executor', item.executor),
          localStep || item.operation && name('operation', item.operation)].filter(Boolean).join(' · ')
        const target = [item.model, item.provider && format.channel(item.provider)].filter(Boolean).join(' · ')
          || item.taskId || (item.kind === 'unknown' ? name('evidence', item.evidence) : name('kind', item.kind))
        return <button type="button" key={first + index} aria-pressed={first + index === selected}
          className="hbs-usage-item" onClick={() => change(first + index)}>
          <span><span>{caption}</span><small>{target}</small></span>
          <span>{item.kind === 'operation' || item.kind === 'modality' ? name('status', item.status) : number(item.totalTokens) + ' Token'}</span>
        </button>
      })}
    </div>
    <Receipt item={current} format={format} query={query} push={push} />
  </>
}

export function AgentUsageDetails({ selection, format, base, query, close }: {
  selection?: UsageSelection; format: UsageFormat; base: AgentUsageSnapshot; query: AgentUsageReadInput; close: () => void
}) {
  const { text, number } = format
  const { rootRef, closeRef, onKeyDownCapture, onKeyDown } = usePrototypeModalFocus(true)
  useNativeSurfaceOverlay(true)
  const [stack, setStack] = useState<AgentUsageReadInput[]>(() => !selection ? [query] : selection.start === selection.end ? [{ ...query, date: selection.start }] : [])
  const current = stack.at(-1)
  const { snapshot, error } = useAgentUsage(current ?? query, Boolean(current))
  const goBack = stack.length > (selection?.start === selection?.end ? 1 : 0)
  const body = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLElement>(null)
  const scroll = useRef<number[]>([])
  const cursors = useRef<(Cursor | undefined)[]>([])
  const push = (next: AgentUsageReadInput) => {
    scroll.current[stack.length] = body.current?.scrollTop ?? 0
    scroll.current[stack.length + 1] = 0
    cursors.current[stack.length + 1] = undefined
    setStack(previous => [...previous, next])
  }
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = scroll.current[stack.length] ?? 0
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true })
  }, [stack, Boolean(snapshot)])
  const active = current ?? query
  const rangeDays = selection && !current ? base.days.filter(day => day.date >= selection.start && day.date <= selection.end).reverse() : []
  const stamp = new Intl.DateTimeFormat(format.locale, { dateStyle: 'short', timeStyle: 'medium' })
  const title = current?.rootRunId ? text('关联执行') : current?.date ?? (selection ? `${selection.start} — ${selection.end}`
    : usageRange(format.locale, query.since ?? base.since, query.until ?? base.until))
  const scope = active.workspacePath ? selection ? text('当前工作区') : active.workspacePath : active.workspace === 'unbound' ? text('无工作区') : active.workspace === 'unknown' ? text('归属未知') : text('全局')
  const filters = agentUsageDimensions.flatMap(dimension => {
    const key = active[dimension]
    if (key === undefined) return []
    const group = base.groups[dimension].find(entry => entry.key === key)
    return [`${text(usageDimensionLabels[dimension])} · ${group ? groupLabel(format, dimension, group) : format.name(dimension, key)}`]
  })
  return createPortal(<div className="hbs-usage-backdrop" onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="hbs-usage-drawer" ref={rootRef} tabIndex={-1} role="dialog" aria-label={text('使用明细')} aria-modal="true" onKeyDown={onKeyDown} onKeyDownCapture={onKeyDownCapture}>
      <div className="hbs-usage-bar">
        {goBack && <button className="hbs-usage-btn" type="button" aria-label={text('返回')} onClick={() => setStack(items => items.slice(0, -1))}><ArrowLeft size={16} /></button>}
        <strong aria-live="polite" ref={heading} tabIndex={-1}>{title}</strong>
        {current?.since !== undefined && <FieldInfo label={text('时段口径')}
          hint={text('按请求开始时间统计，不含结束时刻。') + ' · ' + stamp.resolvedOptions().timeZone} />}
        <button type="button" className="hbs-usage-btn" ref={closeRef} aria-label={text('关闭明细')} onClick={close}><X size={16} /></button>
      </div>
      <div ref={body} className="hbs-usage-content">
        <p>{[scope, ...filters].join('　')}</p>
        {active.routineKey && <div className="hbs-usage-id">
          <span>{text('例程')}</span><code>{active.routineKey}</code>
          <ChannelCopy value={active.routineKey} label={text('复制{{name}}', { name: text('例程') })} />
        </div>}
        {current?.rootRunId && <p>{text('显示当前工作区范围内的关联执行，不限所选日期和工作面。')}</p>}
        {current ? <>
          {error && <p role="alert">{error}</p>}
          {snapshot ? <UsageRows key={agentUsageQueryKey(current)} query={current} snapshot={snapshot} format={format} push={push}
            initial={cursors.current[stack.length]} remember={item => { cursors.current[stack.length] = item }} /> : !error && <p role="status">{text('正在读取…')}</p>}
        </> : !rangeDays.length ? <p role="status">{text('无活动')}</p> : rangeDays.map(day =>
          <button type="button" className="hbs-usage-day" key={day.date} onClick={() => push({ ...query, date: day.date })}>
            <span>{day.date}</span><span>{day.active ? `${number(day.totalTokens)} Token · ${text('{{count}} 次请求', { count: number(usageValue(day, 'requests')) })}` : text('无活动')}</span>
          </button>)}
      </div>
    </div>
  </div>, document.body)
}
