// SPDX-License-Identifier: MPL-2.0
import { useId, useState } from 'react'
import { ChevronRight, Gauge } from 'lucide-react'
import { ContextHelpButton } from './ContextHelpButton'
import type { DashboardRateReading, ProviderRateMetric, ProviderRateSample, SessionDashboardRates, SessionLocalRates } from '@shared/providers/providerRateLimits'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'

export interface ContextRateValues {
  chat?: ProviderRateSample
  dashboard?: SessionDashboardRates
  local?: SessionLocalRates
  image?: ProviderRateSample
  officialDeepSeek?: boolean
  officialOpenAI?: boolean
  model?: string
  imageOnly?: boolean
}

const standardMetrics: ProviderRateMetric[] = ['TPM', 'RPM', 'IPM', 'TPD', 'RPD']
const names: Record<ProviderRateMetric, string> = {
  TPM: '每分钟 Token', RPM: '每分钟请求', IPM: '每分钟图像', TPD: '每日 Token', RPD: '每日请求',
  tokens: 'Token 数', requests: '请求数', images: '图像数', projectTokens: '项目 Token 数',
  projectTPM: '项目每分钟 Token', inputTPM: '每分钟输入 Token', outputTPM: '每分钟输出 Token',
}

const metricCodes: Record<ProviderRateMetric, string | undefined> = { TPM: 'TPM', RPM: 'RPM', IPM: 'IPM', TPD: 'TPD', RPD: 'RPD',
  projectTPM: 'TPM', inputTPM: 'ITPM', outputTPM: 'OTPM', tokens: undefined, requests: undefined, images: undefined, projectTokens: undefined }

function RateTable({ sample, metrics }: { sample?: ProviderRateSample; metrics: ProviderRateMetric[] }) {
  const text = usePrototypeText(), { locale } = useI18n()
  const missing = text('未提供')
  const stamp = (at: number) => rateTime(at, locale)
  return <>
    <table className="ctx-table" aria-label={text('API 速率限制明细')}>
      <thead><tr><th>{text('指标')}</th><th>{text('用量 / 上限')}</th><th>{text('重置时间')}</th></tr></thead>
      <tbody>{metrics.map(metric => {
        const row = sample?.buckets.find(b => b.metric === metric)
        return <tr key={metric}><th scope="row">{text(names[metric])} <small>{metricCodes[metric] ?? text('周期未提供')}</small></th>
          <td>{row?.limit === undefined ? missing : `${row.remaining !== undefined && row.remaining <= row.limit ? (row.limit - row.remaining).toLocaleString(locale) : '—'} / ${row.limit.toLocaleString(locale)}`}</td>
          <td>{row?.resetsAt === undefined ? '—' : stamp(row.resetsAt)}</td></tr>
      })}</tbody>
    </table>
    {sample && <p className="ctx-note">{text(sample.source === 'websocket' ? 'WebSocket 响应 · {{time}}' : '最近一次 HTTP 响应 · {{time}}', { time: stamp(sample.observedAt) })}</p>}
    {sample?.retryAt !== undefined && <p className="ctx-note">{text('服务商建议 {{time}} 后重试', { time: stamp(sample.retryAt) })}</p>}
  </>
}

const dashboardStatus = {
  loading: '正在读取官方观测', ready: '看板未提供此模型读数', rate_limited: '官方看板限流，稍后刷新',
  authorization_required: '请检查 OpenAI 网页登录和用量看板权限', unavailable: '官方看板暂不可用',
} as const
const formatDashboardUsage = (reading: DashboardRateReading, locale: string) =>
  reading.display ?? `${reading.usage?.toLocaleString(locale) ?? '—'} / ${reading.limit?.toLocaleString(locale) ?? '—'}`

const openAIMetrics = ['tpm', 'rpm'] as const
const rateSources = { dashboard: '官方看板', cachedDashboard: '上次官方看板', http: 'HTTP 响应', websocket: 'WebSocket 响应' } as const
interface OpenAIMinuteReading extends DashboardRateReading {
  metric: typeof openAIMetrics[number]
  source: keyof typeof rateSources
  remaining?: number
  resetsAt?: number
}

function openAIResponse(response?: ProviderRateSample, dashboard?: SessionDashboardRates) {
  if (!response?.credentialId || !response.endpointFingerprint || response.provider !== 'openai') return undefined
  if (dashboard && (response.provider !== dashboard.provider || response.model !== dashboard.model
    || response.endpointFingerprint !== dashboard.endpointFingerprint || response.credentialId !== dashboard.credentialId)) return undefined
  return response
}

function openAIMinuteReadings(dashboard?: SessionDashboardRates, response?: ProviderRateSample): OpenAIMinuteReading[] {
  const stale = dashboard?.status === 'unavailable' || dashboard?.status === 'rate_limited'
  return openAIMetrics.flatMap((metric): OpenAIMinuteReading[] => {
    const official = dashboard?.status === 'authorization_required' ? undefined : dashboard?.[metric]
    const display = official?.display?.trim() || undefined
    const bucket = response?.buckets.find(b => b.metric === metric.toUpperCase())
    const apiHasCount = bucket?.remaining !== undefined || bucket?.limit !== undefined
    const apiHasUsage = bucket?.remaining !== undefined && bucket.limit !== undefined && bucket.remaining <= bucket.limit
    const preferResponse = stale ? apiHasCount : official?.usage === undefined && !display && apiHasUsage
    if (official && (official.usage !== undefined || official.limit !== undefined || display) && !preferResponse) {
      return [{ ...official, display, metric, source: stale ? 'cachedDashboard' : 'dashboard' }]
    }
    if (!bucket || !response || (bucket.limit === undefined && bucket.remaining === undefined && bucket.resetsAt === undefined)) return []
    const { remaining, limit, resetsAt } = bucket
    const usage = remaining !== undefined && limit !== undefined && remaining <= limit ? limit - remaining : undefined
    return [{ metric, source: response.source, observedAt: response.observedAt, usage, limit, remaining, resetsAt }]
  })
}

function minuteUsage(reading: OpenAIMinuteReading, locale: string, text: ReturnType<typeof usePrototypeText>) {
  if (reading.remaining !== undefined && reading.limit === undefined) return text('剩余 {{value}}', { value: reading.remaining.toLocaleString(locale) })
  return formatDashboardUsage(reading, locale)
}

function rateTime(at: number, locale: string) {
  return new Date(at).toLocaleString(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function OpenAIMinuteTable({ readings }: { readings: OpenAIMinuteReading[] }) {
  const text = usePrototypeText(), { locale } = useI18n()
  return <table className="ctx-table" aria-label={text('OpenAI 速率观测')}>
    <thead><tr><th>{text('指标')}</th><th>{text('用量 / 上限')}</th><th>{text('来源与时间')}</th></tr></thead>
    <tbody>{openAIMetrics.map(metric => {
      const row = readings.find(value => value.metric === metric)
      const code = metric === 'tpm' ? 'TPM' : 'RPM'
      return <tr key={metric}><th scope="row">{text(names[code])} <small>{code}</small></th>
        <td>{row ? minuteUsage(row, locale, text) : '— / —'}
          {row?.resetsAt !== undefined && <><br/><small>{text('重置于 {{time}}', { time: rateTime(row.resetsAt, locale) })}</small></>}</td>
        <td>{row && <>{text(rateSources[row.source])}<br/></>}
          {row?.observedAt !== undefined ? <time dateTime={new Date(row.observedAt).toISOString()}>{rateTime(row.observedAt, locale)}</time> : '—'}</td></tr>
    })}</tbody>
  </table>
}

const dashboardIssues: Record<NonNullable<SessionDashboardRates['accessIssue']>, string> = {
  http_401: '用量看板登录验证失败（HTTP 401）',
  http_403: '用量看板拒绝访问（HTTP 403）',
  sign_in_redirect: '用量看板跳转到了登录页',
  unexpected_navigation: '网页已离开用量看板',
  organization_missing: '看板请求缺少组织标识',
  organization_mismatch: '看板请求的组织与已绑定组织不一致',
  permission_notice: '用量看板提示当前账号无权查看',
}

function statusText(sample: SessionDashboardRates) {
  if (sample.provider === 'openai' && sample.accessIssue) return dashboardIssues[sample.accessIssue]
  if (sample.status === 'authorization_required') {
    if (sample.provider === 'google-vertex') return '当前凭据无权读取 Cloud Monitoring 项目用量'
    if (sample.provider === 'google') return '请检查 AI Studio 网页登录和项目权限'
  }
  return dashboardStatus[sample.status]
}

function DashboardTable({ sample }: { sample: SessionDashboardRates }) {
  const text = usePrototypeText(), { locale } = useI18n()
  const studio = sample.provider === 'google', vertex = sample.provider === 'google-vertex'
  const label = studio ? 'AI Studio 近 28 天峰值' : 'Vertex AI 项目吞吐'
  const stamp = (at: number) => rateTime(at, locale)
  const metrics: Array<'tpm' | 'rpm' | 'rpd'> = studio ? ['tpm', 'rpm', 'rpd'] : ['tpm', 'rpm']
  const showReadings = !studio && !vertex || sample.status === 'loading' || sample.tpm || sample.rpm || sample.rpd
  return <>
    {(studio || vertex) && <h4>{text(label)}</h4>}
    {showReadings && <table className="ctx-table" aria-label={text(label)}>
      <thead><tr><th>{text('指标')}</th><th>{text(studio ? '峰值 / 上限' : '每分钟用量')}</th>{!studio && <th>{text('官方观测时间')}</th>}</tr></thead>
      <tbody>{metrics.map(metric => {
        const value = sample[metric], code = metric.toUpperCase() as 'TPM' | 'RPM' | 'RPD'
        return <tr key={metric}><th scope="row">{text(metric === 'tpm' && (studio || vertex) ? names.inputTPM : names[code])} <small>{code}</small></th>
          <td>{vertex ? value?.usage?.toLocaleString(locale) ?? '—' : value ? formatDashboardUsage(value, locale) : '— / —'}</td>
          {!studio && <td>{value?.observedAt !== undefined ? <time dateTime={new Date(value.observedAt).toISOString()}>{stamp(value.observedAt)}</time> : '—'}</td>}</tr>
      })}</tbody>
    </table>}
    {studio && sample.checkedAt !== undefined && <p className="ctx-note">{text('网页读取于 {{time}}', { time: stamp(sample.checkedAt) })}</p>}
  </>
}

export function ContextRateLimits({ chat: sample, dashboard, local, image, officialDeepSeek, officialOpenAI, model, imageOnly }: ContextRateValues) {
  const text = usePrototypeText(), { locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId(), summaryId = useId()
  const openAI = dashboard?.provider === 'openai' || Boolean(officialOpenAI)
  const chat = openAI ? openAIResponse(sample, dashboard) : sample
  const primary = imageOnly ? image : chat
  const preferredMetrics: ProviderRateMetric[] = imageOnly ? ['IPM', 'images', 'RPM', 'TPM', 'requests', 'tokens'] : ['TPM', 'projectTPM', 'inputTPM', 'outputTPM', 'tokens', 'projectTokens', 'RPM', 'requests', 'IPM', 'TPD', 'RPD']
  const measured = primary?.buckets.filter(b => b.remaining !== undefined && b.limit && b.remaining <= b.limit)
  const percentBucket = preferredMetrics.map(metric => measured?.find(b => b.metric === metric)).find(b => b !== undefined)
  const minuteReadings = openAI && (dashboard || chat) ? openAIMinuteReadings(dashboard, chat) : undefined
  const minuteSummary = minuteReadings?.find(row => row.source === 'dashboard')
    ?? minuteReadings?.find(row => row.source !== 'cachedDashboard' && (row.limit !== undefined || row.remaining !== undefined))
    ?? minuteReadings?.find(row => row.source === 'cachedDashboard')
  const observed = minuteReadings ? minuteSummary : dashboard?.tpm ?? dashboard?.rpm ?? dashboard?.rpd
  const code = dashboard?.tpm ? 'TPM' : dashboard?.rpm ? 'RPM' : 'RPD'
  const localSummary = local && text('本机近 60 秒 · {{count}} 次请求', { count: local.requests.toLocaleString(locale) })
  const summary = minuteSummary ? `${minuteSummary.metric.toUpperCase()} ${minuteUsage(minuteSummary, locale, text)}`
    : dashboard && observed ? dashboard.provider === 'google-vertex' ? `${code} ${observed.usage?.toLocaleString(locale) ?? '—'}`
    : (dashboard.provider === 'google' ? text('近 28 天峰值') + ' · ' : '') + `${code} ${formatDashboardUsage(observed, locale)}`
    : localSummary ?? (dashboard ? text(statusText(dashboard))
    : percentBucket ? text('{{metric}} 已用 {{percent}}%', { metric: text(names[percentBucket.metric]),
    percent: ((percentBucket.limit! - percentBucket.remaining!) / percentBucket.limit! * 100).toLocaleString(locale, { maximumFractionDigits: 1 }) })
    : officialDeepSeek ? text('账号并发') : primary?.buckets.length || primary?.retryAt ? text('查看读数')
      : primary?.source === 'websocket' ? text('本次响应无读数') : text('未提供读数'))
  // Published defaults by exact model, distinct from the account's actual allowance.
  // https://api-docs.deepseek.com/zh-cn/quick_start/rate_limit/
  const defaultConcurrency = model === 'deepseek-v4-pro' ? 500 : model === 'deepseek-flash' ? 2500 : undefined
  const metrics = (sample?: ProviderRateSample) => [...new Set([...standardMetrics, ...(sample?.buckets.map(b => b.metric) ?? [])])]
  const otherChatMetrics = dashboard || minuteReadings ? chat?.buckets.map(b => b.metric).filter(m => m !== 'TPM' && m !== 'RPM' && !(m === 'RPD' && dashboard?.provider === 'google')) ?? [] : local ? chat?.buckets.map(b => b.metric) ?? [] : metrics(chat)
  const explanation = text(officialDeepSeek ? 'DeepSeek 按账号限制同时处理的请求数，同一账号的 API Key 共享并发额度。'
    : '服务商会限制每分钟能发多少次请求（RPM）、处理多少 Token（TPM）或生成多少张图片（IPM）。达到上限后，可能要稍等再试。')
  return <section className="ctx-section">
    <div className="ctx-rate-heading">
      <Gauge aria-hidden="true"/><strong>{text('API 速率限制')}</strong>
      <button type="button" className="ctx-rate-toggle" aria-label={text('API 速率限制')} aria-describedby={summaryId} aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded(!expanded)}/>
      <ContextHelpButton label={text('了解 API 速率限制')} description={explanation}/>
      <span className="ctx-summary" id={summaryId}>{summary}{!expanded && minuteSummary && <small>{text(rateSources[minuteSummary.source])}
        {minuteSummary.observedAt !== undefined && <> · <time dateTime={new Date(minuteSummary.observedAt).toISOString()}>{rateTime(minuteSummary.observedAt, locale)}</time></>}</small>}
        {!expanded && !dashboard && !minuteReadings && percentBucket && primary && <small>{text('上次更新 {{time}}', { time: new Date(primary.observedAt).toLocaleTimeString(locale) })}</small>}</span><ChevronRight aria-hidden="true" className="ctx-arrow"/>
    </div>
    {expanded && <div className="ctx-detail" id={bodyId}>
      {officialDeepSeek && <><div className="ctx-key-value"><span>{text('官方默认并发上限')}</span><b>{defaultConcurrency?.toLocaleString(locale) ?? text('未提供')}</b></div>
        <div className="ctx-key-value"><span>{text('账号当前并发')}</span><span>{text('未提供读数')}</span></div>
        <p className="ctx-note">{text('已扩容账号以实际配置为准。')}</p></>}
      {minuteReadings ? <OpenAIMinuteTable readings={minuteReadings}/> : dashboard && <DashboardTable sample={dashboard}/>}
      {dashboard && (observed && dashboard.status !== 'ready' || !observed && local) && <p className="ctx-note">{text(statusText(dashboard))}</p>}
      {local && <><div className="ctx-key-value"><span>{text('本机近 60 秒')}</span><b>{text('{{tokens}} 输入 Token · {{requests}} 次请求', {
        tokens: local.inputTokens === undefined ? '—' : (local.incomplete ? '≥ ' : '') + local.inputTokens.toLocaleString(locale), requests: local.requests.toLocaleString(locale),
      })}</b></div>{local.provider === 'google' && !dashboard && <p className="ctx-note">{text('关联 Google 账务项目可查看 AI Studio 峰值')}</p>}</>}
      {!imageOnly && otherChatMetrics.length > 0 && (!officialDeepSeek || Boolean(chat?.buckets.length || chat?.retryAt)) && <RateTable sample={chat} metrics={otherChatMetrics}/>}
      {(dashboard || minuteReadings || local) && !otherChatMetrics.length && chat?.retryAt !== undefined && <p className="ctx-note">{text('服务商建议 {{time}} 后重试', { time: new Date(chat.retryAt).toLocaleString(locale) })}</p>}
      {image && <><h4>{text('图像请求')} · {image.model} <small>{image.provider}</small></h4><RateTable sample={image} metrics={metrics(image)}/></>}
    </div>}
  </section>
}
