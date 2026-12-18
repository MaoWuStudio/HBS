// SPDX-License-Identifier: MPL-2.0
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  decodePredictionChange, decodePredictionQuery, predictionHistoryText, type PredictionPage,
} from '@shared/agents/predictionHistory'
import type { InstructionPredictionRequest, InstructionPredictionResult } from '@shared/agents/instructionPrediction'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { readSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { loadConfig, loadInstructionPredictionSettings } from '../config/config-store'
import { routeStamp } from '../providers/auxiliary-models'
import { getDb } from '../persistence/database/app-database'
import { currentHistoryEntryPosition, getSessionHistoryLineageHead } from '../persistence/database/session-history-lineage'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from '../persistence/database/ordinary-chat-session-admissibility'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase } from '../persistence/database/hbs-harness-storage'
import { predictionLocation, predictionPersistenceAllowed } from './prediction-location'
import {
  changePredictionHistory, clearPredictionOwner, readPredictionHistory, savePredictionBatch, type PredictionHistoryOwner,
} from './prediction-history-store'

const bookmarkKey = randomBytes(32)
const proof = (owner: PredictionHistoryOwner, requestId: string, model: string, text: string) =>
  createHmac('sha256', bookmarkKey).update(JSON.stringify([owner, requestId, model, text])).digest('hex')

function locate(sessionId: string, messageId?: string) {
  const db = getDb()
  const source = inspectOrdinaryChatSessionAdmissibilityInDatabase(db, sessionId)
  if (source.status !== 'admissible') return
  const metadata = source.session.metadata
  const location = predictionLocation(source.session)
  if (!location.allowed || !predictionPersistenceAllowed(metadata)) return
  const policy = predictionSettingsForScope(loadInstructionPredictionSettings(), location.workspacePath, sessionId)
  if (!policy.chatEnabled || !policy.historyEnabled) return
  const select = 'SELECT id,role,history_sequence FROM messages WHERE session_id=? AND ' +
    PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE + " AND role IN ('assistant','user') AND is_complete=1"
  const latest = db.prepare(select + ' ORDER BY history_sequence DESC LIMIT 1').get(sessionId)
  const row = messageId ? db.prepare(select + ' AND id=?').get(sessionId, messageId) : latest
  if (!row || typeof row !== 'object' || !('role' in row) || row.role !== 'assistant'
    || !('id' in row) || typeof row.id !== 'string' || !('history_sequence' in row) || typeof row.history_sequence !== 'number') return
  const position = currentHistoryEntryPosition(db, sessionId, row.id, row.history_sequence)
  if (!position) return
  const current = !!latest && typeof latest === 'object' && 'id' in latest && latest.id === row.id
  const checkpoint = current ? readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase(db, sessionId).at(-1)?.checkpoint.id : null
  const route = readSessionExecutionRoute(metadata)
  const selection = policy.route === 'session' ? undefined : policy.modelSelection
  const provider = selection?.provider ?? route?.apiProvider
  const channel = provider && current ? routeStamp(loadConfig(['providers']), provider, selection?.model ?? route?.model) : null
  const permissions = Object.entries(metadata ?? {}).filter(([name]) => /permission|approval/iu.test(name))
  const owner: PredictionHistoryOwner = {
    ownerKey: 'chat:' + sessionId, sessionId, anchorId: row.id,
    version: JSON.stringify([position.rolloutId, position.endOrdinalExclusive]),
    // Neither provider credentials nor paths are written into candidate history.
    checkpoint: createHash('sha256').update(JSON.stringify([checkpoint, getSessionHistoryLineageHead(db, sessionId),
      location.workspacePath, metadata?.preferredWorkspaceCollectionId, metadata?.agentProfileId, metadata?.agentConfig,
      metadata?.workspaceSlot, metadata?.extensionAssistantApp, metadata?.sessionProfile, permissions, channel, route,
      policy.modelSelection, policy.route, policy.localOnly])).digest('hex'),
  }
  return { current, owner }
}

type Generated = Extract<InstructionPredictionResult, { status: 'ok' }>

/** A completion remains entirely in memory until a user explicitly favorites its suffix. */
export function rememberChatPrediction(request: InstructionPredictionRequest, result: Generated): Generated['history'] {
  if (!request.sessionId || !result.candidates.length) return
  const sessionId = request.sessionId
  return getDb().transaction(() => {
    const target = locate(sessionId)
    if (!target) return
    const { owner } = target
    const model = result.modelUsed.provider + ' · ' + result.modelUsed.model
    const base = { anchorId: owner.anchorId, model }
    if (result.mode === 'completion' || request.draftText.length) {
      return { ...base, candidateIds: [], proofs: result.candidates.map(text => proof(owner, request.requestId, model, text)) }
    }
    const batch = savePredictionBatch(owner, {
      requestId: request.requestId, candidates: result.candidates, model, mode: result.mode,
      source: request.trigger, direction: request.directionHint,
    })
    return { ...base, candidateIds: batch.candidates.map(item => item.id) }
  })()
}

export function chatPredictionHistory(raw: unknown, beforeClear?: (sessionId: string) => void): PredictionPage {
  if (!raw || typeof raw !== 'object' || !('sessionId' in raw)) throw new TypeError('prediction_history_invalid')
  const sessionId = predictionHistoryText(raw.sessionId)
  const messageId = 'messageId' in raw && raw.messageId !== undefined ? predictionHistoryText(raw.messageId) : undefined
  const query = decodePredictionQuery('query' in raw ? raw.query : undefined)
  const change = 'change' in raw && raw.change ? decodePredictionChange(raw.change) : null
  return getDb().transaction(() => {
    // A user can forget the entire chat history after opting out, including orphaned revisions.
    if (change?.action === 'clear' && !messageId) {
      const source = inspectOrdinaryChatSessionAdmissibilityInDatabase(getDb(), sessionId)
      if (source.status === 'admissible' && predictionLocation(source.session).allowed) {
        beforeClear?.(sessionId)
        clearPredictionOwner('chat:' + sessionId)
      }
      return { batches: [] }
    }
    const target = locate(sessionId, messageId)
    if (!target) return { batches: [] }
    const { owner, current } = target
    if ('bookmark' in raw && raw.bookmark) {
      const mark = raw.bookmark
      if (!current || typeof mark !== 'object' || !('text' in mark) || !('model' in mark)
        || !('proof' in mark) || !('requestId' in mark)) throw new Error('prediction_history_stale')
      const text = predictionHistoryText(mark.text)
      const requestId = predictionHistoryText(mark.requestId)
      const model = predictionHistoryText(mark.model)
      if (mark.proof !== proof(owner, requestId, model, text)) throw new Error('prediction_history_stale')
      savePredictionBatch(owner, { requestId: requestId + ':' + createHash('sha256').update(text).digest('hex'), mode: 'completion', source: 'bookmark',
        candidates: [text], model, favorite: true })
    }
    if (change?.action === 'clear' && current) beforeClear?.(sessionId)
    if (change) changePredictionHistory(owner, change)
    if (change?.action === 'observe') return { batches: [] }
    const page = readPredictionHistory(owner, query)
    if (!current) for (const batch of page.batches) batch.restorable = false
    return page
  })()
}

/** Run under the existing history-mutation lease, immediately before resolving the source prefix. */
export function assertPredictionBranch(sessionId: string, messageId: string | undefined, candidateId: string) {
  const db = getDb()
  db.transaction(() => {
    const target = messageId && locate(sessionId, messageId)
    if (!target || !db.prepare(`SELECT 1 FROM prediction_candidates c JOIN prediction_batches b ON c.batch_id=b.id
      WHERE b.owner_key=? AND b.session_id=? AND b.anchor_id=? AND b.anchor_version=? AND c.id=?`)
      .get(target.owner.ownerKey, sessionId, messageId, target.owner.version, candidateId)) throw new Error('prediction_history_stale')
  })()
}
