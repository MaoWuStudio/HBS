// SPDX-License-Identifier: MPL-2.0
import type { AgentUsageGroup, AgentUsageSnapshot } from '@shared/agents/agentUsage'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { usageValue, type UsageFormat } from './agentUsagePresentation'

const labels = { activity: '活动', analysis: '分析', prediction: '预测' }
export type UsageTab = keyof typeof labels

export function UsageTabs({ tab, change, format, setToolbar }: {
  tab: UsageTab; change: (value: UsageTab) => void; format: UsageFormat; setToolbar: (node: HTMLDivElement | null) => void
}) {
  return <div className="hbs-usage-views">
    <div role="group" aria-label={format.text('用量视图')}>
      {(Object.keys(labels) as UsageTab[]).map(key => <button type="button" key={key} aria-pressed={tab === key}
        onClick={() => change(key)}>{format.text(labels[key])}</button>)}
    </div>
    <div ref={setToolbar} className="hbs-usage-tools" />
  </div>
}

export function UsageActivitySummary({ format, snapshot, currentStreak }: {
  format: UsageFormat; snapshot: AgentUsageSnapshot; currentStreak: number
}) {
  const { number, text, share } = format
  const total = usageValue(snapshot, 'requests')
  const common = (key: 'model' | 'provider') => {
    const item = snapshot.groups[key].reduce<AgentUsageGroup | undefined>((best, next) =>
      next.key && usageValue(next, 'requests') > (best ? usageValue(best, 'requests') : 0) ? next : best, undefined)
    if (!item) return null
    const name = format.name(key, item.key, item)
    const count = item.measuredRequests + item.unmeasuredRequests
    return <div><dt>{text(key === 'model' ? '常用模型' : '常用通道')}</dt>
      <dd><span className="hbs-usage-top-name" tabIndex={0} data-hbs-tooltip={name + ' · ' + text('{{count}} 次请求', { count: number(count) })}>{name}</span>
        {share(count, total)}</dd></div>
  }
  const duration = snapshot.longestSessionDurationMs
  return <dl className="hbs-usage-habits" aria-label={text('活动洞察')}>
    {common('provider')}{common('model')}
    <div><dt>{text('已计量请求')}<FieldInfo label={text('已计量 Token')} hint={text('已计量 Token 只统计用量完整的请求，按输入（不含缓存读取）+ 输出计算。缓存命中率使用同批可配对请求的缓存读取总和除以输入总和。')} /></dt>
      <dd>{number(snapshot.measuredRequests)} / {number(total)}</dd></div>
    {snapshot.peakSessionTokens != null && <div><dt>{text('单会话最高用量')}</dt><dd>{number(snapshot.peakSessionTokens)}</dd></div>}
    {duration != null && <div><dt>{text('最长会话跨度')}<FieldInfo label={text('最长会话跨度')} hint={text('会话跨度含空闲时间。')} /></dt>
      <dd>{duration < 60_000 ? text('不足 1 分钟') : text('{{hours}} 小时 {{minutes}} 分', { hours: Math.floor(duration / 3_600_000), minutes: Math.floor(duration % 3_600_000 / 60_000) })}</dd></div>}
    <div><dt>{text('期末连续天数')}</dt><dd>{text('{{count}} 天', { count: currentStreak })}</dd></div>
  </dl>
}
