// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { HbsFollowUpEvent, HbsFollowUpMatter, HbsFollowUpSnapshot } from '@hongbaoshu/frontend-api/plugin'
import { FollowUpDelivery, type DeliveryPorts } from './follow-up-delivery'
import {
  FollowUpRecords,
  delivery,
  identity,
  inactive,
  instant,
  localZone,
  meetingStart,
  zone,
  type Matter,
  type Meeting,
  type Notice,
} from './follow-up-records'
import { required, record, scheduleZone } from './secretary-validation'

interface Ports extends DeliveryPorts {
  instance?(id: string): Promise<Meeting>
  plan?(key: string, at: number): string
  unplan?(task: string): void
  routine?(id: string): boolean
  forget?(id: string): void
  muteUsage?(id: string, muted: boolean): boolean
}
type Data = Record<string, unknown>
const distinct = (ids: string[], id: string) => (ids.includes(id) ? ids : [...ids, id])
function edit(m: Matter, input: Data) {
  if (input.title !== undefined) m.title = required(input.title)
  if (input.timeZone !== undefined) m.timeZone = zone(input.timeZone)
  for (const key of ['goal', 'next', 'finishWhen', 'progress'] as const) {
    const value = input[key]
    if (value !== undefined) {
      if (typeof value !== 'string') throw new Error('事项内容必须是文本。')
      m[key] = value.trim()
    }
  }
  if (input.status !== undefined) {
    if (input.status !== 'active' && input.status !== 'waiting_user' && input.status !== 'waiting_external')
      throw new Error('无效的事项状态。')
    if (m.status === 'paused') m.resumeStatus = input.status
    else m.status = input.status
  }
  if (input.delivery !== undefined) m.delivery = input.delivery === null ? undefined : delivery(input.delivery)
  if (input.dueAt !== undefined) m.dueAt = input.dueAt === null ? undefined : instant(input.dueAt)
  if (input.minutesBefore !== undefined) {
    if (!m.calendar) throw new Error('请先绑定日程实例。')
    if (input.minutesBefore === null) delete m.calendar.minutesBefore
    else {
      if (
        typeof input.minutesBefore !== 'number' ||
        !Number.isSafeInteger(input.minutesBefore) ||
        input.minutesBefore < 0
      )
        throw new Error('提前分钟数无效。')
      m.calendar.minutesBefore = input.minutesBefore
    }
  }
}
function eventView(e: Notice): HbsFollowUpEvent {
  const {
    mailOwner: _mail,
    account: _account,
    revision: _revision,
    topic: _topic,
    messageId: _message,
    usageId: _usage,
    expires: _expires,
    callId: _call,
    reportId: _report,
    deferred: _deferred,
    digest: _digest,
    ...view
  } = e
  return view
}
function matterView(m: Matter): HbsFollowUpMatter {
  const { binding: _binding, plans: _plans, resumeStatus: _resume, workspacePath: _workspace, ...view } = m
  return view
}
function timeText(c: NonNullable<Matter['calendar']>) {
  return c.start.includes('T')
    ? new Date(c.start).toLocaleString('zh-CN', { timeZone: c.timeZone, hour12: false }) + ' ' + c.timeZone
    : c.start
}
export class FollowUpService {
  readonly rows: FollowUpRecords
  readonly outbox: FollowUpDelivery
  private checking = new Map<string, Promise<void>>()
  constructor(
    private readonly db: Database.Database,
    private readonly ports: Ports,
  ) {
    this.rows = new FollowUpRecords(db, ports.owner())
    this.outbox = new FollowUpDelivery(this.rows, ports)
  }
  private current() {
    if (!this.db.open || this.rows.owner !== this.ports.owner()) throw new Error('秘书安装身份变化。')
  }
  private now() {
    return this.ports.now?.() ?? Date.now()
  }
  private read(id: unknown, version?: unknown) {
    const m = this.rows.find(required(id))
    if (!m) throw new Error('事项已不存在。')
    if (version !== undefined && m.version !== version) throw new Error('事项已变化，请先查看最新安排。')
    return m
  }
  private publicEvent(e: Notice): HbsFollowUpEvent {
    const item = eventView(e)
    if (e.matterId) item.muted = this.rows.find(e.matterId)?.muted
    else if (e.topic) item.muted = this.rows.muted(e.topic)
    if (
      (e.mailOwner && e.mailOwner !== this.ports.mailOwner?.()) ||
      (e.account && e.account !== this.ports.account?.()) ||
      (e.sessionId && !this.ports.visible?.(e.sessionId, e.messageId)) ||
      (e.usageId && !this.ports.usageAvailable?.(e.usageId))
    ) {
      delete item.label
      delete item.sessionId
      item.body = '原始资料已不可用或读取权限发生变化。'
    }
    return item
  }
  snapshot(): HbsFollowUpSnapshot {
    this.current()
    return {
      matters: this.rows.all().map((m) => matterView(m)),
      events: this.rows.events().map((e) => this.publicEvent(e)),
      policy: { ...this.rows.policy(), quietHours: this.ports.quiet?.() },
    }
  }
  private syncPlans(m: Matter) {
    const plans = (m.plans ??= {})
    for (const kind of ['deadline', 'meeting'] as const) {
      const c = m.calendar
      const at = inactive(m)
        ? undefined
        : kind === 'deadline'
          ? m.dueAt
          : c?.state === 'verified' && c.minutesBefore !== undefined
            ? meetingStart(c) - c.minutesBefore * 60000
            : undefined
      const prior = plans[kind]
      if (prior && prior.at === at) continue
      if (prior) {
        this.ports.unplan?.(prior.task)
        this.db.prepare('DELETE FROM secretary_follow_plans WHERE task=? AND owner=?').run(prior.task, this.rows.owner)
        delete plans[kind]
      }
      if (at === undefined || !this.ports.plan) continue
      const key = identity(m.id, kind, at)
      if (this.rows.receipt('event:reminder:' + key)) continue
      const task = this.ports.plan(key, instant(at))
      this.db
        .prepare('INSERT OR REPLACE INTO secretary_follow_plans VALUES(?,?,?,?,?)')
        .run(this.rows.owner, task, m.id, kind, at)
      plans[kind] = { at, task }
    }
  }
  private save(m: Matter, revise: boolean) {
    if (revise) m.version++
    m.updatedAt = this.now()
    this.syncPlans(m)
    this.rows.save(m)
    for (const e of this.rows.events(true)) {
      if (e.matterId !== m.id || e.revision === m.version) continue
      const retain = !inactive(m) && e.source === 'reminder' && e.topic === 'deadline' && e.at === m.dueAt
      if (retain) this.rows.saveEvent({ ...e, revision: m.version, body: m.title + '，' + (m.next || m.goal) })
      else this.rows.saveEvent({ ...e, state: 'expired', reason: '安排已变化' })
    }
  }
  private attach(m: Matter, input: Data) {
    if (input.eventId !== undefined) {
      const e = this.rows.event(required(input.eventId))
      if (!e) throw new Error('来源已不可用。')
      this.rows.saveEvent({ ...e, matterIds: distinct(e.matterIds, m.id) })
    }
    if (input.routineId !== undefined) {
      const id = required(input.routineId)
      if (!this.ports.routine?.(id)) throw new Error('原例程不可用。')
      m.routineIds = distinct(m.routineIds, id)
    }
  }
  private newMatter(input: Data, sessionId?: string) {
    const now = this.now()
    const m: Matter = {
      id: randomUUID(),
      version: 1,
      status: 'active',
      title: required(input.title),
      goal: required(input.title),
      next: '',
      progress: '',
      finishWhen: '',
      createdAt: now,
      updatedAt: now,
      sessionIds: sessionId ? [sessionId] : [],
      routineIds: [],
      timeZone: localZone(),
    }
    return m
  }
  private write(input: Data, sessionId?: string) {
    const create = input.action === 'create'
    if (!create && !Number.isSafeInteger(input.version)) throw new Error('请先查询事项版本。')
    const m = create ? this.newMatter(input, sessionId) : this.read(input.id, input.version)
    if (input.action === 'forget') {
      m.status = 'cancelled'
      this.syncPlans(m)
      this.ports.forget?.(m.id)
      this.rows.forget(m)
      return m.id
    }
    if (m.status === 'cancelled' || m.status === 'completed') throw new Error('事项已结束。')
    let revise = !create
    switch (input.action) {
      case 'create':
      case 'update':
      case 'associate': {
        if (input.calendarId === null) {
          delete m.calendar
          delete m.binding
        } else if (input.calendarId !== undefined) {
          const account = this.ports.account?.()
          if (!account && m.binding) throw new Error('无法确认新日程。原日程安排仍保留。')
          if (account) m.binding = { instance: required(input.calendarId), revision: '', account, seen: [] }
          m.calendar = {
            title: '待核查的会议',
            start: '',
            end: '',
            timeZone: m.timeZone,
            state: 'unavailable',
            reason: account ? '等待首次核查' : '尚未连接可读的日历，未开始监控。授权后请重新指定日程。',
          }
        }
        this.attach(m, input)
        edit(m, input)
        if (!create && (m.dueAt !== this.rows.find(m.id)?.dueAt || input.calendarId !== undefined)) delete m.snoozeUntil
        break
      }
      case 'pause':
        if (m.status === 'paused') return m.id
        m.resumeStatus = m.status
        m.status = 'paused'
        break
      case 'resume':
        if (m.status !== 'paused') throw new Error('事项未暂停。')
        m.status = m.resumeStatus ?? 'active'
        if (m.calendar?.state === 'verified') m.calendar.state = 'unavailable'
        break
      case 'complete':
        m.status = 'completed'
        break
      case 'cancel':
      case 'stop':
        m.status = 'cancelled'
        break
      case 'mute':
      case 'unmute':
        m.muted = input.action === 'mute'
        revise = false
        break
      case 'snooze':
        m.snoozeUntil = instant(input.until)
        revise = false
        break
      default:
        throw new Error('未知事项操作。')
    }
    this.save(m, revise)
    if (!create && revise)
      this.rows.record(
        {
          source: 'user',
          title: m.title,
          body:
            (
              {
                pause: '跟进已暂停',
                resume: '已恢复跟进',
                complete: '已完成',
                cancel: '已取消',
                stop: '已取消',
                associate: '已关联资料',
              } as Record<string, string>
            )[String(input.action)] ?? '已修改安排。' + [m.progress, m.next].filter(Boolean).join(' '),
          matterId: m.id,
          state: 'recorded',
        },
        this.now(),
      )
    return m.id
  }
  private feedback(input: Data) {
    const e = this.rows.event(required(input.eventId))
    if (!e) throw new Error('这条动态已失效。')
    if (input.action === 'ignore') e.state = 'ignored'
    else if (input.action === 'snooze') {
      const until = instant(input.until)
      if (until <= this.now()) throw new Error('请选择稍后的时间。')
      if (e.state === 'sent') {
        const copy = {
          ...e,
          id: randomUUID(),
          reportId: undefined,
          callId: undefined,
          callState: undefined,
          deferred: until,
          state: 'pending' as const,
        }
        this.rows.saveEvent(copy)
        return
      }
      e.deferred = until
      e.state = 'pending'
    } else {
      const muted = input.action === 'mute'
      if (e.usageId) {
        if (!this.ports.muteUsage?.(e.usageId, muted)) throw new Error('规则已不可用。')
      } else if (e.matterId) {
        const m = this.read(e.matterId)
        m.muted = muted
        this.rows.save(m)
      } else if (e.topic) {
        if (muted)
          this.db.prepare('INSERT OR IGNORE INTO secretary_follow_mutes VALUES(?,?)').run(this.rows.owner, e.topic)
        else
          this.db.prepare('DELETE FROM secretary_follow_mutes WHERE owner=? AND topic=?').run(this.rows.owner, e.topic)
      } else throw new Error('请在来源设置中管理此类通知。')
      e.muted = muted
    }
    this.rows.saveEvent(e)
  }
  private open(input: Data) {
    const e = input.eventId ? this.rows.event(required(input.eventId)) : undefined
    if (input.eventId && !e) throw new Error('原始动态已失效。')
    if (e?.state === 'expired' && !e.sessionId && ['chat', 'discovery', 'handoff'].includes(e.source))
      throw new Error('原会话已删除。')
    if (e?.usageId && this.ports.usageAvailable?.(e.usageId)) return { usageId: e.usageId }
    if (e?.mailOwner && e.mailOwner !== this.ports.mailOwner?.()) throw new Error('原邮箱账号不可用。')
    if (e?.source === 'mail') return {}
    if (e?.account && e.account !== this.ports.account?.()) throw new Error('原日历账号不可用。')
    if (e && !e.matterId && !e.sessionId && !e.usageId && e.matterIds.length !== 1) return {}
    const sessionId = e?.sessionId ?? input.sessionId
    if (
      typeof sessionId === 'string' &&
      (e?.sessionId || this.read(input.id).sessionIds.includes(sessionId)) &&
      this.ports.visible?.(sessionId, e?.messageId)
    )
      return { sessionId, messageId: e?.messageId }
    if (sessionId || e?.usageId) throw new Error('原始资料已删除或无权访问。')
    return { matterId: this.read(e ? (e.matterId ?? e.matterIds[0]) : input.id).id }
  }
  async request(raw: unknown, sessionId?: string, assertCurrent?: () => void): Promise<HbsFollowUpSnapshot> {
    this.current()
    if (!record(raw)) throw new Error('无效的事项请求。')
    if (raw.action === 'list') return this.snapshot()
    if (raw.action === 'open') return { ...this.snapshot(), opened: this.open(raw) }
    let target: string | undefined
    const key = raw.requestId !== undefined ? 'action:' + required(raw.requestId) : undefined
    if (raw.action === 'check') {
      const m = this.read(raw.id, raw.version)
      await this.check(m.id, assertCurrent)
    } else
      this.db.transaction(() => {
        if (key && this.rows.receipt(key)) {
          target = this.rows.receipt(key)
          return
        }
        if (raw.action === 'policy') {
          const prior = this.rows.policy()
          const digestTime = required(raw.digestTime ?? prior.digestTime)
          if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(digestTime)) throw new Error('汇总时间无效。')
          const policy = {
            delivery: delivery(raw.delivery ?? prior.delivery),
            digestTime,
            ...scheduleZone(raw, prior),
          }
          this.db
            .prepare('INSERT OR REPLACE INTO secretary_follow_policy VALUES(?,?)')
            .run(this.rows.owner, JSON.stringify(policy))
        } else if (raw.eventId && ['mute', 'unmute', 'ignore', 'snooze'].includes(String(raw.action)))
          this.feedback(raw)
        else target = this.write(raw, sessionId)
        if (key) this.rows.remember(key, target ?? '-')
      })()
    if (target && (raw.calendarId || raw.action === 'resume') && this.rows.find(target)?.binding)
      await this.check(target, assertCurrent)
    this.current()
    assertCurrent?.()
    this.ports.changed?.()
    await this.outbox.flush()
    return this.snapshot()
  }

  check(id: string, assertCurrent?: () => void) {
    const m = this.read(id)
    if (!m.binding) return Promise.reject(new Error('请在日历授权后重新指定要跟进的日程。'))
    const key = id + ':' + m.version
    const promise = this.checking.get(key) ?? this.verify(m, assertCurrent).finally(() => this.checking.delete(key))
    this.checking.set(key, promise)
    return promise
  }
  private async verify(before: Matter, assertCurrent?: () => void) {
    this.current()
    const binding = before.binding
    if (!binding || inactive(before) || !this.ports.instance) return
    let result: Meeting | undefined
    if (this.ports.account?.() === binding.account) {
      try {
        result = await this.ports.instance(binding.instance)
      } catch {
        /* Retain last verified facts. */
      }
    }
    this.current()
    assertCurrent?.()
    this.db.transaction(() => {
      const m = this.rows.find(before.id)
      if (!m?.binding || m.version !== before.version || !m.calendar || inactive(m)) return
      const old = m.calendar,
        b = m.binding
      if (!result || this.ports.account?.() !== binding.account) {
        old.state = 'unavailable'
        old.reason = '暂时无法核查，请检查原账号、连接及日历权限。'
        this.save(m, false)
        return
      }
      const modified = result.modified
      if (modified !== undefined && b.modified !== undefined && modified < b.modified) return
      const signature = result.revision || identity(result)
      if (signature !== b.revision && b.seen.includes(signature)) return
      const prior = old.checkedAt !== undefined && b.revision !== signature
      const changed =
        prior &&
        (result.state !== 'verified' ||
          old.start !== result.start ||
          old.end !== result.end ||
          old.title !== result.title ||
          b.location !== result.location)
      const now = this.now()
      if (b.revision && b.revision !== signature) b.seen.push(b.revision)
      b.revision = signature
      b.modified = modified ?? b.modified
      if (result.state === 'verified') {
        b.location = result.location
        m.calendar = {
          ...old,
          title: result.title,
          start: result.start,
          end: result.end,
          timeZone: result.timeZone || m.timeZone,
          state: 'verified',
          checkedAt: now,
          reason: undefined,
        }
      } else
        m.calendar = {
          ...old,
          state: result.state,
          checkedAt: now,
          reason: result.state === 'removed' ? '原日历已移除此实例。' : '该场会议已取消。',
        }
      this.save(m, changed)
      if (changed || (!prior && old.checkedAt === undefined && result.state !== 'verified')) {
        const body =
          result.state === 'verified'
            ? m.calendar.title +
              '的安排有变化。当前时间为 ' +
              timeText(m.calendar) +
              (result.location ? '，地点 ' + result.location : '') +
              '。' +
              (m.calendar.minutesBefore !== undefined ? '会前提醒已同步。' : '')
            : (old.title || m.title) + '，' + m.calendar.reason + '其他安排保持不变。'
        this.rows.record(
          {
            source: 'calendar',
            matterId: m.id,
            revision: m.version,
            account: b.account,
            title: m.title,
            body,
            label: '查看日程',
            ...(result.state === 'verified' && { expires: meetingStart({ ...m.calendar, start: m.calendar.end }) }),
          },
          now,
          identity(b.account, b.instance, m.id, signature),
        )
      }
    })()
    this.ports.changed?.()
  }
  enqueueMail(request: string, evidence: string) {
    const account = this.ports.mailOwner?.()
    if (!account) return
    this.db
      .prepare('INSERT OR IGNORE INTO secretary_follow_mail VALUES(?,?,?,?)')
      .run(this.rows.owner, request, account, identity(account, evidence))
  }
  receivedMail(request: string, body: string) {
    const row = this.db
      .prepare('SELECT account,evidence FROM secretary_follow_mail WHERE owner=? AND request=?')
      .get(this.rows.owner, request)
    if (!record(row) || typeof row.account !== 'string' || typeof row.evidence !== 'string') return false
    if (row.account === this.ports.mailOwner?.() && body) {
      const account = row.account,
        key = row.evidence
      this.db.transaction(() =>
        this.rows.record(
          { source: 'mail', title: '来信摘要', body, mailOwner: account, topic: key, label: '查看依据' },
          this.now(),
          'mail:' + key,
        ),
      )()
    }
    return true
  }
  async tick() {
    this.current()
    for (const m of this.rows.all()) {
      if (inactive(m) || !m.binding || m.calendar?.state === 'cancelled' || m.calendar?.state === 'removed') continue
      try {
        await this.check(m.id)
      } catch {
        this.current()
      }
    }
    await this.outbox.flush()
  }
  async deliver(task: string, at: number) {
    this.current()
    const lookup = () =>
      this.db
        .prepare('SELECT matter,kind FROM secretary_follow_plans WHERE owner=? AND task=? AND at=?')
        .get(this.rows.owner, task, at)
    const plan = lookup()
    if (!record(plan) || typeof plan.matter !== 'string') return
    if (plan.kind === 'meeting') await this.check(plan.matter)
    this.current()
    this.db.transaction(() => {
      const m = this.rows.find(required(plan.matter))
      if (!m || !lookup() || inactive(m)) return
      const c = m.calendar,
        meeting = plan.kind === 'meeting'
      if (meeting && (!c || c.state !== 'verified' || m.binding?.account !== this.ports.account?.())) return
      const key = identity(m.id, plan.kind, at)
      this.rows.record(
        {
          source: 'reminder',
          matterId: m.id,
          revision: m.version,
          at,
          title: m.title,
          label: '查看事项',
          topic: meeting ? 'meeting' : 'deadline',
          body: meeting && c ? c.title + ' 在 ' + timeText(c) + ' 开始。' : m.title + '，' + (m.next || m.goal),
          ...(meeting &&
            c && {
              account: m.binding?.account,
              expires: meetingStart(c.minutesBefore === 0 ? { ...c, start: c.end } : c),
            }),
        },
        this.now(),
        'reminder:' + key,
      )
      this.db.prepare('DELETE FROM secretary_follow_plans WHERE task=? AND owner=?').run(task, this.rows.owner)
    })()
    this.ports.changed?.()
    await this.outbox.flush()
  }
  share(input: Data, sessionId: string, messageId: string, workspacePath: string | null, body: string) {
    this.current()
    const key = 'share:' + required(input.requestId)
    return this.db.transaction(() => {
      const prior = this.rows.receipt(key)
      if (prior) return this.read(prior).id
      const link = input.mode === 'associate'
      if (link && !Number.isSafeInteger(input.version)) throw new Error('请确认最新事项版本。')
      const m = link ? this.read(input.id, input.version) : this.newMatter({ title: input.title })
      if (inactive(m) || (link && (m.workspacePath !== workspacePath || !m.sessionIds.includes(sessionId))))
        throw new Error('该事项不属于当前会话。')
      m.workspacePath = workspacePath
      m.sessionIds = distinct(m.sessionIds, sessionId)
      if (!link && input.dueAt !== undefined) m.dueAt = instant(input.dueAt)
      this.save(m, false)
      this.rows.record(
        {
          source: 'chat',
          title: m.title,
          body,
          state: 'recorded',
          sessionId,
          messageId,
          matterId: m.id,
          label: '查看原消息',
        },
        this.now(),
        key,
      )
      this.rows.remember(key, m.id)
      this.ports.changed?.()
      return m.id
    })()
  }
  accept(
    input: {
      id: string
      revision: number
      title: string
      reason: string
      sessionId: string
      messageId: string
      workspacePath: string | null
    },
    matterId?: string,
  ) {
    this.current()
    return this.db.transaction(() => {
      const key = 'accept:' + input.id + ':' + input.revision
      const prev = this.rows.receipt(key)
      if (prev) return this.read(prev).id
      const m = matterId ? this.read(matterId) : this.newMatter({ title: input.title })
      if (inactive(m) || (matterId && m.workspacePath !== undefined && m.workspacePath !== input.workspacePath))
        throw new Error('请重新选择有效事项。')
      m.workspacePath = input.workspacePath
      m.sessionIds = distinct(m.sessionIds, input.sessionId)
      this.rows.save(m)
      this.rows.record(
        {
          source: 'discovery',
          title: input.title,
          body: input.reason,
          state: 'recorded',
          sessionId: input.sessionId,
          messageId: input.messageId,
          matterId: m.id,
          label: '查看原消息',
        },
        this.now(),
        key,
      )
      this.rows.remember(key, m.id)
      this.ports.changed?.()
      return m.id
    })()
  }
  linkWork(id: string, version: number, request: string, session: string, draft: boolean) {
    this.current()
    this.db.transaction(() => {
      const m = this.read(id, version)
      if (inactive(m)) throw new Error('事项已停止跟进。')
      const insert = this.db
        .prepare('INSERT OR IGNORE INTO secretary_follow_work VALUES(?,?,?,?,?)')
        .run(this.rows.owner, request, id, version, session)
      if (!insert.changes) return
      m.sessionIds = distinct(m.sessionIds, session)
      this.rows.save(m)
      this.rows.record(
        {
          source: 'handoff',
          title: m.title,
          body: draft ? '已保存草稿，尚未执行。' : '已提交协同任务，等待执行结果。',
          state: 'recorded',
          matterId: id,
          sessionId: session,
          label: '查看任务',
        },
        this.now(),
        'work:' + request,
      )
    })()
  }
  finishWork(request: string, session: string, body: string) {
    this.current()
    const work = this.db
      .prepare('SELECT matter,version,session FROM secretary_follow_work WHERE owner=? AND request=?')
      .get(this.rows.owner, request)
    if (!record(work)) return false
    if (work.session !== session || !work.matter) return true
    const m = this.rows.find(required(work.matter))
    if (m && m.version === work.version && !inactive(m) && this.ports.visible?.(session)) {
      this.db.transaction(() =>
        this.rows.record(
          {
            source: 'handoff',
            title: m.title,
            body,
            matterId: m.id,
            revision: m.version,
            sessionId: session,
            label: '查看任务',
          },
          this.now(),
          'result:' + request,
        ),
      )()
    }
    return true
  }
  cancelForSession(id: string) {
    this.current()
    for (const m of this.rows.all())
      if (m.sessionIds.includes(id) && !['completed', 'cancelled'].includes(m.status))
        this.write({ id: m.id, action: 'cancel', version: m.version })
  }
}
