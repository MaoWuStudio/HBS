// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { readImageTransferPermission, type ImageTransferPermission } from '@shared/permissions/toolApprovals'
import { createHash } from 'node:crypto'
import { isImageOutputName, readGenerationRecord, type GenerationRecord } from '@shared/contracts/generationParameters'

export function fingerprint(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

type Operation = { callId: string; turnId: string; modelTurn: number }
type Target = { channelId: string; model: string; endpoint: string; localOnly: boolean }
type Phase = 'submitting' | 'accepted' | 'partial_output' | 'unknown' | 'failed' | 'staged' | 'delivered' | 'partial'
type Receipt = {
  target: string; destination: string; managed: boolean; generation?: GenerationRecord | undefined; files?: string[] | undefined
  expected?: number | undefined; partial: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function receipt(raw: unknown): Receipt {
  if (typeof raw === 'string') {
    const value: unknown = JSON.parse(raw)
    if (record(value) && typeof value.destination === 'string' && typeof value.target === 'string' && value.target && typeof value.managed === 'boolean'
      && typeof value.partial === 'boolean' && (value.expected === undefined || typeof value.expected === 'number' && Number.isSafeInteger(value.expected))
      && (value.files === undefined || Array.isArray(value.files) && value.files.every(isImageOutputName))) {
      return { target: value.target, destination: value.destination, managed: value.managed, partial: value.partial, expected: value.expected,
        generation: readGenerationRecord(value.generation), files: value.files }
    }
  }
  throw new Error('image_step_receipt_invalid')
}

function permission(raw: unknown) {
  if (typeof raw !== 'string') return
  try { return readImageTransferPermission(JSON.parse(raw)) } catch { return }
}

const initialized = new WeakSet<Database.Database>()
const uploading = new WeakMap<Database.Database, Set<string>>()

// One row per paid invocation. Only keep bytes while local delivery is pending.
export function imageJournal(db: Database.Database, sessionId: string, instance: string) {
  if (!initialized.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS generated_image_steps (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, instance TEXT NOT NULL,
    phase TEXT NOT NULL, created INTEGER NOT NULL, channel TEXT NOT NULL, endpoint TEXT NOT NULL,
    local_only INTEGER NOT NULL, request TEXT NOT NULL, upstream TEXT, digest TEXT, receipt TEXT, staged BLOB
  );
  CREATE INDEX IF NOT EXISTS image_step_owner ON generated_image_steps(session_id,instance,digest);
  CREATE TABLE IF NOT EXISTS image_transfer_permissions (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, binding TEXT NOT NULL, details TEXT,
    PRIMARY KEY(session_id,binding)
  )`)
    // Old opaque hashes have no reviewable grant. Never infer consent from them.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('image_transfer_permissions') WHERE name='details'").get()) {
      db.exec('ALTER TABLE image_transfer_permissions ADD COLUMN details TEXT')
    }
    initialized.add(db)
  }
  const scope = [sessionId, instance]
  const operationId = (op: Operation, attempt: number) =>
    fingerprint(JSON.stringify([...scope, op.turnId, op.modelTurn, op.callId, attempt]))
  const update = (id: string, phase: Phase, set: string, args: unknown[]) => {
    if (!db.prepare('UPDATE generated_image_steps SET phase=?, ' + set + ' WHERE id=? AND session_id=? AND instance=?')
      .run(phase, ...args, id, ...scope).changes) throw new Error('image_step_session_changed')
  }
  return {
    pending() {
      const rows: unknown[] = db.prepare(`SELECT id,phase,created,channel,request FROM generated_image_steps
        WHERE session_id=? AND instance=? AND phase IN ('submitting','accepted','partial_output','unknown','staged','partial')
        ORDER BY created DESC,rowid DESC`).all(...scope)
      return rows.map(row => {
        if (!record(row) || typeof row.id !== 'string' || !/^[a-f0-9]{64}$/u.test(row.id)
          || typeof row.channel !== 'string' || typeof row.created !== 'number'
          || typeof row.phase !== 'string' || typeof row.request !== 'string') throw new Error('image_step_invalid')
        const params: unknown = JSON.parse(row.request)
        return { stepId: row.id, created: row.created, channelId: row.channel,
          phase: row.phase === 'submitting' ? 'unknown' : row.phase, recoverable: row.phase === 'staged' || row.phase === 'partial',
          ...(record(params) && typeof params.operation === 'string' && { operation: params.operation }) }
      })
    },
    grant(key: string) {
      return permission(db.prepare('SELECT details FROM image_transfer_permissions WHERE session_id=? AND binding=?').pluck().get(sessionId, key))
    },
    remember(key: string, grant: ImageTransferPermission) {
      db.prepare('INSERT OR REPLACE INTO image_transfer_permissions(session_id,binding,details) VALUES(?,?,?)')
        .run(sessionId, key, JSON.stringify(grant))
    },
    permissions() {
      return db.prepare('SELECT details FROM image_transfer_permissions WHERE session_id=? ORDER BY rowid DESC')
        .pluck().all(sessionId).flatMap(raw => permission(raw) ?? [])
    },
    revoke(id: string) {
      db.prepare(`DELETE FROM image_transfer_permissions WHERE session_id=?
        AND CASE WHEN json_valid(details) THEN json_extract(details,'$.id') END=?`).run(sessionId, id)
    },
    origin(digest: string) {
      const row: unknown = db.prepare(`SELECT channel, endpoint, local_only FROM generated_image_steps
        WHERE session_id=? AND instance=? AND digest=? ORDER BY local_only DESC, created DESC LIMIT 1`).get(...scope, digest)
      if (record(row) && typeof row.channel === 'string' && typeof row.endpoint === 'string'
        && (row.local_only === 0 || row.local_only === 1)) {
        return { channel: row.channel, endpoint: row.endpoint, localOnly: row.local_only === 1 }
      }
      if (row !== undefined) throw new Error('image_origin_invalid')
    },
    // Uploads precede submission. Guard parallel attempts without recording a failed upload as a paid request.
    claimUpload(invocation: Operation, attempt: number) {
      const id = operationId(invocation, attempt)
      const active = uploading.get(db) ?? new Set<string>()
      if (active.has(id) || db.prepare('SELECT 1 FROM generated_image_steps WHERE id=?').get(id)) {
        throw new Error('image_step_already_submitted: ' + id)
      }
      uploading.set(db, active)
      active.add(id)
      return () => { active.delete(id) }
    },
    begin(invocation: Operation, target: Target, request: object, attempt = 0) {
      const id = operationId(invocation, attempt)
      const inserted = db.prepare(`INSERT OR IGNORE INTO generated_image_steps
        (id,session_id,instance,phase,created,channel,endpoint,local_only,request) VALUES(?,?,?,'submitting',?,?,?,?,?)`)
        .run(id, ...scope, Date.now(), target.channelId, target.endpoint, Number(target.localOnly),
          JSON.stringify({ ...request, model: target.model, invocation, attempt }))
      if (!inserted.changes) throw new Error('image_step_already_submitted: ' + id)
      return id
    },
    upstream(id: string, value: unknown) {
      if (typeof value === 'string' && /^[a-zA-Z0-9_.:-]+$/u.test(value))
        db.prepare("UPDATE generated_image_steps SET upstream=? WHERE id=? AND session_id=? AND instance=? AND phase='submitting'")
          .run(value, id, ...scope)
    },
    finishSubmission(id: string, phase: 'accepted' | 'partial_output' | 'unknown' | 'failed') {
      db.prepare("UPDATE generated_image_steps SET phase=? WHERE id=? AND session_id=? AND instance=? AND phase='submitting'")
        .run(phase, id, ...scope)
    },
    stage(id: string, data: Receipt, bytes: Buffer) {
      update(id, 'staged', 'receipt=?, digest=?, staged=?', [JSON.stringify(data), fingerprint(bytes), bytes])
    },
    delivered(id: string, partial: boolean) {
      update(id, partial ? 'partial' : 'delivered', 'staged=NULL', [])
    },
    recover(id: string) {
      const row: unknown = db.prepare(`SELECT id,phase,digest,receipt,staged FROM generated_image_steps
        WHERE session_id=? AND instance=? AND (?='latest' OR (?='latest_pending' AND phase='staged') OR id=?)
        ORDER BY created DESC,rowid DESC LIMIT 1`).get(...scope, id, id, id)
      if (!record(row) || typeof row.id !== 'string' || typeof row.phase !== 'string') throw new Error('image_step_missing')
      if (['submitting','accepted','partial_output','unknown'].includes(row.phase)) throw new Error('image_step_outcome_unknown: ' + row.id)
      if (!['delivered','partial','staged'].includes(row.phase) || typeof row.digest !== 'string'
        || (row.staged !== null && (!Buffer.isBuffer(row.staged) || fingerprint(row.staged) !== row.digest))) throw new Error('image_step_not_recoverable')
      return { ...receipt(row.receipt), id: row.id, digest: row.digest, staged: row.staged }
    },
  }
}

export type ImageJournal = ReturnType<typeof imageJournal>
