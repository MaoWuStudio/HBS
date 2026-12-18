// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  HbsFollowUpDelivery,
  HbsFollowUpEvent,
  HbsFollowUpMatter,
  HbsFollowUpPolicy,
} from '@hongbaoshu/frontend-api/plugin'
import { record, required, scheduleZone } from './secretary-validation'
import type { readCalendarInstance } from '../connections/calendar-drive'

export type Meeting = Awaited<ReturnType<typeof readCalendarInstance>>
export type Matter = HbsFollowUpMatter & {
  workspacePath?: string | null
  binding?: {
    account: string
    instance: string
    revision: string
    modified?: number
    location?: string
    seen: string[]
  }
  resumeStatus?: 'active' | 'waiting_user' | 'waiting_external'
  plans?: Partial<Record<'deadline' | 'meeting', { at: number; task: string }>>
}
export type Notice = HbsFollowUpEvent & {
  expires?: number
  usageId?: string
  account?: string
  mailOwner?: string
  messageId?: string
  reportId?: string
  callId?: string
  revision?: number
  deferred?: number
  topic?: string
  digest?: number
}
export const inactive = (m: Matter) => ['completed', 'cancelled', 'paused'].includes(m.status)
export const identity = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
export function zone(value: unknown) {
  const name = required(value)
  new Intl.DateTimeFormat('en', { timeZone: name })
  return name
}
export function delivery(value: unknown): HbsFollowUpDelivery {
  if (value === 'message' || value === 'call' || value === 'digest' || value === 'record') return value
  throw new Error('请选择有效的通知方式。')
}
export function instant(value: unknown) {
  if (typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/iu.test(value)) value = Date.parse(value)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime()))
    throw new Error('请指定带时区的有效时间。')
  return value
}
export function meetingStart(calendar: NonNullable<Matter['calendar']>) {
  if (calendar.start.includes('T')) return instant(calendar.start)
  // Calendar dates have no offset. Resolve midnight in the event owner's zone.
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: calendar.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  })
  const midnight = Date.parse(calendar.start + 'T00:00:00Z')
  let at = midnight
  for (let i = 0; i < 3; i++) {
    const seen = Date.parse(format.format(at).replace(' ', 'T') + ':00Z')
    if (seen === midnight) return at
    at += midnight - seen
  }
  throw new Error('该日期的本地午夜无效，请指定具体时间。')
}
export function nextDigest(policy: HbsFollowUpPolicy, after: number) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: policy.timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  })
  let time = (Math.floor(after / 60000) + 1) * 60000
  while (fmt.format(time) !== policy.digestTime) time += 60000
  return time
}
function decode(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return
  try {
    const item: unknown = JSON.parse(value)
    if (record(item)) return item
  } catch {
    /* Unknown rows remain intact. */
  }
}
function readMatter(value: unknown): Matter | undefined {
  const m = decode(value)
  if (
    !m ||
    !Number.isSafeInteger(m.version) ||
    !['active', 'waiting_user', 'waiting_external', 'completed', 'cancelled', 'paused'].includes(String(m.status)) ||
    !['id', 'title', 'goal', 'progress', 'next', 'finishWhen', 'timeZone'].every((key) => typeof m[key] === 'string') ||
    ![m.sessionIds, m.routineIds].every((items) => Array.isArray(items) && items.every((id) => typeof id === 'string'))
  )
    return
  if (
    m.binding &&
    (!record(m.binding) ||
      !Array.isArray(m.binding.seen) ||
      typeof m.binding.instance !== 'string' ||
      typeof m.binding.account !== 'string')
  )
    return
  if (
    m.calendar &&
    (!record(m.calendar) || typeof m.calendar.start !== 'string' || typeof m.calendar.title !== 'string')
  )
    return
  if (
    m.plans !== undefined &&
    (!record(m.plans) ||
      Object.entries(m.plans).some(
        ([key, p]) =>
          !['deadline', 'meeting'].includes(key) ||
          !record(p) ||
          typeof p.task !== 'string' ||
          !Number.isSafeInteger(p.at),
      ))
  )
    return
  if (m.delivery !== undefined && !['message', 'digest', 'call', 'record'].includes(String(m.delivery))) return
  if (m.dueAt !== undefined && !Number.isSafeInteger(m.dueAt)) return
  if (m.binding && (!m.calendar || typeof m.binding !== 'object')) return
  if (!Number.isSafeInteger(m.createdAt) || !Number.isSafeInteger(m.updatedAt)) return
  return m as typeof m & Matter
}
function readNotice(value: unknown): Notice | undefined {
  const e = decode(value)
  if (
    !e ||
    !['calendar', 'reminder', 'handoff', 'usage', 'chat', 'routine', 'user', 'mail', 'discovery'].includes(
      String(e.source),
    ) ||
    !['recorded', 'pending', 'sent', 'ignored', 'expired'].includes(String(e.state))
  )
    return
  if (
    ['account', 'mailOwner', 'usageId', 'matterId', 'sessionId', 'messageId', 'reportId', 'topic', 'label'].some(
      (k) => e[k] !== undefined && typeof e[k] !== 'string',
    )
  )
    return
  if (['revision', 'expires', 'deferred', 'dueAt'].some((k) => e[k] !== undefined && !Number.isSafeInteger(e[k])))
    return
  if (
    typeof e.id === 'string' &&
    typeof e.body === 'string' &&
    typeof e.title === 'string' &&
    Array.isArray(e.matterIds) &&
    e.matterIds.every((id) => typeof id === 'string') &&
    typeof e.at === 'number'
  )
    return e as typeof e & Notice
}

export class FollowUpRecords {
  constructor(
    readonly db: Database.Database,
    readonly owner: string,
  ) {
    required(owner)
    db.exec(`
      CREATE TABLE IF NOT EXISTS secretary_matters(owner TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS secretary_follow_events(owner TEXT,id TEXT,data TEXT NOT NULL, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS secretary_follow_receipts(owner TEXT, token TEXT, target TEXT, PRIMARY KEY(owner,token));
      CREATE TABLE IF NOT EXISTS secretary_follow_policy(owner TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secretary_follow_plans(owner TEXT, task TEXT PRIMARY KEY, matter TEXT, kind TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS secretary_follow_work(owner TEXT, request TEXT, matter TEXT, version INTEGER, session TEXT, PRIMARY KEY(owner,request));
      CREATE TABLE IF NOT EXISTS secretary_follow_mail(owner TEXT, request TEXT, account TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(owner,request));
      CREATE TABLE IF NOT EXISTS secretary_follow_mutes(owner TEXT, topic TEXT, PRIMARY KEY(owner,topic));
      CREATE INDEX IF NOT EXISTS secretary_follow_pending ON secretary_follow_events(owner,json_extract(data,'$.state')) WHERE json_valid(data);
    `)
  }
  needsPolling() {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM secretary_follow_events WHERE owner=? AND json_valid(data) AND json_extract(data,'$.state')='pending'
      UNION ALL SELECT 1 FROM secretary_matters WHERE owner=? AND json_valid(data) AND json_extract(data,'$.status') IN ('active','waiting_user','waiting_external')
        AND json_type(data,'$.binding')='object' AND json_extract(data,'$.calendar.state') IN ('unavailable','verified') LIMIT 1`,
        )
        .get(this.owner, this.owner),
    )
  }
  find(id: string) {
    const item = readMatter(
      this.db.prepare('SELECT data FROM secretary_matters WHERE owner=? AND id=?').pluck().get(this.owner, id),
    )
    return item?.id === id ? item : undefined
  }
  all() {
    return this.db
      .prepare('SELECT data FROM secretary_matters WHERE owner=? ORDER BY rowid DESC')
      .pluck()
      .all(this.owner)
      .flatMap((row) => readMatter(row) ?? [])
  }
  save(m: Matter) {
    this.db.prepare('INSERT OR REPLACE INTO secretary_matters VALUES(?,?,?)').run(this.owner, m.id, JSON.stringify(m))
  }
  events(pending = false) {
    const where = pending ? " AND json_valid(data) AND json_extract(data,'$.state')='pending'" : ''
    return this.db
      .prepare('SELECT data FROM secretary_follow_events WHERE owner=?' + where + ' ORDER BY rowid DESC')
      .pluck()
      .all(this.owner)
      .flatMap((row) => readNotice(row) ?? [])
  }
  event(id: string) {
    const item = readNotice(
      this.db.prepare('SELECT data FROM secretary_follow_events WHERE owner=? AND id=?').pluck().get(this.owner, id),
    )
    return item?.id === id ? item : undefined
  }
  saveEvent(item: Notice) {
    this.db
      .prepare('INSERT OR REPLACE INTO secretary_follow_events VALUES(?,?,?)')
      .run(this.owner, item.id, JSON.stringify(item))
  }
  receipt(key: string) {
    const id = this.db
      .prepare('SELECT target FROM secretary_follow_receipts WHERE owner=? AND token=?')
      .pluck()
      .get(this.owner, identity(key))
    return typeof id === 'string' ? id : undefined
  }
  remember(key: string, id: string) {
    this.db.prepare('INSERT OR IGNORE INTO secretary_follow_receipts VALUES(?,?,?)').run(this.owner, identity(key), id)
  }
  policy(): HbsFollowUpPolicy {
    const data = decode(
      this.db.prepare('SELECT data FROM secretary_follow_policy WHERE owner=?').pluck().get(this.owner),
    )
    if (data && typeof data.digestTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(data.digestTime)) {
      return { delivery: delivery(data.delivery), ...scheduleZone(data), digestTime: data.digestTime }
    }
    return { delivery: 'message', digestTime: '09:00', ...scheduleZone({ timeZoneMode: 'system' }) }
  }
  muted(topic?: string) {
    return Boolean(
      topic && this.db.prepare('SELECT 1 FROM secretary_follow_mutes WHERE owner=? AND topic=?').get(this.owner, topic),
    )
  }
  record(input: Pick<Notice, 'title' | 'body' | 'source'> & Partial<Notice>, now: number, key?: string) {
    const existing = key && this.receipt('event:' + key)
    if (existing) return this.event(existing)
    const item: Notice = {
      id: randomUUID(),
      at: now,
      state: 'pending',
      matterIds: input.matterId ? [input.matterId] : [],
      ...input,
    }
    this.saveEvent(item)
    if (key) this.remember('event:' + key, item.id)
    return item
  }
  forget(m: Matter) {
    for (const e of this.events()) {
      if (!e.matterIds.includes(m.id)) continue
      e.matterIds = e.matterIds.filter((id) => id !== m.id)
      if (e.matterId === m.id || (!e.matterIds.length && e.source === 'user')) {
        this.db.prepare('DELETE FROM secretary_follow_events WHERE owner=? AND id=?').run(this.owner, e.id)
      } else this.saveEvent(e)
    }
    this.db.prepare('DELETE FROM secretary_matters WHERE owner=? AND id=?').run(this.owner, m.id)
    // Keep only a hashed key to suppress delayed work, not the original session or matter.
    this.db
      .prepare("UPDATE secretary_follow_work SET session='',matter='' WHERE owner=? AND matter=?")
      .run(this.owner, m.id)
    this.db.prepare("UPDATE secretary_follow_receipts SET target='-' WHERE owner=? AND target=?").run(this.owner, m.id)
  }
}
