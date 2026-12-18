// SPDX-License-Identifier: MPL-2.0
import type { AgentUsageDay, AgentUsageDimension, AgentUsageGroup, AgentUsageMetrics, AgentUsageReadInput } from '@shared/agents/agentUsage'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { formatCacheHitRate } from '@/lib/formatCacheHitRate'
import type { ModelOption } from '@/store'

export const predictionEventLabels = {
  shown: '已展示', switched: '已切换候选', partial: '部分采纳', accepted: '已采纳', edited: '修改后采纳', sent: '已发送',
  dismissed: '明确拒绝', expired: '展示失效',
}

export const usageDimensionLabels = {
  executor: '执行方', origin: '发起方', packageId: '插件', installationId: '安装实例', appId: '应用页', taskId: '插件任务',
  operation: '操作', trigger: '触发方式', provider: '渠道', model: '模型', mode: '运行方式',
  kind: '用途', evidence: '统计来源', measurement: '计量完整性',
} satisfies Record<AgentUsageDimension, string>
export const metricLabels = { totalTokens: '已计量 Token', requests: '模型请求', backgroundRequests: '后台请求', operations: '任务执行' }
export type UsageMetric = keyof typeof metricLabels
export type UsageFilters = Pick<AgentUsageReadInput, AgentUsageDimension | 'workspace'>

const surfaces = { chat: '主聊天', secretary: '秘书', plugin: '插件', agent: '子智能体', system: '系统' }
const operationLabels = {
  cache_maintenance: '历史缓存维护',
  dictation_stream: '实时听写', dictation_batch: '录音转写', dictation_retranscribe: '重新转写',
  dictation_review: '听写整理', dictation_stable: '语段整理', dictation_intent: '语音意图提取',
  prediction_manual: '手动预测', prediction_auto: '自动预测', prediction_plugin: '插件预测', prediction_profile: '画像整理',
}
const usageStatuses = {
  interrupted: '重启后失效', missed: '已错过窗口', changed: '条件已变更', offline: '已离线',
  zero: '零输出完成', unexpected: '意外输出', rejected: '服务商拒绝',
  generated: '已生成', disabled: '已禁用', skipped: '已跳过', budget: '预算不足', denied: '未获许可', stale: '已失效', filtered: '解析过滤',
}
const values: Partial<Record<AgentUsageDimension | 'status', Record<string, string>>> = {
  executor: surfaces, origin: surfaces,
  mode: { foreground: '交互', background: '后台' },
  trigger: { manual: '手动', voice: '语音', routine: '例程', schedule: '定时任务', plugin_event: '插件事件', research: '主动研究', maintenance: '系统维护', delegation: '委派', continuation: '自动续轮' },
  kind: { answer: '回答', summary: '摘要', inference: '独立推理', operation: '任务执行', modality: '媒体请求', maintenance: '历史缓存维护' },
  measurement: { measured: '已计量', unmeasured: '用量不完整', operation: '任务执行' },
  evidence: { observed: '调用时记录', legacy: '历史会话归属' },
  status: { ...usageStatuses, completed: '已完成', failed: '失败', cancelled: '已取消', running: '运行中', partial: '部分完成', verified_changed: '检测到变更', verified_unchanged: '未发现变更', unavailable: '暂不可用', verified: '已核实', empty: '无结果' },
  operation: { ...operationLabels, chief: '主秘书', topic: '话题', specialist: '分身', routine: '例程', dream: '梦境整理', inbox: '收件箱', handoff: '会话移交', agent_task: '子任务', plugin_turn: '插件会话', plugin_inference: '插件推理', research_scan: '研究扫描', research_assess: '相关性评估', automation: '自动化', manual_compaction: '手动压缩', selection: '选区', route_test: '辅助模型测试', model_test: '模型能力测试', model_auto_test: '模型自动验证', adapter_test: '适配验证', adapter_draft: '生成适配草稿', capability_call: '共享能力调用', discovery: '需求识别', plugin_task: '插件后台任务' },
}

export function usageValue(day: AgentUsageDay | AgentUsageMetrics, metric: Exclude<UsageMetric, 'totalTokens'>): number
export function usageValue(day: AgentUsageDay | AgentUsageMetrics, metric: UsageMetric): number | null
export function usageValue(day: AgentUsageDay | AgentUsageMetrics, metric: UsageMetric) {
  return metric === 'requests' ? day.measuredRequests + day.unmeasuredRequests : day[metric]
}

export function usageFormatting(locale: string, text: PrototypeText, models: readonly ModelOption[]) {
  const formatter = new Intl.NumberFormat(locale)
  const number = (value: number | null | undefined) => value == null ? '—' : formatter.format(value)
  const channelLabels = Object.fromEntries(models.flatMap(model => model.providerId && model.channelName ? [[model.providerId, model.channelName]] : []))
  const channel = (id: string) => Object.hasOwn(channelLabels, id) ? channelLabels[id] : id
  const model = (id: string, provider?: string) => models.find(item => item.providerId === provider && item.modelId === id)?.name || id
  const name = (dimension: AgentUsageDimension | 'status', key: string, group?: AgentUsageGroup): string => {
    if (!key || (key === 'unknown' && values[dimension])) return text('未知')
    if (dimension === 'provider') return channel(key)
    if (dimension === 'model' && group?.model) return [model(group.model, group.provider), group.provider && channel(group.provider)].filter(Boolean).join(' · ')
    const names = values[dimension]
    return names && Object.hasOwn(names, key) ? text(names[key]) : key
  }
  const cacheRate = (entry: AgentUsageMetrics) => entry.cacheMeasuredInputTokens && entry.cachedInputTokens != null
    ? formatCacheHitRate(entry.cachedInputTokens, entry.cacheMeasuredInputTokens, locale) : '—'
  const share = (numerator: number | null, denominator: number | null) => denominator && numerator != null ? formatCacheHitRate(numerator, denominator, locale) : '—'
  return { locale, text, number, channelLabels, channel, model, name, cacheRate, share }
}
export type UsageFormat = ReturnType<typeof usageFormatting>

export function usageRange(locale: string, since: number, until: number) {
  const stamp = new Intl.DateTimeFormat(locale, {
    month: 'numeric', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    ...(until - since < 1000 && { fractionalSecondDigits: 3 }),
  })
  return stamp.format(since) + ' — ' + stamp.format(until)
}

export function groupLabel(format: UsageFormat, dimension: AgentUsageDimension, item: AgentUsageGroup) {
  const label = format.name(dimension, item.key, item)
  // Channel names can be edited and model display names can collide.
  if (dimension === 'provider' && item.key && label !== item.key) return `${label} · ${item.key}`
  if (dimension === 'model' && item.model) return [item.model, item.provider].filter(Boolean).join(' · ')
  return label
}
