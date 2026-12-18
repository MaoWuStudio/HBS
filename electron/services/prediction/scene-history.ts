// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HbsPredictionScene } from '@hongbaoshu/frontend-api/plugin'
import { decodePredictionChange, decodePredictionQuery } from '@shared/agents/predictionHistory'
import { getDb, getSessionMetadata, hasInitializedDatabase } from '../persistence/database/app-database'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { HIDDEN_DELEGATION_SQL, STORED_CALL_ID_SQL } from '../voice/stored-voice-metadata-sql'
import { predictionPersistenceAllowed } from './prediction-location'
import {
  changePredictionHistory, clearPredictionOwner, readPredictionHistory, savePredictionBatch, type PredictionHistoryOwner,
} from './prediction-history-store'

/** Only verified, current Secretary contacts may retain independent live reply slots. */
export function secretaryReplyOwner(scene?: HbsPredictionScene) {
  const id = scene?.instanceId
  if (!id || !scene.objectId || scene.inputTarget !== 'reply' || !hasInitializedDatabase()) return
  const metadata = getSessionMetadata(id)
  if (!metadata || metadata.secretaryBackground || metadata.trashedAt != null || metadata.trashKind || metadata.archivedAt != null) return
  if (getDb().prepare(`SELECT 1 FROM secretary_sessions WHERE id=? AND
    ((slot='chief' OR slot LIKE 'topic:%') AND id=? OR slot='specialist:' || ?)`).get(id, scene.objectId, scene.objectId)) {
    return { id, metadata }
  }
}

export function sceneOwner(scope: { installationId: string; installedAt?: string; secretary?: boolean },
  space?: string, scene?: HbsPredictionScene): PredictionHistoryOwner | undefined {
  if (!space || !scene?.objectId || !scene.stateVersion || !scene.inputTarget || !hasInitializedDatabase()) return
  const ownerKey = createHash('sha256').update(JSON.stringify(['scene', scope.installationId, scope.installedAt, space])).digest('hex')
  const anchorId = scene.anchorId ?? scene.objectId
  if (!scope.secretary) return { ownerKey, anchorId, version: scene.stateVersion }
  // Only the bundled app with a current Assistant Hub grant may bind a real conversation.
  const contact = secretaryReplyOwner(scene)
  if (!contact || !scene.anchorId || !predictionPersistenceAllowed(contact.metadata)) return
  const sessionId = contact.id
  const db = getDb()
  if (db.prepare('SELECT 1 FROM secretary_message_flags WHERE session=? AND id=? AND hidden<>0').get(sessionId, anchorId)) return
  const stamp = db.prepare(`SELECT timestamp,content,metadata FROM messages WHERE session_id=? AND id=? AND role='assistant' AND is_complete=1
    AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND NOT (${HIDDEN_DELEGATION_SQL}) AND (${STORED_CALL_ID_SQL}) IS NULL
    AND NOT EXISTS (SELECT 1 FROM secretary_rich r WHERE r.session=messages.session_id AND
      (r.id=messages.id OR r.kind='call' AND messages.id='secretary-report:' || r.id))
    UNION ALL SELECT at,payload,NULL FROM secretary_rich WHERE session=? AND id=? AND role='assistant'`)
    .get(sessionId, anchorId, sessionId, anchorId)
  if (!stamp) return
  return { ownerKey, anchorId, sessionId, version: createHash('sha256').update(JSON.stringify(stamp)).digest('hex') }
}

export interface CompletionBookmark {
  owner: PredictionHistoryOwner
  operation: string
  candidates: readonly string[]
  model: string
}

export function sceneHistory(owner: PredictionHistoryOwner, query: unknown, change: unknown,
  bookmark: (id: string) => CompletionBookmark | undefined) {
  const page = decodePredictionQuery(query)
  if (change !== undefined) {
    if (change && typeof change === 'object' && 'action' in change && change.action === 'clear_object') {
      clearPredictionOwner(owner.ownerKey)
    } else if (change && typeof change === 'object' && 'action' in change && change.action === 'bookmark') {
      const input = 'receiptId' in change && typeof change.receiptId === 'string' && bookmark(change.receiptId)
      const index = 'index' in change && typeof change.index === 'number' ? change.index : -1
      if (!input || !Number.isSafeInteger(index) || !input.candidates[index]
        || JSON.stringify(input.owner) !== JSON.stringify(owner)) throw new Error('Prediction receipt expired.')
      savePredictionBatch(owner, { requestId: input.operation + ':' + index, candidates: [input.candidates[index]],
        mode: 'completion', model: input.model, favorite: true, source: owner.sessionId ? 'secretary' : 'plugin' })
    } else changePredictionHistory(owner, decodePredictionChange(change))
  }
  const { batches, before } = readPredictionHistory(owner, page)
  return { batches: batches.map(({ id, createdAt, candidates, mode, restorable }) =>
    ({ id, createdAt, candidates, mode, restorable: restorable && mode === 'next_turn' })), ...(before && { before }) }
}
