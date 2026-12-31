// SPDX-License-Identifier: MPL-2.0
import { readGenerationRecord, type GenerationRecord } from '@shared/contracts/generationParameters'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { readChatArtifactDeliveryResult, type ChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import type { RecoveredVideoReceipt } from '@shared/chat/videoReceipts'
import { HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { VideoGenerationError } from './video-lifecycle'
import type { VideoResponse } from './video-request'

export interface VideoJob {
  /** Older rows without a discriminator are videos. */
  readonly kind?: 'model3d' | 'audio'
  readonly id: string
  readonly sessionId: string
  readonly instance: string
  readonly turnId: string
  readonly modelTurn: number
  readonly ownerMessageId?: string | undefined
  readonly callId: string
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly managed: boolean
  readonly explicit: boolean
  readonly channelId: string
  readonly model?: string | undefined
  readonly title?: string | undefined
  readonly fileOnly: boolean
  readonly target: string
  readonly originalRevision?: string | undefined
  readonly identity?: string
  readonly upstream?: string
  readonly acceptedAt?: number
  readonly generation?: GenerationRecord | undefined
  readonly usageGeneration?: number
  readonly durationSec?: number | undefined
  readonly usage?: VideoResponse['usage']
  readonly staged?: { folder: string; mime: 'audio/wav' | 'video/mp4' | 'video/webm' | 'model/gltf-binary'; digest: string }
  readonly phase: 'submitting' | 'accepted' | 'staged' | 'delivered' | 'failed' | 'expired' | 'cancelled'
  readonly receipt?: ChatArtifactDeliveryResult
}

export function videoOperationId(sessionId: string, instance: string, turnId: string, callId: string, modelTurn: number, kind?: VideoJob['kind']) {
  return createHash('sha256').update(JSON.stringify([sessionId, instance, turnId, callId, modelTurn, ...(kind ? [kind] : [])])).digest('hex')
}

function readJob(raw: unknown): VideoJob | undefined {
  if (typeof raw !== 'string') return
  try {
    const job = JSON.parse(raw) as VideoJob
    if (!job || typeof job !== 'object' || ![job.sessionId, job.instance, job.turnId, job.callId, job.channelId,
      job.workspaceRoot, job.target, job.workspaceId].every(v => typeof v === 'string' && v.length)
      || !Number.isSafeInteger(job.modelTurn) || job.modelTurn < 1
      || job.kind !== undefined && job.kind !== 'model3d' && job.kind !== 'audio'
      || job.id !== videoOperationId(job.sessionId, job.instance, job.turnId, job.callId, job.modelTurn, job.kind)
      || typeof job.fileOnly !== 'boolean' || typeof job.managed !== 'boolean' || typeof job.explicit !== 'boolean'
      || !path.isAbsolute(job.workspaceRoot) || path.isAbsolute(job.target) || job.target.split(/[\\/]/).includes('..')
      || job.model !== undefined && typeof job.model !== 'string'
      || job.title !== undefined && typeof job.title !== 'string'
      || job.acceptedAt !== undefined && (!Number.isSafeInteger(job.acceptedAt) || job.acceptedAt < 0)
      || job.upstream !== undefined && (typeof job.upstream !== 'string' || !job.upstream || typeof job.identity !== 'string')
      || job.kind === 'audio' && !job.target.toLowerCase().endsWith('.wav')
      || job.kind === 'model3d' && !job.target.toLowerCase().endsWith('.glb')
      || job.staged !== undefined && (!/^[a-f0-9]{64}$/.test(job.staged.digest) || typeof job.staged.folder !== 'string'
        || (job.kind === 'audio' ? !/^hbs-audio-[a-zA-Z0-9]+$/.test(job.staged.folder) || job.staged.mime !== 'audio/wav'
          : job.kind === 'model3d'
          ? !/^hbs-model3d-[a-zA-Z0-9]+$/.test(job.staged.folder) || job.staged.mime !== 'model/gltf-binary'
          : !/^hbs-video-[a-zA-Z0-9]+$/.test(job.staged.folder) || !['video/mp4', 'video/webm'].includes(job.staged.mime)))) return
    return job.generation ? { ...job, generation: readGenerationRecord(job.generation) } : job
  } catch { return }
}

const initialized = new WeakSet<Database.Database>()
function ensureTable(db: Database.Database) {
  if (initialized.has(db)) return
  db.exec(`CREATE TABLE IF NOT EXISTS generated_video_tasks (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS generated_video_owner ON generated_video_tasks(session_id,phase)`)
  initialized.add(db)
}

function submissionConflict(job: VideoJob): never {
  throw new VideoGenerationError((job.kind ?? 'video') + '_submission_conflict', '原任务已存在或会话已失效，未重新提交。')
}

/** Multi-step services may upload references before submitting. Keep the atomic insert as the final fence. */
export function checkVideoJobNotSubmitted(db: Database.Database, job: VideoJob) {
  ensureTable(db)
  if (db.prepare('SELECT 1 FROM generated_video_tasks WHERE id=?').get(job.id)) submissionConflict(job)
}

export function recordVideoJob(db: Database.Database, job: VideoJob, create = false) {
  ensureTable(db)
  const ownerMessageId = create ? originalVideoMessages(db, job).at(-1) : job.ownerMessageId
  const changed = create
    ? db.prepare('INSERT OR IGNORE INTO generated_video_tasks (phase,record,id,session_id) VALUES(?,?,?,?)')
    : db.prepare('UPDATE generated_video_tasks SET phase=?, record=? WHERE id=? AND session_id=?')
  if (!changed.run(job.phase, JSON.stringify({ ...job, ownerMessageId }), job.id, job.sessionId).changes) {
    submissionConflict(job)
  }
  return ownerMessageId
}

export function pendingVideoJobs(db: Database.Database) {
  ensureTable(db)
  const pending: VideoJob[] = []
  for (const row of db.prepare("SELECT id, session_id, record FROM generated_video_tasks WHERE phase IN ('accepted','staged')").iterate() as Iterable<{id:string; session_id:string; record:unknown}>) {
    const job = readJob(row.record)
    if (job?.id === row.id && job.sessionId === row.session_id &&
      ((job.phase === 'accepted' && job.upstream && job.identity) || (job.phase === 'staged' && job.staged))) pending.push(job)
  }
  return pending
}

export function originalVideoMessages(db: Database.Database, job: VideoJob): string[] {
  const rows = db.prepare(`SELECT m.id, m.tool_calls AS calls FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} o
    JOIN messages m ON m.session_id = o.session_id AND m.id = o.message_id
    JOIN session_security_instances s ON s.session_id = m.session_id
    JOIN sessions a ON a.id = m.session_id
    WHERE m.session_id = ? AND o.turn_id = ? AND m.role = 'assistant' AND s.instance_id = ?
    AND json_extract(a.metadata, '$.trashedAt') IS NULL
    ORDER BY o.output_ordinal`).all(job.sessionId, job.turnId, job.instance) as Array<{ id: string; calls?: string }>
  const matches = rows.filter(row => {
    if (!row.calls) return false
    try {
      const calls: unknown = JSON.parse(row.calls)
      const tool = job.kind === 'audio' ? 'generate_audio' : job.kind === 'model3d' ? 'generate_3d' : 'generate_video'
      return Array.isArray(calls) && calls.some(call => call?.id === job.callId && call.name === tool)
    } catch { return false }
  })
  if (job.ownerMessageId) return matches.filter(row => row.id === job.ownerMessageId).map(row => row.id)
  const original = matches.length === 1 ? matches[0] : matches.find(row => row === rows[job.modelTurn - 1])
  return original ? [original.id] : []
}

export function videoReceipts(db: Database.Database, sessionId: string): RecoveredVideoReceipt[] {
  ensureTable(db)
  const receipts: RecoveredVideoReceipt[] = []
  const rows = db.prepare("SELECT record FROM generated_video_tasks WHERE session_id = ? AND phase = 'delivered'").pluck().all(sessionId)
  for (const row of rows) {
    const job = readJob(row)
    if (!job || job.sessionId !== sessionId || job.fileOnly || !job.receipt) continue
    const delivery = readChatArtifactDeliveryResult(job.receipt)
    if (delivery?.artifact.kind !== (job.kind === 'audio' ? 'audio' : job.kind === 'model3d' ? 'scene' : 'video')
      || delivery.artifact.path !== path.resolve(job.workspaceRoot, job.target)) continue
    const messageIds = originalVideoMessages(db, job)
    if (messageIds.length) receipts.push({ messageIds, callId: job.callId, delivery })
  }
  return receipts
}
