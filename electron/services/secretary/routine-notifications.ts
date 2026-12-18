// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HbsRunReceipt } from '@hongbaoshu/frontend-api/plugin'
import { record } from './secretary-validation'

type Delivery = NonNullable<HbsRunReceipt['delivery']>
type CallState = NonNullable<Delivery['call']>['state']

function isCallState(value: unknown): value is CallState {
  return value === 'not_attempted' || value === 'busy' || value === 'quiet' || value === 'ringing' ||
    value === 'connected' || value === 'declined' || value === 'missed' || value === 'failed' || value === 'unknown'
}
function isTextState(value: unknown) {
  return value === 'pending' || value === 'sent' || value === 'failed'
}

// Activity and run history have independent retention. Both reference one delivery record.
export function readRoutineDelivery(db: Database.Database, by: 'runId' | 'activityId', id: string): Delivery | undefined {
  const row = db.prepare(`SELECT * FROM secretary_routine_notifications WHERE ${by}=?`).get(id)
  if (!record(row) || typeof row.runId !== 'string') return
  const delivery: Delivery = { runId: row.runId }
  if (typeof row.reportId === 'string' && isTextState(row.textState)) delivery.text = { id: row.reportId, state: row.textState }
  if (isCallState(row.callState)) {
    delivery.call = {
      state: row.callState,
      ...(typeof row.callId === 'string' && { id: row.callId }),
      ...(typeof row.attemptedAt === 'number' && { attemptedAt: row.attemptedAt }),
      ...(typeof row.resolvedAt === 'number' && { resolvedAt: row.resolvedAt }),
      ...(isTextState(row.voicemail) && { voicemail: row.voicemail }),
    }
  }
  return delivery
}

export function settleRoutineText(db: Database.Database, reportId: string, state: 'sent' | 'failed') {
  const row = db.prepare(`UPDATE secretary_routine_notifications SET textState=?
    WHERE reportId=? AND textState<>'sent' RETURNING runId`).get(state, reportId)
  if (record(row) && typeof row.runId === 'string' && state === 'sent') {
    db.prepare("UPDATE secretary_routine_runs SET outcome='reported' WHERE id=? AND outcome='report_pending'").run(row.runId)
  }
  // A declined or missed invitation has its own message, separate from the monitor report.
  db.prepare(`UPDATE secretary_routine_notifications SET voicemail=?
    WHERE callId=? AND callState IN ('declined','missed') AND voicemail<>'sent'`).run(state, reportId)
}

export function attemptRoutineCall(db: Database.Database, runId: string, ring: () => unknown) {
  // Before leaving SQLite, claim the only attempt. An interrupted dispatch must not redial.
  const claim = db.prepare(`UPDATE secretary_routine_notifications SET callState='unknown',attemptedAt=?
    WHERE runId=? AND callState='not_attempted' AND (reportId IS NULL OR textState='sent')`).run(Date.now(), runId)
  if (!claim.changes) return
  let response: unknown
  try {
    response = ring()
  } catch (error) {
    db.prepare("UPDATE secretary_routine_notifications SET callState='failed' WHERE runId=?").run(runId)
    throw error
  }
  if (!record(response)) return
  const { status, id } = response
  if (status !== 'busy' && status !== 'quiet' && status !== 'ringing') return
  if (status === 'ringing' && (typeof id !== 'string' || !id)) return
  db.prepare('UPDATE secretary_routine_notifications SET callState=?,callId=? WHERE runId=?')
    .run(status, typeof id === 'string' && id ? id : null, runId)
}

export function settleRoutineCall(db: Database.Database, id: string, state: 'connected' | 'declined' | 'missed') {
  return db.prepare(`UPDATE secretary_routine_notifications SET callState=?,resolvedAt=?,voicemail=?
    WHERE callId=? AND callState='ringing'`).run(state, Date.now(), state === 'connected' ? null : 'pending', id).changes > 0
}
