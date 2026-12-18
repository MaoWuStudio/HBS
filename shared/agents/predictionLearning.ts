// SPDX-License-Identifier: MPL-2.0
import { parseInstructionPredictionSummarizeRequest, type InstructionPredictionFeedbackSignal, type InstructionPredictionProfileSnapshot, type PredictionOrigin,
  type InstructionPredictionSummarizeRequest } from './instructionPrediction'

export type PredictionLearningKind = 'global' | 'workspace' | 'session'
export type PredictionLearningDeletion = 'profile' | 'records' | 'all'
export type PredictionLearningRequest = Omit<InstructionPredictionSummarizeRequest, 'automatic'> & {
  kind: PredictionLearningKind
} & (
  | { action: 'inspect' | 'details' }
  | { action: 'save'; content: string; version: string }
  | { action: 'clear'; part: PredictionLearningDeletion; version: string }
  | { action: 'summarize'; version: string }
  | { action: 'restore'; version: string }
  | { action: 'reason'; version: string; id: string; reason: string }
)

export interface PredictionLearningReview {
  profile: InstructionPredictionProfileSnapshot
  scope: string
  version: string
  active: boolean
  target: string
  batchSize: number
  estimate?: number
  unavailable?: string
  preview?: { systemPrompt: string; userPrompt: string }
  records?: readonly {
    id?: string
    origins?: readonly PredictionOrigin[]
    localOnly?: boolean
    inBatch: boolean
    previousAssistantSummary?: string
    userMessage: string
    feedback?: InstructionPredictionFeedbackSignal
  }[]
}

export function parsePredictionLearningRequest(raw: unknown): PredictionLearningRequest {
  if (raw && typeof raw === 'object' && 'kind' in raw && 'action' in raw &&
    (raw.kind === 'global' || raw.kind === 'workspace' || raw.kind === 'session')) {
    const kind: PredictionLearningKind = raw.kind
    const binding = { ...parseInstructionPredictionSummarizeRequest(raw),
      ...('rebuild' in raw && raw.rebuild === true && { rebuild: true }) }
    const { action } = raw
    if (action === 'inspect' || action === 'details') return { ...binding, kind, action }
    if ('version' in raw && typeof raw.version === 'string' && raw.version) {
      const { version } = raw
      if (action === 'restore') return { ...binding, kind, action, version }
      if (action === 'reason' && 'id' in raw && typeof raw.id === 'string' && 'reason' in raw && typeof raw.reason === 'string'
        && !raw.reason.includes('\0')) return { ...binding, kind, action, id: raw.id, reason: raw.reason.trim(), version }
      if (action === 'summarize') return { ...binding, kind, action, version }
      if (action === 'save' && 'content' in raw && typeof raw.content === 'string' && raw.content.trim() && !raw.content.includes('\0')) {
        return { ...binding, kind, action, version, content: raw.content }
      }
      if (action === 'clear' && 'part' in raw && (raw.part === 'profile' || raw.part === 'records' || raw.part === 'all')) {
        return { ...binding, kind, action, version, part: raw.part }
      }
    }
  }
  throw new TypeError('prediction_learning_request_invalid')
}
