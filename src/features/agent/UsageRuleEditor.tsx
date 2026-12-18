// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { agentUsageDimensions, isPredictionOperation, predictionOperations } from '@shared/agents/agentUsage'
import type { BackgroundTaskInfo } from '@shared/extensions/backgroundTasks'
import { budgetOperations, usageIndicators, type UsageGovernance, type UsageIndicator, type UsagePolicy, type UsageScope } from '@shared/agents/usageGovernance'
import { usageDimensionLabels, type UsageFormat } from './agentUsagePresentation'

export const indicators = {
  requests: '模型请求', tokens: '已计量 Token', failures: '连续失败', retries: '已记录重试',
  cache: '缓存命中率', trend: '缓存下降趋势', balance: '渠道余额',
}
export const deliveryLabels = { record: '仅记录', desktop: '工作台提醒', summary: '汇总提醒', secretary: '秘书消息' }
const thresholds = { requests: 30, tokens: 100000, retries: 3, failures: 3, cache: 20, trend: 30, balance: 0 }

function taskLabel(task: BackgroundTaskInfo) {
  return [task.pluginTitle, task.title, task.id, task.installationId.slice(0, 8)].join(' · ')
}

export function usageScopeLabel(format: UsageFormat, scope: UsageScope, routines?: UsageGovernance['routines'], tasks?: BackgroundTaskInfo[] | null) {
  const { text } = format
  const workspace = scope.workspacePath || (scope.workspace === 'unbound' ? text('无工作区')
    : scope.workspace === 'unknown' ? text('归属未知') : text('全局'))
  const title = scope.routineKey && routines?.find(item => item.key === scope.routineKey)?.title
  const task = scope.taskId && tasks?.find(item => item.id === scope.taskId && item.installationId === scope.installationId)
  const exactTask = task && scope.operation === 'plugin_task' && scope.executor === 'plugin' && scope.mode === 'background'
    && !scope.workspacePath && !scope.workspace
  const target = scope.operation !== 'routine' ? [workspace] : [scope.routineKey
    ? text('指定例程') + ' · ' + scope.routineKey.slice(0, 8) + ' · ' + (title ?? text('原例程不可用')) : text('全部秘书例程')]
  if (scope.operation === 'routine' && (scope.workspacePath || scope.workspace)) target.push(workspace)
  if (exactTask) target[0] = taskLabel(task)
  return [...target, ...agentUsageDimensions.flatMap(key => {
    if (key === 'evidence' || scope[key] === undefined) return []
    if (exactTask && ['operation', 'executor', 'mode', 'installationId', 'taskId'].includes(key)) return []
    if (scope.operation === 'routine' && (key === 'operation' || key === 'mode' && scope.mode === 'background'
      || key === 'executor' && scope.executor === 'secretary')) return []
    return [text(usageDimensionLabels[key]) + ' · ' + format.name(key, scope[key])]
  })].join(' / ')
}

export function defaultUsagePolicy(scope: UsageScope): UsagePolicy {
  return { scope, threshold: thresholds.requests, minutes: 60, cooldownMinutes: 15,
    indicator: 'requests', enabled: true, action: 'observe', delivery: 'desktop' }
}

const taskKey = (installationId?: string, taskId?: string) => JSON.stringify([installationId, taskId])
const taskScope = (task: BackgroundTaskInfo): UsageScope => ({
  executor: 'plugin', mode: 'background', operation: 'plugin_task', installationId: task.installationId, taskId: task.id,
})

export function UsageRuleEditor({ format, draft, current, balances, routines = [], tasks, busy, save, cancel, dirty }: {
  format: UsageFormat; draft: UsagePolicy; current: UsageScope; balances: UsageGovernance['balances']; busy: boolean
  routines?: UsageGovernance['routines']
  tasks: BackgroundTaskInfo[]
  save: (value: UsagePolicy) => void; cancel: () => void; dirty: () => void
}) {
  const { text } = format
  const [policy, setPolicy] = useState(draft)
  const { indicator, scope, action, delivery } = policy
  const cache = indicator === 'cache' || indicator === 'trend'
  const amount = indicator === 'balance'
  const limit = action === 'limit'
  const scopes: UsageScope[] = [{}, current, draft.scope, scope]
  if (routines.length) scopes.push({ executor: 'secretary', mode: 'background', operation: 'routine' })
  scopes.push(...tasks.map(taskScope))
  const choices = new Map(scopes.map(item => [JSON.stringify(item), item]))
  const targets = new Map(tasks.map(task => [taskKey(task.installationId, task.id), task]))
  const selected = taskKey(scope.installationId, scope.taskId)
  const suggested = targets.get(taskKey(current.installationId, current.taskId))
  const controlled = (operation: string): UsageScope => isPredictionOperation(operation) ? {
    operation,
    ...(current.workspacePath && { workspacePath: current.workspacePath }),
    ...(current.workspace === 'unbound' && { workspace: 'unbound' }),
    ...(operation === 'prediction_plugin' && current.installationId && { installationId: current.installationId }),
  } : operation === 'plugin_task' ? taskScope(suggested ?? tasks[0]) : ({
    executor: 'secretary', mode: 'background', operation,
    ...(operation === 'discovery' && current.workspacePath ? { workspacePath: current.workspacePath } : {}),
    ...(operation === 'discovery' && current.workspace === 'unbound' && { workspace: 'unbound' }),
    ...(operation === 'routine' && routines.length > 0 && { routineKey: routines[0].key }),
    ...(operation !== 'research_assess' && current.installationId && current.executor === 'secretary' && { installationId: current.installationId }),
  })
  function patch(next: Partial<UsagePolicy>) {
    dirty()
    setPolicy(previous => ({ ...previous, ...next }))
  }
  const changeIndicator = (key: UsageIndicator) => {
    const balance = balances[0]
    patch({ indicator: key, threshold: thresholds[key],
      minSamples: 3, minInput: 10000,
      ...(limit && key !== 'requests' && key !== 'tokens' && { action: 'observe', scope: current }),
      ...(amount && { scope: current }),
      ...(key === 'balance' ? { balanceKey: balance?.key, scope: { provider: balance?.provider } } : { balanceKey: undefined }),
    })
  }
  const field = (key: 'minutes' | 'threshold' | 'minInput' | 'minSamples' | 'cooldownMinutes', label: string, min: number) =>
    <label>{text(label)}
      <input required type="number" min={min} max={key === 'threshold' && cache ? 100 : undefined}
        step={key === 'threshold' && amount ? 'any' : 1} value={Number.isFinite(policy[key]) ? policy[key] : ''}
        onChange={event => patch({ [key]: event.target.valueAsNumber })} />
    </label>
  return <form className="hbs-usage-editor" data-limit={limit || undefined} onSubmit={event => { event.preventDefault(); save(policy) }}>
    <fieldset disabled={busy}>
      <label>{text('监测指标')}
        <ThemedSelect value={indicator} onChange={event => changeIndicator(event.target.value as UsageIndicator)}>
          {usageIndicators.map(key => <option key={key} value={key}>{text(indicators[key])}</option>)}
        </ThemedSelect>
      </label>
      <label>{text('达到条件后')}
        <ThemedSelect value={action} onChange={event => patch(event.target.value === 'limit'
          ? { action: 'limit', scope: controlled(isPredictionOperation(current.operation) ? current.operation
            : suggested ? 'plugin_task' : budgetOperations.find(key => key === current.operation) ?? 'discovery') }
          : { action: 'observe', scope: current })}>
          <option value="observe">{text('仅观察')}</option>
          {(indicator === 'requests' || indicator === 'tokens') && <option value="limit">{text('限制新请求')}</option>}
        </ThemedSelect>
      </label>
      {limit && <label className="hbs-usage-wide">{text('受限任务')}
        <ThemedSelect value={scope.operation} onChange={event => patch({ scope: controlled(event.target.value) })}>
          {[...budgetOperations, ...Object.values(predictionOperations)].map(key => <option key={key} value={key}>{format.name('operation', key)}</option>)}
          {(tasks.length > 0 || scope.operation === 'plugin_task') && <option value="plugin_task">{text('插件后台任务')}</option>}
        </ThemedSelect>
      </label>}
      {limit && scope.operation === 'plugin_task' && <label className="hbs-usage-wide">{text('选择插件任务')}
        <ThemedSelect required value={selected} onChange={event => {
          const task = targets.get(event.target.value)
          if (task) patch({ scope: taskScope(task) })
        }}>
          {!targets.has(selected) && <option value={selected}>{text('原插件任务不可用')}</option>}
          {Array.from(targets, ([key, task]) => <option key={key} value={key}>
            {taskLabel(task)}
          </option>)}
        </ThemedSelect>
      </label>}
      {scope.operation === 'routine' && <label className="hbs-usage-wide">{text('选择例程')}
        <ThemedSelect value={scope.routineKey ?? ''} onChange={event => patch({
          scope: { ...scope, operation: 'routine', mode: 'background', executor: 'secretary', routineKey: event.target.value || undefined },
        })}>
          <option value="">{text('全部秘书例程')}</option>
          {scope.routineKey && !routines.some(item => item.key === scope.routineKey) &&
            <option value={scope.routineKey}>{text('原例程不可用')}</option>}
          {routines.map(item => <option key={item.key} value={item.key}>{item.key.slice(0, 8)} · {item.title}</option>)}
        </ThemedSelect>
      </label>}
      {amount && <label className="hbs-usage-wide">{text('余额来源')}
        <ThemedSelect required value={policy.balanceKey ?? ''} onChange={event => {
          const balance = balances.find(entry => entry.key === event.target.value)
          if (balance) patch({ balanceKey: balance.key, scope: { provider: balance.provider } })
        }}>
          {!balances.some(item => item.key === policy.balanceKey) && <option value="">{text('无可用余额快照')}</option>}
          {balances.map(entry => <option key={entry.key} value={entry.key}>{entry.label} · {entry.amount} {entry.unit} · {new Date(entry.observedAt).toLocaleString(format.locale)}</option>)}
        </ThemedSelect>
      </label>}
      {!limit && !amount && <label className="hbs-usage-wide">{text('监测范围')}
        <ThemedSelect value={JSON.stringify(scope)} onChange={event => patch({ scope: choices.get(event.target.value) ?? scope })}>
          {Array.from(choices).map(([key, value]) =>
            <option key={key} value={key}>{usageScopeLabel(format, value, routines, tasks)}</option>)}
        </ThemedSelect>
      </label>}
      {(limit || amount || Object.values(scope).some(Boolean)) && <p className="hbs-usage-wide">
        {limit && scope.operation === 'plugin_task' && targets.has(selected)
          ? text('安装实例') + ' · ' + scope.installationId : usageScopeLabel(format, scope, routines, tasks)}
      </p>}
      {field('threshold', indicator === 'trend' ? '命中率下降至少（百分点）' : indicator === 'cache' ? '缓存命中率低于 %' : amount ? '余额低于或等于' : '达到或超过', amount ? 0 : 1)}
      {field('minutes', amount ? '快照有效期（分钟）' : '滚动窗口（分钟）', 1)}
      {cache && <>{field('minSamples', '最少连续请求', 2)}{field('minInput', '最少配对输入 Token', 1)}</>}
      <label>{text('通知方式')}
        <ThemedSelect value={delivery} onChange={event => patch({ delivery: event.target.value as UsagePolicy['delivery'] })}>
          {Object.entries(deliveryLabels).map(([key, label]) => <option key={key} value={key}>{text(label)}</option>)}
        </ThemedSelect>
      </label>
      {delivery !== 'record' && field('cooldownMinutes', delivery === 'summary' ? '汇总与冷却（分钟）' : '冷却（分钟）', 0)}
    </fieldset>
    {indicator === 'trend' && <p>{text('对比上一等长窗口，仅在同组请求和未缓存输入同时增长、命中率持续下降时提醒。')}</p>}
    {delivery === 'secretary' && <p>{text('仅将摘要和明细入口发送给秘书。秘书不可用时由工作台提醒。')}</p>}
    {limit && <p>{text('限制此范围的新请求，在途请求仍可结算。窗口滚动后自动恢复，手动暂停除外。')}</p>}
    {limit && scope.operation === 'routine' && <p>{text('仅限制例程的模型请求。要暂停定时检查，请在秘书中暂停对应例程。')}</p>}
    {indicator === 'tokens' && <p>{text(limit && isPredictionOperation(scope.operation)
      ? '按全部输入未命中和输出上限预留，收到回执后按已计量 Token 结算。缺少估计或窗口内有未结算用量时暂停。估计无法保证精确封顶。'
      : '只计算完整计量的请求，无法保证精确封顶。')}</p>}
    <div className="hbs-usage-bar">
      <button type="submit" className="hbs-usage-btn" data-primary disabled={busy || amount && !policy.balanceKey}>{text('保存规则')}</button>
      <button type="button" className="hbs-usage-btn" disabled={busy} onClick={cancel}>{text('取消')}</button>
    </div>
  </form>
}
