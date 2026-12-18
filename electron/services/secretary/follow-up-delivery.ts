// SPDX-License-Identifier: MPL-2.0
import type { HbsFollowUpPolicy } from '@hongbaoshu/frontend-api/plugin'
import { inQuietHours } from '../notifications/workbench-notification-service'
import { record } from './secretary-validation'
import { FollowUpRecords, identity, inactive, nextDigest, type Notice } from './follow-up-records'

export interface DeliveryPorts {
  owner(): string
  now?(): number
  quiet?(): HbsFollowUpPolicy['quietHours']
  changed?(): void
  account?(): string | undefined
  mailOwner?(): string | undefined
  usageAvailable?(id: string): boolean
  usageDeliverable?(id: string): boolean
  visible?(session: string, message?: string): boolean
  send?(id: string, text: string, check: () => void): Promise<void>
  ring?(reason: string, text: string): unknown
}

function releaseTime(quiet: NonNullable<HbsFollowUpPolicy['quietHours']>, now: number) {
  let at = Math.floor(now / 60000) * 60000
  while (inQuietHours(quiet, new Date(at))) at += 60000
  return at
}

export class FollowUpDelivery {
  private sending = false
  private again = false
  constructor(
    private readonly rows: FollowUpRecords,
    private readonly ports: DeliveryPorts,
  ) {}
  private ready(e: Notice, now: number) {
    const m = e.matterId ? this.rows.find(e.matterId) : undefined
    const policy = this.rows.policy()
    const mode = m?.delivery ?? policy.delivery
    const quiet = this.ports.quiet?.()
    const block = (reason: string, state: 'recorded' | 'expired' | 'pending', dueAt?: number) => {
      if (e.reason !== reason || e.state !== state || e.dueAt !== dueAt) {
        Object.assign(e, { state, reason, dueAt })
        this.rows.saveEvent(e)
      }
      return
    }
    if (e.matterId && (!m || inactive(m) || e.revision !== m.version)) return block('安排已变更', 'expired')
    if (e.expires !== undefined && e.expires <= now) return block('时效已过', 'expired')
    if (e.mailOwner && this.ports.mailOwner?.() !== e.mailOwner) return block('邮箱授权已变化', 'expired')
    if (e.account && this.ports.account?.() !== e.account) return block('来源授权已变化', 'expired')
    if (e.usageId && !(this.ports.usageDeliverable ?? this.ports.usageAvailable)?.(e.usageId))
      return block('用量记录已失效', 'expired')
    if (e.sessionId && !this.ports.visible?.(e.sessionId, e.messageId)) return block('原会话不可用', 'expired')
    if (mode === 'record' || m?.muted || this.rows.muted(e.topic))
      return block(mode === 'record' ? '仅记录' : '已静音', 'recorded')
    const digest = mode === 'digest' ? nextDigest(policy, e.at) : 0
    const dueAt = Math.max(m?.snoozeUntil ?? 0, e.deferred ?? 0, digest)
    if (dueAt > now) return block(digest === dueAt ? '等待汇总' : '已延后', 'pending', dueAt)
    if (quiet && inQuietHours(quiet, new Date(now))) return block('免打扰时段', 'pending', releaseTime(quiet, now))
    return mode
  }
  private current() {
    if (!this.rows.db.open || this.ports.owner() !== this.rows.owner) throw new Error('秘书已停用或安装身份变化。')
  }
  async flush() {
    const { send } = this.ports
    if (!send) return
    if (this.sending) {
      this.again = true
      return
    }
    this.sending = true
    try {
      this.current()
      const now = () => this.ports.now?.() ?? Date.now()
      const groups = new Map<string, Notice[]>()
      for (const e of this.rows.events(true).reverse()) {
        try {
          const mode = this.ready(e, now())
          if (!mode) continue
          const key = e.reportId ?? (mode === 'digest' ? 'digest' : e.id)
          const batch = groups.get(key) ?? []
          batch.push(e)
          groups.set(key, batch)
        } catch {
          /* One unreadable source must not block the others. */
        }
      }
      for (const batch of groups.values()) {
        this.current()
        const id =
          'follow:' +
          identity(
            this.rows.owner,
            batch.map((e) => e.id),
          )
        const check = () => {
          this.current()
          for (const e of batch) {
            const fresh = this.rows.event(e.id)
            if (!fresh || fresh.state !== 'pending' || !this.ready(fresh, now()))
              throw new Error('此提醒已失效或延后。')
          }
        }
        try {
          check()
          this.rows.db.transaction(() => {
            for (const item of batch) this.rows.saveEvent({ ...item, reportId: id })
          })()
          const body = batch.map((e) => e.body).join('\n\n')
          await send(id, body, check)
          this.current()
          this.rows.db.transaction(() => {
            for (const item of batch) {
              const e = this.rows.event(item.id)
              if (e?.state !== 'pending') continue
              const call = this.ready(e, now()) === 'call' && batch.length === 1
              if (e.state !== 'pending') continue
              this.rows.saveEvent({
                ...e,
                state: 'sent',
                reason: batch.length > 1 ? '已汇总' : undefined,
                dueAt: undefined,
                ...(call && { callState: 'requested' }),
              })
            }
          })()
          const event = this.rows.event(batch[0]!.id)
          if (event?.callState === 'requested' && this.ready(event, now()) === 'call') {
            let result: unknown
            try {
              result = this.ports.ring?.(event.title, body)
            } catch {
              result = null
            }
            event.callState = record(result) && typeof result.status === 'string' ? result.status : 'unavailable'
            if (record(result) && typeof result.id === 'string') event.callId = result.id
            this.rows.saveEvent(event)
          }
          this.ports.changed?.()
        } catch {
          this.current()
          for (const item of batch) {
            const e = this.rows.event(item.id)
            if (e?.state === 'pending' && this.ready(e, now())) this.rows.saveEvent({ ...e, reason: '等待恢复投递' })
          }
        }
      }
    } finally {
      this.sending = false
      if (this.again) {
        this.again = false
        await this.flush()
      }
    }
  }
}
