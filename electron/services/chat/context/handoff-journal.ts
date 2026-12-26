// SPDX-License-Identifier: MPL-2.0
import type { HarnessContextCheckpoint } from '@hongbaoshu/harness-core'
import { handoffStates, type HandoffEntry, type HandoffRequest, type HandoffState } from '@shared/chat/sessionHandoff'
import { readHarnessCoreContextCompactionSummary } from '../../harness/compaction/context-compaction-projection'
import { getDb } from '../../persistence/database/app-database'
import { readManualSummaryAttempts } from '../../persistence/agent-usage-ledger'
import { digestHandoff, type HandoffSource } from './handoff-evidence'

type Execute = Extract<HandoffRequest, { type: 'execute' }>

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))
function number(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('handoff_number_invalid')
  return value
}
function string(value: unknown) {
  if (typeof value !== 'string') throw new Error('handoff_string_invalid')
  return value
}

function readEntry(row: unknown): HandoffEntry & { policy: string; source: string } {
  if (!record(row) || !handoffStates.some(state => state === row.state)
      || row.mode !== 'compact' && row.mode !== 'continue' && row.mode !== 'record') throw new Error('handoff_format_invalid')
  const ids: unknown = JSON.parse(string(row.source_ids))
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('handoff_source_invalid')
  const versions = getDb().prepare('SELECT * FROM chat_handoff_revisions WHERE operation_id=? ORDER BY version DESC')
    .all(string(row.operation_id)).map(item => {
      if (!record(item)) throw new Error('handoff_revision_invalid')
      return { version: number(item.version), text: string(item.body), createdAt: number(item.created_at) }
    })
  const attempts = readManualSummaryAttempts(getDb(), string(row.session_id), 'handoff:' + string(row.operation_id))
  return {
    operationId: string(row.operation_id), createdAt: number(row.created_at), state: row.state as HandoffState,
    mode: row.mode, model: string(row.model_label), focus: string(row.focus), versions,
    sourceMessageCount: ids.length, sourceIds: ids, sourceStart: number(row.source_start), sourceRevision: number(row.source_revision),
    policy: string(row.policy_hash), source: string(row.source_hash),
    ...(row.previous_checkpoint != null && { previousCheckpoint: string(row.previous_checkpoint) }),
    ...(row.original_turn_id != null && { originalTurnId: string(row.original_turn_id) }),
    ...(row.checkpoint_id != null && { checkpointId: string(row.checkpoint_id) }),
    ...(row.goal_id != null && { goalId: string(row.goal_id) }),
    ...(row.reason != null && { reason: string(row.reason) }),
    ...(row.before_tokens != null && { before: number(row.before_tokens) }),
    ...(row.after_tokens != null && { after: number(row.after_tokens) }),
    ...(row.batches != null && { batches: number(row.batches) }),
    ...(typeof attempts === 'number' && { attempts }),
    ...(row.reused_from != null && { reusedFrom: string(row.reused_from) }),
  }
}

/** Source membership is re-evaluated even for old versions and before allowing edits. */
export function listHandoffs(target: HandoffSource) {
  const rows = getDb().prepare('SELECT * FROM chat_handoff_operations WHERE session_id=? AND authority_hash=? ORDER BY created_at DESC')
    .all(target.sessionId, target.authority)
  return rows.flatMap((row) => {
    try {
      const item = readEntry(row)
      if (item.sourceMessageCount > target.ids.length || item.source !== target.hash(item.sourceMessageCount)
          || !item.sourceIds.every((id, i) => id === target.ids[i])) return []
      return [item]
    } catch { return [] }
  })
}

export function handoffReplay(request: Execute) {
  const prior = getDb().prepare('SELECT request_hash FROM chat_handoff_operations WHERE operation_id=?').pluck().get(request.operationId)
  if (prior === undefined) return false
  if (prior !== digestHandoff(request)) throw new Error('handoff_operation_conflict')
  return true
}

export interface HandoffBinding {
  source: HandoffSource
  model: string
  policy: string
  goal?: { id: string; intentRevision: number }
  last?: { id: string }
  continuationMessageId?: string
}
export function beginHandoff(request: Execute, binding: HandoffBinding, waiting: boolean) {
  const { source, policy, model, goal, last, continuationMessageId } = binding
  getDb().prepare(`INSERT INTO chat_handoff_operations(operation_id,session_id,created_at,mode,request_hash,authority_hash,
    source_hash,policy_hash,source_revision,source_ids,source_start,previous_checkpoint,original_turn_id,continuation_message_id,goal_id,goal_revision,model_label,focus,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(request.operationId, request.sessionId, Date.now(), request.mode, digestHandoff(request),
    source.authority, source.hash(source.ids.length), policy, source.revision, JSON.stringify(source.ids), source.start,
    source.checkpoints.at(-1)?.id ?? null, last?.id ?? null, continuationMessageId ?? null,
    goal?.id ?? null, goal?.intentRevision ?? null, model, request.focus ?? '',
    waiting ? 'waiting' : 'generating')
}

export function bindCompletedTurn(operationId: string, { source, goal }: HandoffBinding) {
  const result = getDb().prepare(`UPDATE chat_handoff_operations SET source_hash=?, source_revision=?, source_ids=?, previous_checkpoint=?,
    goal_id=?, goal_revision=?, state='generating' WHERE operation_id=? AND state='waiting'`).run(
    source.hash(source.ids.length), source.revision, JSON.stringify(source.ids), source.checkpoints.at(-1)?.id ?? null,
    goal?.id ?? null, goal?.intentRevision ?? null, operationId)
  if (result.changes !== 1) throw new Error('handoff_changed')
}

export function finishHandoff(operationId: string, state: HandoffState, reason?: string) {
  if (getDb().prepare('UPDATE chat_handoff_operations SET state=?, reason=? WHERE operation_id=?')
    .run(state, reason ?? null, operationId).changes !== 1) throw new Error('handoff_lost')
}

function writeRevision(id: string, version: number, text: string) {
  const db = getDb()
  db.prepare('INSERT INTO chat_handoff_revisions VALUES (?,?,?,?)').run(id, version, text, Date.now())
  const read = db.prepare('SELECT body FROM chat_handoff_revisions WHERE operation_id=? AND version=?').pluck().get(id, version)
  if (read !== text) throw new Error('handoff_readback_failed')
}

export function editHandoff(target: HandoffSource, request: Extract<HandoffRequest, { type: 'edit' }>) {
  const entry = listHandoffs(target).find(item => item.operationId === request.operationId)
  if (entry?.versions[0]?.version !== request.version || entry.state === 'prepared') throw new Error('handoff_edit_conflict')
  writeRevision(request.operationId, request.version + 1, request.text)
}

export function verifiedCoverage(checkpoint: HarnessContextCheckpoint, ids: readonly string[]) {
  return !checkpoint.sourceProjection && checkpoint.sourceMessageCount === ids.length && ids.length > 0
    && checkpoint.sourceMessageIds.length === ids.length && checkpoint.sourceMessageIds.every((id, i) => id === ids[i])
    && checkpoint.summary.length > 0 && checkpoint.summary.every(item => item.type === 'text')
}

export function verifyHandoff(entry: HandoffEntry, checkpoint: HarnessContextCheckpoint) {
  return checkpoint.id === entry.checkpointId && verifiedCoverage(checkpoint, entry.sourceIds)
    && checkpoint.estimatedTokensBefore === entry.before && checkpoint.estimatedTokensAfter === entry.after
    && entry.versions.at(-1)?.text === readHarnessCoreContextCompactionSummary(checkpoint)
    && (entry.reusedFrom === checkpoint.id || checkpoint.metadata?.hbsHandoffOperation === entry.operationId)
}

/** This transaction must commit before Core's CAS. Read back again outside the write transaction. */
export function saveHandoffAsset(operationId: string, source: HandoffSource, checkpoint: HarnessContextCheckpoint,
  reuse?: string) {
  if (!verifiedCoverage(checkpoint, source.ids)) throw new Error('handoff_incomplete')
  const text = readHarnessCoreContextCompactionSummary(checkpoint)
  const db = getDb()
  db.transaction(() => {
    const updated = db.prepare(`UPDATE chat_handoff_operations SET state='prepared',checkpoint_id=?,before_tokens=?,after_tokens=?,
      batches=?,reused_from=? WHERE operation_id=? AND source_revision=? AND state='generating'`).run(
      checkpoint.id, checkpoint.estimatedTokensBefore, checkpoint.estimatedTokensAfter,
      reuse ? 0 : number(checkpoint.metadata?.compactionBatchCount ?? 1), reuse ?? null, operationId, source.revision)
    if (updated.changes !== 1) throw new Error('handoff_conflict')
    writeRevision(operationId, 1, text)
  }).immediate()
  const entry = readEntry(db.prepare('SELECT * FROM chat_handoff_operations WHERE operation_id=?').get(operationId))
  if (!verifyHandoff(entry, checkpoint) || entry.source !== source.hash(source.ids.length)) throw new Error('handoff_readback_failed')
}
