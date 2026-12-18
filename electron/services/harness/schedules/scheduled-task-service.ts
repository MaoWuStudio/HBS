// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'

type Timing = { at: number; everyMs?: number; endAt?: number; maxRuns?: number; includeStart?: boolean; includeEnd?: boolean; daily?: { time: string; timeZone: string; weekdays?: number[] } }
export interface ScheduleDeliveryMeta { scheduledAt: number; deliveredAt: number; catchUp: boolean }
export interface ScheduledTask {
  version: 1; id: string; sessionId: string; requestKey: string; requestDigest: string; title: string; prompt: string; revision: number
  timing: Timing; nextRunAt: number; status: 'active' | 'paused' | 'delivered'; createdAt: number; updatedAt: number
  lastDelivery?: { scheduledAt: number; deliveredAt: number; requestId: string }
  retryAt?: number
  retryDelay?: number
  lastError?: string
}
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown, key: string) => { if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be nonempty text`); return value }
const timestamp = (value: unknown) => {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/u.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('at requires an ISO timestamp with a time-zone offset')
  return Date.parse(value)
}
function readDaily(daily: unknown): NonNullable<Timing['daily']> {
    if (!object(daily)) throw new Error('Invalid daily schedule')
    if (Object.keys(daily).some(key => daily[key] !== undefined && !['time', 'time_zone', 'weekdays'].includes(key))
      || typeof daily.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(daily.time)) throw new Error('daily.time must be HH:mm')
    const timeZone = text(daily.time_zone, 'time_zone')
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0)
    if (daily.weekdays != null && (!Array.isArray(daily.weekdays) || !daily.weekdays.length || daily.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7))) throw new Error('weekdays must contain ISO weekdays 1–7')
    return { time: daily.time, timeZone, ...(daily.weekdays ? { weekdays: [...new Set(daily.weekdays as number[])] } : {}) }
}
const intervalFields = ['end_at','max_runs','include_start','include_end']
const timingFields = ['at','every_ms','daily',...intervalFields]
function firstAt(rule: Timing) { return rule.at + (rule.includeStart === false ? rule.everyMs! : 0) }

export function intervalEnd(rule: Timing) {
  if (!rule.everyMs) return
  if (rule.maxRuns !== undefined) return firstAt(rule) + (rule.maxRuns-1)*rule.everyMs
  if (rule.endAt !== undefined) {
    const end = rule.endAt - (rule.includeEnd === false ? 1 : 0)
    return rule.at + Math.floor((end-rule.at)/rule.everyMs)*rule.everyMs
  }
}
function validateInterval(rule: Timing) {
  if (rule.includeStart !== undefined && typeof rule.includeStart !== 'boolean'
    || rule.includeEnd !== undefined && (typeof rule.includeEnd !== 'boolean' || rule.endAt === undefined)
    || rule.endAt !== undefined && (!Number.isSafeInteger(rule.endAt) || rule.maxRuns !== undefined)
    || rule.maxRuns !== undefined && (!Number.isSafeInteger(rule.maxRuns) || rule.maxRuns < 1)
    || !rule.everyMs && [rule.includeStart,rule.includeEnd,rule.endAt,rule.maxRuns].some(v => v !== undefined)) throw new Error('Invalid interval bounds')
  const last = intervalEnd(rule)
  if (!Number.isFinite(new Date(firstAt(rule)).getTime()) || last !== undefined && (last < firstAt(rule) || !Number.isFinite(new Date(last).getTime()))) {
    throw new Error('Interval has no valid occurrence')
  }
}
function timing(input: Record<string, unknown>, now: number): Timing {
  if (!input.every_ms && intervalFields.some(key => input[key] != null)) throw new Error('Interval bounds require every_ms')
  if (input.daily != null) {
    if (input.at != null || input.every_ms != null) throw new Error('daily cannot be combined with at/every_ms')
    const rule = readDaily(input.daily)
    return { at: nextDaily(rule, now - 1), daily: rule }
  }
  const at = timestamp(input.at)
  if (input.every_ms != null && (!Number.isSafeInteger(input.every_ms) || Number(input.every_ms) <= 0)) throw new Error('every_ms must be a positive safe integer')
  const rule: Timing = { at }
  if (input.every_ms != null) rule.everyMs = Number(input.every_ms)
  if (input.end_at != null) rule.endAt = timestamp(input.end_at)
  if (input.max_runs != null) {
    if (typeof input.max_runs !== 'number') throw new Error('Invalid max_runs')
    rule.maxRuns = input.max_runs
  }
  if (input.include_start != null) {
    if (typeof input.include_start !== 'boolean') throw new Error('Invalid include_start')
    rule.includeStart = input.include_start
  }
  if (input.include_end != null) {
    if (typeof input.include_end !== 'boolean') throw new Error('Invalid include_end')
    rule.includeEnd = input.include_end
  }
  validateInterval(rule)
  return rule
}
function dailyDate(rule: NonNullable<Timing['daily']>, at: number) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: rule.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}
function nextDaily(rule: NonNullable<Timing['daily']>, after: number, lastDate?: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: rule.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  for (let at = (Math.floor(after / 60_000) + 1) * 60_000; Number.isFinite(at); at += 60_000) {
    const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]))
    const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday!) + 1
    if (`${parts.hour}:${parts.minute}` === rule.time && (!rule.weekdays || rule.weekdays.includes(weekday))
      && (lastDate === undefined || dailyDate(rule, at) !== lastDate)) return at
  }
  throw new Error('Schedule date is outside the supported calendar')
}
function nextAfter(task: ScheduledTask, now: number): number | undefined {
  if (task.timing.daily) return nextDaily(task.timing.daily, now, dailyDate(task.timing.daily, task.nextRunAt))
  if (task.timing.everyMs) {
    const next = task.timing.at + (Math.floor((now - task.timing.at) / task.timing.everyMs) + 1) * task.timing.everyMs
    const last = intervalEnd(task.timing)
    return last !== undefined && next > last ? undefined : next
  }
  return undefined
}
function decode(raw: unknown): ScheduledTask {
  if (typeof raw !== 'string') throw new Error('schedule_storage_unsupported')
  const row: unknown = JSON.parse(raw)
  if (!object(row) || Object.keys(row).some(key => !['version', 'id', 'sessionId', 'requestKey', 'requestDigest', 'title', 'prompt', 'revision', 'timing', 'nextRunAt', 'status', 'createdAt', 'updatedAt', 'lastDelivery', 'lastError','retryAt','retryDelay'].includes(key))
    || row.version !== 1 || !['id', 'sessionId', 'requestKey', 'requestDigest', 'title', 'prompt'].every(key => typeof row[key] === 'string')
    || !['revision', 'nextRunAt', 'createdAt', 'updatedAt'].every(key => Number.isSafeInteger(row[key]))
    || !['active', 'paused', 'delivered'].includes(String(row.status)) || !object(row.timing) || !Number.isSafeInteger(row.timing.at)
    || Object.keys(row.timing).some(key => !['at', 'everyMs', 'daily','endAt','maxRuns','includeStart','includeEnd'].includes(key))
    || [row.retryAt,row.retryDelay].some(value => value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 0))
    || row.lastError !== undefined && typeof row.lastError !== 'string'
    || row.timing.everyMs !== undefined && (!Number.isSafeInteger(row.timing.everyMs) || Number(row.timing.everyMs) <= 0)) throw new Error('schedule_storage_unsupported')
  validateInterval(row.timing as Timing)
  if (row.timing.daily !== undefined) {
    if (!object(row.timing.daily)) throw new Error('schedule_storage_unsupported')
    if (row.timing.everyMs !== undefined || Object.keys(row.timing.daily).some(key => !['time', 'timeZone', 'weekdays'].includes(key))) throw new Error('schedule_storage_unsupported')
    readDaily({ time: row.timing.daily.time, time_zone: row.timing.daily.timeZone, ...(row.timing.daily.weekdays ? { weekdays: row.timing.daily.weekdays } : {}) })
  }
  if (row.lastDelivery !== undefined && (!object(row.lastDelivery)
    || Object.keys(row.lastDelivery).some(key => !['scheduledAt', 'deliveredAt', 'requestId'].includes(key))
    || !Number.isSafeInteger(row.lastDelivery.scheduledAt) || !Number.isSafeInteger(row.lastDelivery.deliveredAt) || typeof row.lastDelivery.requestId !== 'string')) throw new Error('schedule_storage_unsupported')
  return row as unknown as ScheduledTask
}

function decodeStoredTask(row: unknown): ScheduledTask {
  if (!object(row)) throw new Error('schedule_storage_unsupported')
  const task = decode(row.document_json)
  if (task.id !== row.id || task.sessionId !== row.session_id || task.requestKey !== row.request_key) throw new Error('schedule_storage_identity_changed')
  return task
}

/** Durable intent; the existing chat queue owns admission and actual execution. */
export class ScheduledTaskService {
  private timer?: ReturnType<typeof setTimeout>
  private disposeResume?: () => void
  private resumeTimer?: ReturnType<typeof setTimeout>
  private closed = false
  private ticking = false
  constructor(private readonly ports: { database: () => Database.Database; now?: () => number; isOnline?: () => boolean; wakeSettle?: { intervalMs?: number; maxMs?: number }; subscribeResume?: (callback: () => void) => () => void; afterResume?: () => void; deliver: (task: ScheduledTask, requestId: string, meta: ScheduleDeliveryMeta) => void; onError: (error: unknown) => void }) {
    for (const value of [ports.wakeSettle?.intervalMs,ports.wakeSettle?.maxMs]) if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error('Invalid wake settle interval')
    ports.database().exec('CREATE TABLE IF NOT EXISTS scheduled_tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, document_json TEXT NOT NULL)')
  }
  get settlingAfterResume() { return this.resumeTimer !== undefined }
  private now() { return this.ports.now?.() ?? Date.now() }
  private save(task: ScheduledTask) {
    this.ports.database().prepare('INSERT INTO scheduled_tasks (id, session_id, request_key, document_json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET document_json=excluded.document_json')
      .run(task.id, task.sessionId, task.requestKey, JSON.stringify(task))
  }
  list(sessionId?: string): ScheduledTask[] { return this.readTasks(sessionId) }
  get(sessionId: string, id: string): ScheduledTask | undefined {
    const row = this.ports.database().prepare('SELECT * FROM scheduled_tasks WHERE id=? AND session_id=?').get(id, sessionId)
    return row === undefined ? undefined : decodeStoredTask(row)
  }
  private readTasks(sessionId?: string, onInvalid?: (error: unknown) => void): ScheduledTask[] {
    const rows = sessionId === undefined ? this.ports.database().prepare('SELECT * FROM scheduled_tasks').all()
      : this.ports.database().prepare('SELECT * FROM scheduled_tasks WHERE session_id=?').all(sessionId)
    return rows.flatMap(row => {
      try {
        return [decodeStoredTask(row)]
      } catch (error) {
        // Background dispatch isolates unsupported rows; explicit scoped reads
        // still report the error and the original document is never rewritten.
        if (!onInvalid) throw error
        onInvalid(error)
        return []
      }
    })
  }
  create(sessionId: string, requestId: string, input: unknown): ScheduledTask {
    return this.createWithReceipt(sessionId, requestId, input).task
  }
  /** An owner grant can only be initialized together with a newly created task. */
  createWithReceipt(sessionId: string, requestId: string, input: unknown): { task: ScheduledTask; created: boolean } {
    if (this.closed || !object(input)) throw new Error('schedule_unavailable')
    if (Object.keys(input).some(key => input[key] !== undefined && !['title', 'prompt', ...timingFields].includes(key))) throw new Error('Unknown schedule field')
    const requestKey = createHash('sha256').update(JSON.stringify([sessionId, requestId])).digest('hex')
    const daily = object(input.daily) ? [input.daily.time, input.daily.time_zone, input.daily.weekdays ?? undefined] : (input.daily ?? undefined)
    const requestDigest = createHash('sha256').update(JSON.stringify([input.title, input.prompt, input.at ?? undefined, input.every_ms ?? undefined, daily,...intervalFields.map(key => input[key])])).digest('hex')
    const row = this.ports.database().prepare('SELECT * FROM scheduled_tasks WHERE request_key=? AND session_id=?').get(requestKey, sessionId)
    if (row !== undefined) {
      const old = decodeStoredTask(row)
      if (old.requestDigest !== requestDigest) throw new Error('schedule_request_changed')
      return { task: old, created: false }
    }
    const now = this.now(), rule = timing(input, now)
    const task: ScheduledTask = { version: 1, id: randomUUID(), sessionId, requestKey, requestDigest, title: text(input.title, 'title'), prompt: text(input.prompt, 'prompt'),
      timing: rule, nextRunAt: firstAt(rule), status: 'active', revision: 1, createdAt: now, updatedAt: now }
    this.save(task); this.arm(); return { task, created: true }
  }
  update(sessionId: string, input: unknown): ScheduledTask | { deleted: true; id: string } {
    if (this.closed || !object(input)) throw new Error('schedule_unavailable')
    if (Object.keys(input).some(key => input[key] !== undefined && !['id', 'expected_revision', 'action', 'title', 'prompt', ...timingFields].includes(key))) throw new Error('Unknown schedule field')
    const row = typeof input.id === 'string'
      ? this.ports.database().prepare('SELECT * FROM scheduled_tasks WHERE id=? AND session_id=?').get(input.id, sessionId)
      : undefined
    if (row === undefined) throw new Error('schedule_not_found')
    const old = decodeStoredTask(row)
    if (input.expected_revision !== old.revision) throw new Error('schedule_revision_changed')
    if (input.action === 'delete') { this.ports.database().prepare('DELETE FROM scheduled_tasks WHERE id=? AND session_id=?').run(old.id, sessionId); this.arm(); return { deleted: true, id: old.id } }
    if (input.action !== 'update' && input.action !== 'pause' && input.action !== 'resume') throw new Error('Unknown schedule action')
    const now = this.now()
    const rule = timingFields.some(key=>input[key]!=null) ? timing(input,now) : old.timing
    const changedTiming = rule.daily && old.timing.daily
      ? JSON.stringify(rule.daily)!==JSON.stringify(old.timing.daily)
      : JSON.stringify(rule)!==JSON.stringify(old.timing)
    if (!changedTiming) rule.at=old.timing.at
    const task: ScheduledTask = { ...old, revision: old.revision + 1, updatedAt: now,
      ...(input.title == null ? {} : { title: text(input.title, 'title') }), ...(input.prompt == null ? {} : { prompt: text(input.prompt, 'prompt') }),
      timing: rule, nextRunAt: changedTiming ? firstAt(rule) : old.nextRunAt,
      status: input.action === 'pause' ? 'paused' : input.action === 'resume' || changedTiming ? 'active' : old.status }
    delete task.retryAt
    delete task.retryDelay
    delete task.lastError
    this.save(task); this.arm(); return task
  }
  start() {
    this.disposeResume ??= this.ports.subscribeResume?.(() => {
      clearTimeout(this.timer)
      clearTimeout(this.resumeTimer)
      const interval = this.ports.wakeSettle?.intervalMs ?? 3000
      const max = this.ports.wakeSettle?.maxMs ?? 45_000
      let elapsed = 0, previousOnline = this.ports.isOnline?.() ?? true
      const probe = () => {
        const delay = Math.min(interval,max-elapsed)
        this.resumeTimer = setTimeout(() => {
          elapsed += delay
          const online = this.ports.isOnline?.() ?? true
          if (elapsed < max && !(online && previousOnline)) {
            previousOnline = online
            probe()
            return
          }
          this.resumeTimer = undefined
          this.tick()
          this.ports.afterResume?.()
        },delay)
        this.resumeTimer.unref?.()
      }
      probe()
    })
    this.arm()
  }
  private arm() {
    if (this.timer) clearTimeout(this.timer)
    if (this.closed || this.resumeTimer) return
    try {
      const next = this.readTasks(undefined, this.ports.onError).reduce((at, task) => task.status === 'active' ? Math.min(at, task.retryAt ?? task.nextRunAt) : at, Infinity)
      if (Number.isFinite(next)) {
        this.timer = setTimeout(() => { this.tick() }, Math.min(2_147_483_647, Math.max(0, next - this.now())))
        this.timer.unref?.()
      }
    } catch (error) { this.ports.onError(error) }
  }
  tick(): void {
    if (this.closed || this.ticking || this.resumeTimer) return
    this.ticking = true
    try {
      const now = this.now()
      for (const task of this.readTasks(undefined, this.ports.onError).filter(task => task.status === 'active' && (task.retryAt ?? task.nextRunAt) <= now)) {
        const requestId = `schedule:${task.id}:${task.nextRunAt}`
        // Delivery callbacks can synchronously change this schedule or another due row.
        const current = () => this.get(task.sessionId, task.id)?.revision === task.revision
        try {
          if (!current()) continue
          // Deterministic queue identity makes a crash before save safe to replay.
          this.ports.deliver(task, requestId, {scheduledAt:task.nextRunAt, deliveredAt:now, catchUp:now-task.nextRunAt > 300_000})
          if (!current()) continue
          const next = nextAfter(task, now)
          this.save({ ...task, retryAt:undefined, retryDelay:undefined, lastError:undefined, revision: task.revision + 1, updatedAt: now, status: next === undefined ? 'delivered' : 'active',
            nextRunAt: next ?? task.nextRunAt, lastDelivery: { scheduledAt: task.nextRunAt, deliveredAt: now, requestId } })
        } catch (error) {
          if (!current()) continue
          const permanent = /^(?:agent_task_session_unavailable|session unavailable|schedule_not_found|schedule_invalid_configuration|Schedule date is outside the supported calendar)$/u.test(error instanceof Error ? error.message : '')
          const retryDelay = Math.min((task.retryDelay ?? 2500)*2, 300_000)
          this.save({ ...task, status: permanent ? 'paused' : 'active', revision: task.revision+1, updatedAt:now,
            retryDelay:permanent ? undefined : retryDelay, retryAt:permanent ? undefined : now+retryDelay, lastError:String(error) })
          this.ports.onError(error)
        }
      }
    } catch (error) { this.ports.onError(error) }
    finally { this.ticking = false; this.arm() }
  }
  shutdown() { this.closed = true; this.disposeResume?.(); clearTimeout(this.resumeTimer); if (this.timer) clearTimeout(this.timer) }
}
let current: ScheduledTaskService | undefined
export function installScheduledTaskService(ports: ConstructorParameters<typeof ScheduledTaskService>[0], beforeStart?: () => void) {
  current?.shutdown()
  current = new ScheduledTaskService(ports)
  beforeStart?.()
  current.start()
  return current
}
export function currentScheduledTaskService() { return current }
