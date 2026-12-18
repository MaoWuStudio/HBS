// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { AgentUsageMetrics, AgentUsageReadInput } from '@shared/agents/agentUsage'
import type { UsageIncident, UsageObservation } from '@shared/agents/usageGovernance'
import { objectRecord, parsePolicy, readFilters, timestamp, usageRules } from './agent-usage-policy'
import { emptyMetrics, readAgentUsageInDatabase } from './agent-usage-read-model'
import { liveUsageIds } from './agent-usage-ledger'
import { assessUsage } from './agent-usage-assessment'
import { currentUsageRoutines } from './agent-usage-routines'

interface Notice {
  id: string
  body: string
  since: number
  until: number
  query: AgentUsageReadInput
}
type Messenger = (db: Database.Database, notice: Notice) => boolean
let messenger: Messenger | undefined
export function registerUsageMessenger(sender: Messenger) {
  messenger = sender
  return () => { if (messenger === sender) messenger = undefined }
}
export function sendUsageMessage(db: Database.Database, notice: Notice) {
  return messenger?.(db, notice) === true
}

function readMetrics(value: unknown) {
  if (!objectRecord(value)) throw new Error('invalid_metrics')
  const result = emptyMetrics()
  for (const key of Object.keys(result) as (keyof AgentUsageMetrics)[]) {
    const n = value[key]
    if (n === null && (result[key] === null || key === 'totalTokens')) continue
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error('invalid_metrics')
    result[key] = n
  }
  if (value.totalTokens === null) result.totalTokens = null
  return result
}

function observation(raw: unknown): UsageObservation {
  if (typeof raw !== 'string') throw new Error('invalid_usage_observation')
  const data: unknown = JSON.parse(raw)
  if (!objectRecord(data) || typeof data.triggered !== 'boolean' || typeof data.running !== 'number'
    || data.value !== null && (typeof data.value !== 'number' || !Number.isFinite(data.value))) throw new Error('invalid_usage_observation')
  const query = readFilters(data.query)
  if (query.since === undefined || query.until === undefined || query.evidence !== 'observed') throw new Error('invalid_usage_window')
  const { contributor, balance } = data
  return {
    query: { ...query, since: query.since, until: query.until }, metrics: readMetrics(data.metrics),
    running: data.running, triggered: data.triggered, value: data.value,
    ...(data.baseline !== undefined && { baseline: readMetrics(data.baseline) }),
    ...(objectRecord(contributor) && typeof contributor.provider === 'string' && typeof contributor.model === 'string'
      && typeof contributor.requests === 'number' && { contributor: { provider: contributor.provider, model: contributor.model, requests: contributor.requests } }),
    ...(objectRecord(balance) && timestamp(balance.observedAt) && typeof balance.unit === 'string'
      && { balance: { observedAt: balance.observedAt, unit: balance.unit } }),
  }
}

const deliveries: UsageIncident['delivery'][] = ['pending', 'muted', 'record', 'desktop', 'secretary', 'quiet', 'cooldown', 'summary', 'unavailable']
export function readIncident(row: unknown): UsageIncident | undefined {
  if (!objectRecord(row) || typeof row.id !== 'string' || typeof row.ruleId !== 'string'
    || !timestamp(row.openedAt) || typeof row.revision !== 'number' || typeof row.policy !== 'string') return
  const delivery = deliveries.find(item => item === row.delivery)
  if (!delivery) return
  try {
    return { id: row.id, ruleId: row.ruleId, revision: row.revision, policy: parsePolicy(JSON.parse(row.policy) as unknown),
      openedAt: row.openedAt, delivery, observation: observation(row.observation), latest: observation(row.latest),
      ...(timestamp(row.endedAt) && { endedAt: row.endedAt }), ...(timestamp(row.sentAt) && { sentAt: row.sentAt }) }
  } catch { return }
}

export function usageNotice(event: UsageIncident): Notice {
  const { query, metrics, value, balance } = event.observation
  const { minutes, indicator, action } = event.policy
  const descriptions = {
    requests: '记录到 ' + value + ' 次模型请求', retries: '记录到 ' + value + ' 次重试',
    tokens: '已计量 ' + value + ' Token' + (metrics.unmeasuredRequests ? '，另有 ' + metrics.unmeasuredRequests + ' 次计量不完整' : ''),
    failures: '连续失败 ' + value + ' 次', cache: '配对输入缓存命中率为 ' + value?.toFixed(1) + '%',
    trend: '同类请求增多，未缓存输入上升，缓存命中率下降 ' + value?.toFixed(1) + ' 个百分点',
    balance: '渠道报告余额为 ' + value + ' ' + balance?.unit,
  }
  const body = '最近 ' + minutes + ' 分钟，' + descriptions[indicator] + '。' + (action === 'limit' ? '已限制该范围的新请求。' : '')
  return { id: event.id, body, since: query.since, until: query.until, query }
}

export function findUsageNotice(db: Database.Database, id: string): Notice | undefined {
  const event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE id=?').get(id))
  return event && usageNotice(event)
}

/** A previous message may still be opened after recovery, but cannot be sent anew. */
export function canDeliverUsageNotice(db: Database.Database, id: string) {
  const event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE id=? AND endedAt IS NULL').get(id))
  if (!event) return false
  const rule = usageRules(db).find(item => item.id === event.ruleId && item.revision === event.revision)
  if (!rule || rule.muted || !rule.policy.enabled || rule.policy.delivery !== 'secretary') return false
  const current = assessUsage(db, rule, Date.now())
  return current.triggered && current.query.since < event.latest.query.until && current.query.cohort === event.latest.query.cohort
}

export function inspectUsageNotice(db: Database.Database, id: string) {
  const event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE id=?').get(id))
  if (!event) return
  const observedAt = Date.now()
  const { query, metrics } = event.observation
  const { since, until } = query
  const active = liveUsageIds(db)
  let inFlight = 0
  if (active.size && event.policy.indicator !== 'balance') {
    const roots = new Set(readAgentUsageInDatabase(db, query, observedAt).details.map(item => item.rootRunId))
    const lookup = db.prepare("SELECT rootRunId FROM agent_usage_facts WHERE id=? AND status='running'").pluck()
    for (const key of active) {
      const root = lookup.get(key)
      if (typeof root === 'string' && roots.has(root)) inFlight++
    }
  }
  const status = inFlight ? 'sampling' as const : 'unknown' as const
  const body = inFlight ? '本机关联任务仍有 ' + inFlight + ' 个模型请求正在采样。'
    : '本机当前未观察到关联的在途请求。任务是否已结束、其他设备或账号是否仍在调用均未知。'
  return { observedAt, since, until, inFlight, operation: query.operation, status, body,
    ...(event.policy.indicator === 'balance'
      ? { balance: event.observation.balance, reportedAmount: event.observation.value }
      : { atDetection: metrics, latest: event.latest.metrics, latestAt: event.latest.query.until - 1 }) }
}

/** Host-only lookup. A broad alert spanning unrelated samples is ambiguous. */
export function usageNoticeRoutine(db: Database.Database, id: string, installationId: string): string | undefined {
  const event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE id=?').get(id))
  if (!event || event.policy.indicator === 'balance') return
  const requests = readAgentUsageInDatabase(db, event.observation.query).details.filter(item => item.kind !== 'operation')
  const key = requests[0]?.routineKey
  if (!key || requests.some(item => item.routineKey !== key || item.operation !== 'routine' || item.executor !== 'secretary'
    || item.installationId !== installationId)) return
  return currentUsageRoutines(db, installationId).get(key)?.id
}

export function muteUsageNotice(db: Database.Database, id: string, muted: boolean): boolean {
  const event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE id=?').get(id))
  if (!event) return false
  const rule = usageRules(db).find(item => item.id === event.ruleId)
  if (!rule || rule.revision !== event.revision) return false
  return db.prepare('UPDATE agent_usage_rules SET muted=? WHERE id=? AND revision=?')
    .run(Number(muted), rule.id, rule.revision).changes === 1
}
