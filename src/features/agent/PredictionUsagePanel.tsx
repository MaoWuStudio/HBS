// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, FileText } from 'lucide-react'
import {
  predictionOperations, type AgentUsageSnapshot, type PredictionOperation, type PredictionUsageSummary,
} from '@shared/agents/agentUsage'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { UsageReportPreview } from './UsageReportPreview'
import { predictionEventLabels, type UsageFormat } from './agentUsagePresentation'
import './predictionUsagePanel.css'

const kinds = [predictionOperations.auto, predictionOperations.manual, predictionOperations.plugin, predictionOperations.profile]
const exportFields = [
  'operations', 'eligible', 'started', 'generated', 'shown', 'accepted', 'edited', 'sent', 'dismissed', 'switched', 'partial', 'expired',
  'disabled', 'denied', 'skipped', 'stale', 'budget', 'empty', 'filtered', 'cancelled', 'failed', 'unsettled',
  'measuredRequests', 'unmeasuredRequests', 'retries', 'estimatedInputTokens', 'estimatedRequests',
  'totalTokens', 'inputTokens', 'outputTokens', 'reasoningTokens', 'cachedInputTokens', 'cacheMeasuredInputTokens',
  'cacheCreationInputTokens', 'cacheMeasuredRequests', 'latencyMs', 'latencyCount',
] as const satisfies readonly (keyof PredictionUsageSummary)[]

/** Explicit numeric projection only. Never serialize the snapshot, filter keys or a spread of future fields. */
function reportRows(snapshot: AgentUsageSnapshot) {
  return kinds.flatMap(operation => {
    const group = snapshot.predictions?.[operation]
    if (!group) return []
    const metrics = Object.fromEntries(exportFields.map(key => [key, Number.isSafeInteger(group[key]) ? group[key] : null]))
    return [{ operation, metrics }]
  })
}

type Measure = [label: string, value: number]

function Frequency({ label, items, hint, base, format }: {
  label: string; items: Measure[]; hint: string; base: number; format: UsageFormat
}) {
  const rows = items.filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  if (!rows.length) return null
  return <section>
    <h4>{label}<FieldInfo label={label} hint={hint} /></h4>
    <dl className="hbs-prediction-frequency">
      {rows.map(([name, value]) => <div key={name}>
        <dt>{name}</dt>
        <dd><span className="hbs-prediction-track" aria-hidden="true"><span style={{ width: base ? value / base * 100 + '%' : 0 }} /></span>
          <span>{format.number(value)}</span><small>{format.share(value, base)}</small>
        </dd>
      </div>)}
    </dl>
  </section>
}

function Scores({ value, format, profile }: { value: PredictionUsageSummary; format: UsageFormat; profile: boolean }) {
  const { text, number, share } = format
  const rates: [string, string, number, number][] = [
    ['展示率', '展示 / 生成', value.shown, value.generated],
    ['采纳率', '采纳 / 展示，部分采纳也计入，每次操作只计一次。', value.accepted, value.shown],
    ['发送率', '发送 / 采纳', value.sent, value.accepted],
  ]
  const incomplete: Measure[] = [
    [text('已禁用'), value.disabled], [text('未获许可'), value.denied], [text('已跳过'), value.skipped],
    [text('预算不足'), value.budget], [text('已失效'), value.stale], [text('已取消'), value.cancelled],
    [text('解析过滤'), value.filtered], [text('无结果'), value.empty], [text('失败'), value.failed],
  ]
  const interaction: Measure[] = (['partial', 'switched', 'edited', 'dismissed', 'expired'] as const)
    .map(key => [text(predictionEventLabels[key]), value[key]])
  const total = incomplete.reduce((acc, [, n]) => acc + n, 0)
  return <>
    <div className="hbs-prediction-summary">
      <span>{text('操作次数')} {number(value.operations)}</span>
      <span>{text(profile ? '已生成' : '生成候选')} {number(value.generated)}</span>
      {!!value.latencyCount && <span>{text('生成平均耗时')} {number(Math.round(value.latencyMs / value.latencyCount))} ms</span>}
      {!!value.unsettled && <span>{text('尚未结算')} {number(value.unsettled)}</span>}
    </div>
    {!profile && value.generated > 0 && <dl className="hbs-prediction-results">
      {rates.map(([name, hint, count, base]) => <div key={name}>
        <dt>{text(name)}<FieldInfo label={text(name)} hint={text(hint)} /></dt>
        <dd>{share(count, base)}
          <span aria-hidden="true" className="hbs-prediction-track"><span style={{ width: base ? count / base * 100 + '%' : 0 }} /></span>
          <small>{number(count)} / {number(base)}</small>
        </dd>
      </div>)}
    </dl>}
    <div className="hbs-prediction-reasons">
      {!profile && <Frequency label={text('交互记录')} items={interaction} base={value.generated} format={format}
        hint={text('按生成次数对照，交互可能重叠。未操作不计为拒绝。')} />}
      <Frequency label={text('未完成原因')} items={incomplete} base={total} format={format}
        hint={text('按已结束且未生成结果的操作次数对照。')} />
    </div>
  </>
}

export function PredictionUsagePanel({ format, snapshot, onDetails, toolbar, selected, setSelected }: {
  selected?: PredictionOperation; setSelected: (selection?: PredictionOperation) => void
  format: UsageFormat; snapshot: AgentUsageSnapshot; onDetails: (operation: PredictionOperation) => void; toolbar?: HTMLElement | null
}) {
  const { text, name, number } = format
  const [preview, setPreview] = useState(false)
  const options = kinds.filter(key => snapshot.predictions?.[key])
  const key = selected && options.includes(selected) ? selected : options[0]
  const item = snapshot.predictions?.[key]
  const profile = key === predictionOperations.profile
  const attempts = item ? item.measuredRequests + item.unmeasuredRequests : 0
  const cost = item?.accepted && item.measuredRequests && !item.unmeasuredRequests && item.totalTokens !== null
    ? Math.round(item.totalTokens / item.accepted) : null
  const choice = options.length > 1 ? <ThemedSelect className="hbs-usage-select" value={key} aria-label={text('预测类型')}
    onChange={event => setSelected(options.find(value => value === event.target.value))}>
    {options.map(operation => <option key={operation} value={operation}>{name('operation', operation)}</option>)}
  </ThemedSelect> : item && !profile ? <span>{name('operation', key)}</span> : null
  return <section className="hbs-prediction-usage" aria-label={text('预测效果与用量')}>
    {item ? <>
      <div className="hbs-usage-bar">
        <h3>{text(profile ? '画像整理' : '候选表现')}</h3>
        {toolbar ? createPortal(choice, toolbar) : choice}
      </div>
      {item.operations ? <Scores format={format} value={item} profile={profile} />
        : <p role="status">{text('当前范围仅有模型请求记录。')}</p>}
      <div className="hbs-usage-bar">
        <h3>{text('模型用量')}</h3>
        <button type="button" className="hbs-usage-btn" onClick={() => onDetails(key)}>
          {text('查看明细')}<ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
      {attempts ? <dl className="hbs-prediction-stats">
        <div><dt>{text('已计量 Token')}</dt><dd>{number(item.measuredRequests ? item.totalTokens : null)}</dd></div>
        <div><dt>{text('模型请求')}</dt><dd>{number(attempts)}</dd></div>
        <div><dt>{text('缓存命中率')}</dt><dd>{format.cacheRate(item)}</dd></div>
        {!profile && !!item.operations && <div>
          <dt>{text('每次采纳 Token')}<FieldInfo label={text('每次采纳 Token')}
            hint={text('全部已计量 Token 除以采纳次数。用量缺测或无采纳时不计算。')} /></dt>
          <dd>{number(cost)}</dd>
        </div>}
      </dl> : <p>{text('当前范围没有模型请求。')}</p>}
      <div className="hbs-usage-bar">
        <span>{item.unmeasuredRequests > 0 && text('已计量 {{measured}} / {{all}} 次请求', {
          measured: number(item.measuredRequests), all: number(attempts),
        })}</span>
        <button type="button" className="hbs-usage-btn" onClick={() => setPreview(true)}>
          <FileText size={14} aria-hidden="true" />{text('预览预测汇总')}
        </button>
      </div>
    </> : <p role="status">{text('当前范围没有预测记录。')}</p>}
    {preview && <UsageReportPreview format={format} close={() => setPreview(false)}
      filename="hbs-predictions.json" title={text('预览预测汇总')}
      description={text('仅导出当前筛选范围内各类预测的汇总数字，不含正文、名称、标识符或时间线。')}
      create={() => ({ version: 1, predictions: reportRows(snapshot) })} />}
  </section>
}
