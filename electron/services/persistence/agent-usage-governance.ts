// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import type { UsageCommand, UsageGovernance, UsageIncident, UsageObservation, UsageRule } from '@shared/agents/usageGovernance'
import { assessUsage, usageBalances } from './agent-usage-assessment'
import { notifyBudgetChanged } from './agent-usage-budget'
import { watchAgentUsage } from './agent-usage-ledger'
import { readIncident, sendUsageMessage, usageNotice } from './agent-usage-notice'
import { objectRecord, usageRules } from './agent-usage-policy'

interface NoticePorts {
  quiet: (now: number) => boolean
  desktop: (id: string, body: string) => boolean
  changed: () => void
}
let wake: (() => void) | undefined
export function queueUsageAssessment() { wake?.() }

function edit(db: Database.Database, command: Exclude<UsageCommand, { action: 'read' }>, now: number) {
  if (command.action === 'save' && !command.id) {
    db.prepare('INSERT INTO agent_usage_rules (id, revision, policy) VALUES (?, 1, ?)').run(randomUUID(), JSON.stringify(command.policy))
    return
  }
  const rule = usageRules(db).find(item => item.id === command.id)
  if (!rule || command.revision !== rule.revision) throw new Error('agent_usage_rule_changed')
  const id = rule.id
  if (command.action === 'mute' || command.action === 'unmute') {
    db.prepare('UPDATE agent_usage_rules SET muted=? WHERE id=?').run(Number(command.action === 'mute'), id)
    if (command.action === 'mute') db.prepare("UPDATE agent_usage_incidents SET delivery='muted' WHERE ruleId=? AND sentAt IS NULL AND endedAt IS NULL").run(id)
    return
  }
  if (command.action === 'pause' || command.action === 'resume') {
    if (rule.policy.action !== 'limit') throw new Error('agent_usage_not_controlled')
    if (command.action === 'pause') {
      db.prepare('UPDATE agent_usage_rules SET paused=1 WHERE id=?').run(id)
      return
    }
    db.prepare('UPDATE agent_usage_rules SET paused=0, resetAt=? WHERE id=?').run(now, id)
  } else if (command.action === 'remove') {
    db.prepare('DELETE FROM agent_usage_rules WHERE id=?').run(id)
  } else if (command.action === 'save') {
    const row = db.prepare('SELECT policy FROM agent_usage_rules WHERE id=?').get(id)
    const original: unknown = objectRecord(row) && typeof row.policy === 'string' ? JSON.parse(row.policy) : {}
    const policy = { ...(objectRecord(original) ? original : {}), ...command.policy }
    const paused = rule.paused && policy.action === 'limit' && rule.policy.scope.operation === policy.scope.operation
      && rule.policy.scope.taskId === policy.scope.taskId
      && rule.policy.scope.routineKey === policy.scope.routineKey && rule.policy.scope.installationId === policy.scope.installationId
      && rule.policy.scope.workspacePath === policy.scope.workspacePath && rule.policy.scope.workspace === policy.scope.workspace
    db.prepare('UPDATE agent_usage_rules SET revision=revision+1, policy=?, paused=?, resetAt=NULL WHERE id=?')
      .run(JSON.stringify(policy), Number(paused), id)
  }
  db.prepare('UPDATE agent_usage_incidents SET endedAt=? WHERE ruleId=? AND endedAt IS NULL').run(now, id)
}

function reconcile(db: Database.Database, rule: UsageRule, current: UsageObservation, now: number) {
  let event = readIncident(db.prepare('SELECT * FROM agent_usage_incidents WHERE ruleId=? AND endedAt IS NULL').get(rule.id))
  const active = current.triggered && rule.policy.enabled
  // A cumulative stream is not a recovery signal. Wait for final usage before
  // closing an open cache incident or sending a deferred notification.
  if (event && rule.policy.enabled && current.running && current.value === null
    && (rule.policy.indicator === 'cache' || rule.policy.indicator === 'trend')
    && event.latest.query.until > current.query.since) return
  if (event && (!active || event.latest.query.until <= current.query.since || current.query.cohort !== event.latest.query.cohort)) {
    db.prepare('UPDATE agent_usage_incidents SET endedAt=? WHERE id=?').run(now, event.id)
    if (rule.policy.action === 'limit' && !rule.paused) notifyBudgetChanged(db)
    event = undefined
  }
  if (!active) return
  const latest = JSON.stringify(current)
  if (event) {
    const { query, ...before } = event.latest
    const { query: _query, ...after } = current
    if (!isDeepStrictEqual(before, after) || now - query.until >= rule.policy.minutes * 30_000) {
      db.prepare('UPDATE agent_usage_incidents SET latest=? WHERE id=?').run(latest, event.id)
    }
    return { ...event, latest: current }
  }
  const id = randomUUID()
  const delivery = rule.muted ? 'muted' : rule.policy.delivery === 'record' ? 'record' : 'pending'
  db.prepare(`INSERT INTO agent_usage_incidents
    (id,ruleId,revision,policy,openedAt,delivery,observation,latest) VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, rule.id, rule.revision, JSON.stringify(rule.policy), now, delivery, latest, latest)
  return { id, ruleId: rule.id, revision: rule.revision, policy: rule.policy, openedAt: now,
    delivery, observation: current, latest: current } satisfies UsageIncident
}

function recordDelivery(db: Database.Database, event: UsageIncident, delivery: UsageIncident['delivery'], at?: number) {
  if (event.delivery !== delivery || at !== undefined) db.prepare(
    'UPDATE agent_usage_incidents SET delivery=?, sentAt=? WHERE id=? AND endedAt IS NULL AND sentAt IS NULL',
  ).run(delivery, at ?? null, event.id)
}

function deliver(db: Database.Database, events: UsageIncident[], now: number, ports: NoticePorts) {
  const summaries: UsageIncident[] = []
  // Two identical subscriptions can request different delivery surfaces.
  // Prefer the explicitly chosen assistant, keeping one receipt per rule.
  const seen = new Set<string>()
  events.sort((a, b) => Number(b.sentAt !== undefined) - Number(a.sentAt !== undefined)
    || Number(b.policy.delivery === 'secretary') - Number(a.policy.delivery === 'secretary'))
  for (const event of events) {
    if (event.delivery === 'muted' || event.delivery === 'record' || event.delivery === 'unavailable') continue
    const key = JSON.stringify([event.policy.indicator, event.policy.threshold, event.policy.minutes, event.policy.balanceKey,
      event.observation.query.cohort, event.policy.scope])
    if (seen.has(key)) { recordDelivery(db, event, 'record'); continue }
    seen.add(key)
    if (event.sentAt !== undefined) continue
    const cooldown = event.policy.cooldownMinutes * 60_000
    const last = db.prepare('SELECT MAX(sentAt) FROM agent_usage_incidents WHERE ruleId=?').pluck().get(event.ruleId)
    if (typeof last === 'number' && now < last + cooldown) { recordDelivery(db, event, 'cooldown'); continue }
    if (ports.quiet(now)) { recordDelivery(db, event, 'quiet'); continue }
    if (event.policy.delivery === 'summary') {
      if (now < event.openedAt + cooldown) recordDelivery(db, event, 'summary')
      else summaries.push(event)
      continue
    }
    const notice = usageNotice(event)
    try {
      if (event.policy.delivery === 'secretary' && sendUsageMessage(db, notice)) recordDelivery(db, event, 'secretary', now)
      else if (ports.desktop(notice.id, notice.body)) recordDelivery(db, event, 'desktop', now)
      else recordDelivery(db, event, 'unavailable')
    } catch { recordDelivery(db, event, 'unavailable') }
  }
  if (summaries.length) {
    const sent = ports.desktop(summaries[0].id, summaries.length === 1 ? usageNotice(summaries[0]).body
      : '有 ' + summaries.length + ' 条用量规则达到条件，打开概览查看明细。')
    for (const event of summaries) recordDelivery(db, event, sent ? 'summary' : 'unavailable', sent ? now : undefined)
  }
}

export function checkUsageRules(db: Database.Database, now: number, ports?: NoticePorts) {
  const rules: UsageGovernance['rules'] = []
  const events: UsageIncident[] = []
  for (const rule of usageRules(db)) {
    try {
      const current = assessUsage(db, rule, now)
      rules.push({ ...rule, current })
      const event = reconcile(db, rule, current, now)
      if (event && ports) {
        if (rule.muted) recordDelivery(db, event, 'muted')
        else events.push(event)
      }
    } catch (error) { console.warn('[AgentUsage] Rule unavailable', error instanceof Error ? error.name : 'unknown') }
  }
  if (ports && events.length) deliver(db, events, now, ports)
  return rules
}

export function manageUsage(db: Database.Database, command: UsageCommand, now = Date.now()): UsageGovernance {
  if (command.action !== 'read') {
    db.transaction(() => edit(db, command, now)).immediate()
    notifyBudgetChanged(db)
    wake?.()
  }
  const rules = checkUsageRules(db, now)
  const incidents: UsageIncident[] = []
  for (const row of db.prepare('SELECT * FROM agent_usage_incidents ORDER BY openedAt DESC').iterate()) {
    const event = readIncident(row)
    if (event) incidents.push(event)
  }
  const balances = command.action === 'read' && command.providers ? [...new Set(command.providers)].flatMap(usageBalances) : []
  return { rules, incidents, balances }
}

/** Coalesce streaming writes. Recheck quiet hours, expiration and pending alerts
 * after startup and sleep, independent of the overview or secretary UI. */
export function monitorUsage(db: Database.Database, ports: NoticePorts) {
  let pending: NodeJS.Immediate | undefined
  const schedule = () => {
    if (pending || !db.open) return
    pending = setImmediate(() => {
      pending = undefined
      if (!db.open) return
      try {
        const rules = checkUsageRules(db, Date.now(), ports)
        if (rules.length) ports.changed()
      } catch (error) { console.warn('[AgentUsage] Monitor unavailable', error instanceof Error ? error.name : 'unknown') }
    })
  }
  wake = schedule
  const detach = watchAgentUsage(changed => { if (changed === db) schedule() })
  const timer = setInterval(schedule, 60_000)
  timer.unref()
  schedule()
  return () => {
    detach()
    if (pending) clearImmediate(pending)
    clearInterval(timer)
    if (wake === schedule) wake = undefined
  }
}
