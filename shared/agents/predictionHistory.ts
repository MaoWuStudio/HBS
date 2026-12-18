// SPDX-License-Identifier: MPL-2.0
import type { InstructionPredictionMode } from './instructionPrediction'

export const PREDICTION_HISTORY_CHANNEL = 'instruction-prediction:history'

export type PredictionEvent = 'shown' | 'switched' | 'partial' | 'accepted' | 'dismissed' | 'sent'

export interface PredictionBatch {
  id: string
  requestId: string
  anchorId: string
  createdAt: number
  mode: InstructionPredictionMode
  model: string
  source: string
  direction?: string
  candidates: { id: string; text: string; favorite: boolean; event?: PredictionEvent }[]
  /** Eligible for ghost display, never authorizes execution or submission. */
  restorable: boolean
}

export interface PredictionPage {
  batches: PredictionBatch[]
  before?: number
}

export interface PredictionQuery {
  before?: number
  limit?: number
}

export type PredictionChange =
  | { action: 'favorite'; id: string; value: boolean }
  | { action: 'delete' | 'delete_batch'; id: string }
  | { action: 'clear' }
  | { action: 'observe'; id: string; event: PredictionEvent }

export interface ChatPredictionHistoryRequest {
  sessionId: string
  messageId?: string
  query?: PredictionQuery
  change?: PredictionChange
  /** Explicit local opt-in for a single otherwise ephemeral completion. */
  bookmark?: { requestId: string; text: string; model: string; proof: string }
}

function invalid(): never {
  throw new TypeError('prediction_history_invalid')
}

export function predictionHistoryText(value: unknown): string {
  return typeof value === 'string' && value.trim() && !value.includes('\0') ? value : invalid()
}

export function decodePredictionQuery(raw?: unknown): PredictionQuery {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid()
  const parse = (value: unknown) => value === undefined ? undefined
    : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid()
  return {
    ...('before' in raw && { before: parse(raw.before) }),
    ...('limit' in raw && { limit: parse(raw.limit) }),
  }
}

export function decodePredictionEvent(value: unknown): PredictionEvent {
  return value === 'shown' || value === 'switched' || value === 'partial'
    || value === 'accepted' || value === 'dismissed' || value === 'sent' ? value : invalid()
}

export function decodePredictionChange(raw: unknown): PredictionChange {
  if (!raw || typeof raw !== 'object' || !('action' in raw)) return invalid()
  const action = raw.action
  if (action === 'clear') return { action }
  if (!('id' in raw)) return invalid()
  const id = predictionHistoryText(raw.id)
  if (action === 'delete' || action === 'delete_batch') return { action, id }
  if (action === 'favorite' && 'value' in raw && typeof raw.value === 'boolean') return { action, id, value: raw.value }
  if (action === 'observe' && 'event' in raw) return { action, id, event: decodePredictionEvent(raw.event) }
  return invalid()
}
