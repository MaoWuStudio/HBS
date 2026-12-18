// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { personalEvents, type PersonalPolicy, type PersonalReceipt } from '@shared/commands/personalAutomation'
import { personalAssetId } from '@shared/commands/personalCommands'
import { digest } from './background-store'
import { ensure } from './capability-contract'
import { field } from './background-manifest'

export type CommandOwner = { id: string; workspacePath: string | null }
export const personalKey = ({ id, workspacePath }: CommandOwner) => digest([workspacePath, id])
export const personalPrefix = 'personal-command:'

export function parsePolicy(raw: unknown): PersonalPolicy {
  ensure(
    isJsonObject(raw) &&
      Object.keys(raw).every((k) => ['option', 'localOnly', 'objectId', 'event', 'schedule', 'data'].includes(k)),
  )
  const value: PersonalPolicy = {}
  if (raw.option !== undefined) value.option = field(raw.option)
  if (raw.objectId !== undefined) value.objectId = field(raw.objectId)
  if (raw.localOnly !== undefined) {
    ensure(typeof raw.localOnly === 'boolean')
    value.localOnly = raw.localOnly
  }
  if (raw.event !== undefined) {
    const event = personalEvents.find((e) => e === raw.event)
    ensure(event)
    value.event = event
  }
  if (raw.data !== undefined) {
    ensure(typeof raw.data === 'string')
    value.data = raw.data
  }
  if (raw.schedule !== undefined) {
    const s = raw.schedule
    ensure(isJsonObject(s))
    if (isJsonObject(s.daily)) {
      ensure(Object.keys(s).length === 1 && Object.keys(s.daily).length === 2)
      value.schedule = { daily: { time: field(s.daily.time), time_zone: field(s.daily.time_zone) } }
    } else {
      ensure(Object.keys(s).every((k) => k === 'at' || k === 'every_ms'))
      value.schedule = { at: field(s.at) }
      if (s.every_ms !== undefined) {
        ensure(typeof s.every_ms === 'number' && Number.isSafeInteger(s.every_ms) && s.every_ms > 0)
        value.schedule.every_ms = s.every_ms
      }
    }
  }
  return value
}

export interface Binding extends CommandOwner {
  nonce: string
  semantics: string
  target: string
  policy: PersonalPolicy
  installations: string[]
  grant?: string
  schedule?: string
  suspended?: string
}

function parseBinding(key: string, document: unknown): Binding {
  const p: unknown = JSON.parse(field(document))
  ensure(isJsonObject(p) && (typeof p.workspacePath === 'string' || p.workspacePath === null))
  const owner = { id: personalAssetId(p.id), workspacePath: p.workspacePath }
  ensure(personalKey(owner) === key && Array.isArray(p.installations))
  return {
    ...owner,
    policy: parsePolicy(p.policy),
    installations: p.installations.map(field),
    nonce: field(p.nonce),
    semantics: field(p.semantics),
    target: field(p.target),
    ...(p.schedule !== undefined && { schedule: field(p.schedule) }),
    ...(p.grant !== undefined && { grant: field(p.grant) }),
    ...(p.suspended !== undefined && { suspended: field(p.suspended) }),
  }
}

export interface Attempt extends PersonalReceipt {
  key: string
  nonce: string
  request: string
  fingerprint: string
}
function parseAttempt(row: unknown): Attempt {
  ensure(isJsonObject(row))
  const value: unknown = JSON.parse(field(row.document))
  ensure(
    isJsonObject(value) &&
      value.key === field(row.owner) &&
      value.id === field(row.id) &&
      value.request === field(row.request) &&
      value.nonce === field(row.nonce) &&
      Number.isSafeInteger(value.startedAt) &&
      typeof value.fingerprint === 'string' &&
      ['manual', 'trial', 'event', 'schedule'].includes(field(value.trigger)) &&
      ['queued', 'running', 'ready', 'submitted', 'cancelled', 'failed', 'unknown'].includes(field(value.status)) &&
      (value.reason === undefined || typeof value.reason === 'string'),
  )
  return value as unknown as Attempt
}

function isolate<T>(read: () => T) {
  try {
    return [read()]
  } catch {
    console.warn('[Personal commands] 无法读取的执行记录已保留。')
    return []
  }
}

export function publicReceipt({ id, trigger, startedAt, status, reason, value }: Attempt): PersonalReceipt {
  return { id, trigger, startedAt, status, reason, value }
}

/** The scheduler acknowledges queue admission. Execution and its receipt are separate.
 * A crashed in-flight call cannot safely be inferred to be unsubmitted. */
export class PersonalStore {
  readonly interrupted = new Set<string>()
  readonly active = new Map<string, { key: string; stop: AbortController }>()
  constructor(readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS personal_bindings(owner TEXT PRIMARY KEY,document TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS personal_attempts(id TEXT PRIMARY KEY,owner TEXT NOT NULL,nonce TEXT NOT NULL,
        request TEXT NOT NULL, document TEXT NOT NULL, UNIQUE(owner,request))`)
    for (const item of this.unsettled()) {
      if (item.status === 'running') {
        this.settle(item, 'unknown', '上次执行中断，请核对结果后再决定是否重新运行')
        this.interrupted.add(item.nonce)
      }
    }
  }
  bindings() {
    return this.db
      .prepare('SELECT owner,document FROM personal_bindings')
      .all()
      .flatMap((row) =>
        isolate(() => {
          ensure(isJsonObject(row))
          return parseBinding(field(row.owner), row.document)
        }),
      )
  }
  get(key: string) {
    const d = this.db.prepare('SELECT document FROM personal_bindings WHERE owner=?').pluck().get(key)
    return d === undefined ? undefined : parseBinding(key, d)
  }
  put(key: string, binding?: Binding) {
    if (binding)
      this.db.prepare('INSERT OR REPLACE INTO personal_bindings VALUES(?,?)').run(key, JSON.stringify(binding))
    else this.db.prepare('DELETE FROM personal_bindings WHERE owner=?').run(key)
  }
  withdraw(key: string) {
    for (const entry of this.active.values()) if (entry.key === key) entry.stop.abort()
    for (const a of this.unsettled(key))
      this.settle(a, a.status === 'running' ? 'unknown' : 'cancelled', '绑定或授权已变化')
  }
  claim(key: string, nonce: string, request: string, trigger: Attempt['trigger'], input: string) {
    const fingerprint = digest([nonce, trigger, input])
    const entry: Attempt = {
      key,
      nonce,
      request,
      trigger,
      fingerprint,
      id: randomUUID(),
      startedAt: Date.now(),
      status: 'queued',
    }
    if (
      this.db
        .prepare('INSERT OR IGNORE INTO personal_attempts VALUES(?,?,?,?,?)')
        .run(entry.id, key, nonce, request, JSON.stringify(entry)).changes
    )
      return { created: true, entry }
    const existing = parseAttempt(
      this.db.prepare('SELECT * FROM personal_attempts WHERE owner=? AND request=?').get(key, request),
    )
    ensure(existing.fingerprint === fingerprint, 'request_conflict')
    return { created: false, entry: existing }
  }
  getAttempt(id: string) {
    return parseAttempt(this.db.prepare('SELECT * FROM personal_attempts WHERE id=?').get(id))
  }
  start(entry: Attempt) {
    ensure(this.getAttempt(entry.id).status === 'queued', 'command_cancelled')
    this.write({ ...entry, status: 'running' })
  }
  settle(entry: Attempt, status: Attempt['status'], reason?: string, value?: unknown) {
    if (['running', 'queued'].includes(this.getAttempt(entry.id).status))
      this.write({ ...entry, status, reason, value })
  }
  private write(a: Attempt) {
    this.db.prepare('UPDATE personal_attempts SET document=? WHERE id=?').run(JSON.stringify(a), a.id)
  }
  receipts(key: string, nonce: string) {
    return this.db
      .prepare('SELECT * FROM personal_attempts WHERE owner=? AND nonce=? ORDER BY rowid DESC')
      .all(key, nonce)
      .flatMap((row) => isolate(() => publicReceipt(parseAttempt(row))))
  }
  unsettled(key?: string) {
    return this.db
      .prepare(
        `SELECT * FROM personal_attempts WHERE (? IS NULL OR owner=?) AND
      CASE WHEN json_valid(document) THEN json_extract(document,'$.status') END IN ('running','queued')`,
      )
      .all(key ?? null, key ?? null)
      .flatMap((row) => isolate(() => parseAttempt(row)))
  }
}
