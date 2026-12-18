// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import {
  decodePredictionEvent, predictionHistoryText, type PredictionBatch, type PredictionChange,
  type PredictionPage, type PredictionQuery,
} from '@shared/agents/predictionHistory'
import { getDb } from '../persistence/database/app-database'

/** Constructed by the owning host service after checking the live scene. Never decoded from IPC. */
export interface PredictionHistoryOwner {
  ownerKey: string
  sessionId?: string
  anchorId: string
  version: string
  checkpoint?: string
}

interface NewBatch {
  requestId: string
  candidates: readonly string[]
  mode: PredictionBatch['mode']
  model: string
  source: string
  direction?: string
  favorite?: boolean
}

const scope = 'owner_key=? AND session_id IS ? AND anchor_id=? AND anchor_version=?'
function key(owner: PredictionHistoryOwner) {
  return [owner.ownerKey, owner.sessionId ?? null, owner.anchorId, owner.version]
}

function decodeBatch(owner: PredictionHistoryOwner, raw: unknown): PredictionBatch {
  if (!raw || typeof raw !== 'object' || !('id' in raw) || !('mode' in raw) || !('request_id' in raw)
    || !('model' in raw) || !('source' in raw) || !('direction' in raw) || !('checkpoint' in raw)
    || !('created_at' in raw) || typeof raw.created_at !== 'number' || !Number.isSafeInteger(raw.created_at)
    || raw.mode !== 'completion' && raw.mode !== 'next_turn') throw new Error('prediction_history_invalid')
  const id = predictionHistoryText(raw.id)
  const candidates = getDb().prepare('SELECT id,text,favorite,event FROM prediction_candidates WHERE batch_id=? ORDER BY ordinal').all(id)
    .map(value => {
      if (!value || typeof value !== 'object' || !('id' in value) || !('text' in value)
        || !('favorite' in value) || !('event' in value)) throw new Error('prediction_history_invalid')
      return {
        id: predictionHistoryText(value.id), text: predictionHistoryText(value.text), favorite: value.favorite === 1,
        ...(value.event !== null && { event: decodePredictionEvent(value.event) }),
      }
    })
  return {
    id, requestId: predictionHistoryText(raw.request_id), anchorId: owner.anchorId, mode: raw.mode,
    model: predictionHistoryText(raw.model), source: predictionHistoryText(raw.source), createdAt: raw.created_at,
    ...(raw.direction !== null && { direction: predictionHistoryText(raw.direction) }),
    candidates, restorable: raw.mode === 'next_turn' && (owner.checkpoint ?? null) === raw.checkpoint
      && candidates.length > 0 && !candidates.some(item => item.event && item.event !== 'shown' && item.event !== 'switched'),
  }
}

export function savePredictionBatch(owner: PredictionHistoryOwner, input: NewBatch): PredictionBatch {
  const db = getDb()
  return db.transaction(() => {
    const id = randomUUID()
    const result = db.prepare(`INSERT INTO prediction_batches
      (id, owner_key, session_id, anchor_id, anchor_version, checkpoint, request_id, created_at, mode, model, source, direction)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_key,request_id) DO NOTHING`)
      .run(id, ...key(owner), owner.checkpoint ?? null, input.requestId, Date.now(),
        input.mode, input.model, input.source, input.direction ?? null)
    if (result.changes) {
      const insert = db.prepare('INSERT INTO prediction_candidates(id,batch_id,ordinal,text,favorite) VALUES(?,?,?,?,?)')
      for (const [index, text] of [...new Set(input.candidates)].entries()) {
        insert.run(randomUUID(), id, index, predictionHistoryText(text), input.favorite ? 1 : 0)
      }
    }
    const batch = decodeBatch(owner, db.prepare('SELECT * FROM prediction_batches WHERE ' + scope + ' AND request_id=?')
      .get(...key(owner), input.requestId))
    if (!batch.candidates.length) throw new Error('prediction_history_empty')
    return batch
  })()
}

export function readPredictionHistory(owner: PredictionHistoryOwner, query: PredictionQuery = {}): PredictionPage {
  const db = getDb()
  return db.transaction(() => {
    const limit = query.limit ?? 20
    const rows = db.prepare('SELECT * FROM prediction_batches WHERE ' + scope + ' AND sequence < ? ORDER BY sequence DESC LIMIT ?')
      .all(...key(owner), query.before ?? Number.MAX_SAFE_INTEGER, limit + 1)
    const batches: PredictionBatch[] = []
    let cursor: number | undefined
    for (const row of rows.slice(0, limit)) {
      if (row && typeof row === 'object' && 'sequence' in row && typeof row.sequence === 'number') cursor = row.sequence
      try { batches.push(decodeBatch(owner, row)) }
      catch { /* Leave damaged rows intact without losing other batches. */ }
    }
    return { batches, ...(rows.length > limit && { before: cursor }) }
  }).deferred()
}

export function changePredictionHistory(owner: PredictionHistoryOwner, change: PredictionChange): void {
  const db = getDb()
  db.transaction(() => {
    const args = key(owner)
    if (change.action === 'clear') {
      db.prepare('DELETE FROM prediction_batches WHERE ' + scope).run(...args)
      return
    }
    if (change.action === 'delete_batch') {
      db.prepare('DELETE FROM prediction_batches WHERE ' + scope + ' AND id=?').run(...args, change.id)
      return
    }
    const match = ' WHERE id=? AND batch_id IN (SELECT id FROM prediction_batches WHERE ' + scope + ')'
    if (change.action === 'favorite') {
      db.prepare('UPDATE prediction_candidates SET favorite=?' + match).run(change.value ? 1 : 0, change.id, ...args)
    } else if (change.action === 'observe') {
      const changed = db.prepare('UPDATE prediction_candidates SET event=?' + match
        + (change.event === 'shown' || change.event === 'switched' ? " AND COALESCE(event,'shown') IN ('shown','switched')" : ''))
        .run(change.event, change.id, ...args)
      if (!changed.changes && (change.event === 'accepted' || change.event === 'partial')) {
        throw new Error('prediction_history_stale')
      }
      if (changed.changes && change.event === 'switched') {
        // Keep one unambiguous cursor for restart. Usage events have an independent ledger.
        db.prepare(`UPDATE prediction_candidates SET event='shown' WHERE event='switched' AND id<>?
          AND batch_id=(SELECT batch_id FROM prediction_candidates WHERE id=?)`).run(change.id, change.id)
      }
    } else {
      db.prepare('DELETE FROM prediction_candidates' + match).run(change.id, ...args)
      db.prepare('DELETE FROM prediction_batches WHERE ' + scope +
        ' AND NOT EXISTS (SELECT 1 FROM prediction_candidates WHERE batch_id=prediction_batches.id)').run(...args)
    }
  })()
}

export function clearPredictionOwner(ownerKey: string) {
  getDb().prepare('DELETE FROM prediction_batches WHERE owner_key=?').run(ownerKey)
}
