// SPDX-License-Identifier: MPL-2.0
export const HANDOFF_CHANNEL = 'chat:session-handoff'
export type HandoffMode = 'record' | 'compact' | 'continue'
export type HandoffRequest =
  | { type: 'inspect'; sessionId: string; focus?: string }
  | { type: 'execute'; sessionId: string; operationId: string; planId: string; mode: HandoffMode; focus?: string }
  | { type: 'cancel'; sessionId: string; operationId: string }
  | { type: 'edit'; sessionId: string; operationId: string; version: number; text: string }

export const handoffStates = [
  'waiting', 'generating', 'prepared', 'saved', 'compacted', 'resuming', 'resumed',
  'not_viable', 'unchanged', 'stale', 'cancelled', 'unknown', 'failed',
] as const
export type HandoffState = typeof handoffStates[number]

export interface HandoffEntry {
  operationId: string
  createdAt: number
  mode: HandoffMode
  state: HandoffState
  reason?: string
  sourceMessageCount: number
  sourceStart: number
  sourceRevision: number
  sourceIds: string[]
  previousCheckpoint?: string
  originalTurnId?: string
  checkpointId?: string
  goalId?: string
  model: string
  focus: string
  before?: number
  after?: number
  batches?: number
  attempts?: number
  reusedFrom?: string
  versions: { text: string; version: number; createdAt: number }[]
}

export interface HandoffView {
  sessionId: string
  entries: HandoffEntry[]
  plan?: {
    id: string
    model: string
    instruction: string
    estimate: number
    sourceMessageCount: number
    sourceStart: number
    previousCheckpoint?: string
    reusable?: string
    waiting: boolean
    goalId?: string
    interrupted?: boolean
  }
  error?: string
}

export function parseHandoffRequest(input: unknown): HandoffRequest | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const { sessionId, type, focus, operationId, planId, mode, version, text } = input as Record<string, unknown>
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.includes('\0')) return null
  if (focus !== undefined && typeof focus !== 'string') return null
  const focusFields = focus?.trim() ? { focus: focus.trim() } : {}
  if (type === 'inspect') return { type, sessionId, ...focusFields }
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.includes('\0')) return null
  if (type === 'cancel') return { type, sessionId, operationId }
  if (type === 'execute' && typeof planId === 'string' && planId
      && (mode === 'record' || mode === 'compact' || mode === 'continue')) {
    return { type, sessionId, operationId, planId, mode, ...focusFields }
  }
  if (type === 'edit' && typeof text === 'string' && text.trim()
      && typeof version === 'number' && Number.isSafeInteger(version) && version > 0) {
    return { type, sessionId, operationId, version, text }
  }
  return null
}
