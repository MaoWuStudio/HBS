// SPDX-License-Identifier: MPL-2.0
import { decodeDraftEstimate, decodeReviewMedia, type DraftEstimate, type ReviewMedia } from './predictionFacts'
import { parsePredictionOverrides, parsePredictionPolicy, type PredictionPolicy } from './predictionPolicy'

export const INSTRUCTION_PREDICTION_CHANNELS = {
  ledger: 'instruction-prediction:ledger',
  review: 'instruction-prediction:review',
  preview: 'instruction-prediction:preview',
  getState: 'instruction-prediction:get-state',
  updateSettings: 'instruction-prediction:update-settings',
  saveProfile: 'instruction-prediction:save-profile',
  summarizeProfile: 'instruction-prediction:summarize-profile',
  predict: 'instruction-prediction:predict',
  cancel: 'instruction-prediction:cancel',
  recordSignal: 'instruction-prediction:record-signal',
  changed: 'instruction-prediction:changed',
} as const

export interface InstructionPredictionModelSelection {
  readonly provider: string
  readonly model: string
}

export interface InstructionPredictionSettings {
  readonly policy?: PredictionPolicy
  readonly overrides?: Record<string, PredictionPolicy>
  readonly enabled: boolean
  readonly autoTriggerAfterTurn: boolean
  readonly showComposerButton: boolean
  readonly modelSelection: InstructionPredictionModelSelection | null
  readonly profileAutoUpdateEnabled: boolean
  readonly profileAutoUpdateThreshold: number
}

export interface InstructionPredictionSettingsPatch {
  readonly policy?: PredictionPolicy
  readonly overrides?: Record<string, PredictionPolicy>
  readonly expectedSettings?: InstructionPredictionSettings
  readonly enabled?: boolean
  readonly autoTriggerAfterTurn?: boolean
  readonly showComposerButton?: boolean
  readonly modelSelection?: InstructionPredictionModelSelection | null
  readonly profileAutoUpdateEnabled?: boolean
  readonly profileAutoUpdateThreshold?: number
}

export const DEFAULT_INSTRUCTION_PREDICTION_SETTINGS: InstructionPredictionSettings = Object.freeze({
  enabled: true,
  autoTriggerAfterTurn: false,
  showComposerButton: true,
  modelSelection: null,
  profileAutoUpdateEnabled: false,
  profileAutoUpdateThreshold: 20,
})

export interface InstructionPredictionProfileSnapshot {
  readonly content: string
  readonly updatedAt: string | null
  readonly pendingSignalCount: number
  readonly totalSignalCount: number
  /** Totals since the last explicit record deletion. totalSignalCount is the number still retained. */
  readonly summarizedSignalCount?: number
  readonly discardedSignalCount?: number
  readonly localOnly?: boolean
  readonly canRestore?: boolean
}

export interface InstructionPredictionStateSnapshot {
  readonly scope?: string
  readonly settings: InstructionPredictionSettings
  readonly profile: InstructionPredictionProfileSnapshot
}

export type InstructionPredictionMode = 'next_turn' | 'completion'
export type InstructionPredictionTrigger = 'manual' | 'auto_after_turn'

export interface InstructionPredictionFallbackModel {
  readonly provider?: string
  readonly model?: string
  readonly backendType?: string
}

export interface InstructionPredictionRequest {
  readonly directionHint?: string
  readonly excludeCandidates?: readonly string[]
  readonly estimate?: DraftEstimate
  readonly review?: 'deep'
  readonly media?: ReviewMedia
  readonly requestId: string
  readonly sessionId: string | null
  readonly workspaceId?: string | null
  readonly workspacePath?: string | null
  readonly draftText: string
  readonly trigger: InstructionPredictionTrigger
  readonly fallbackModel?: InstructionPredictionFallbackModel | null
}

export type InstructionPredictionResult =
  | {
    readonly status: 'ok'
    readonly requestId: string
    readonly mode: InstructionPredictionMode
    readonly candidates: readonly string[]
    readonly modelUsed: InstructionPredictionModelSelection
    readonly receipt?: string
    readonly history?: { anchorId: string; candidateIds: string[]; proofs?: string[]; model: string }
    readonly diagnostics?: string[]
  }
  | {
    readonly status: 'empty'
    readonly requestId: string
  }
  | {
    readonly status: 'cancelled'
    readonly requestId: string
  }
  | {
    readonly status: 'error'
    readonly requestId: string
    readonly code: string
    readonly message: string
  }

export type InstructionPredictionFeedbackOutcome =
  | 'accepted_exact'
  | 'accepted_edited'
  | 'dismissed'

export interface InstructionPredictionFeedbackSignal {
  readonly outcome: InstructionPredictionFeedbackOutcome
  readonly suggestedText: string
  readonly candidateId?: string
  readonly insertionStart?: number
  readonly insertedText?: string
  readonly partial?: boolean
  readonly reason?: string
}

export interface PredictionOrigin {
  readonly source: 'typed' | 'paste' | 'voice' | 'prediction' | 'unknown'
  readonly start: number
  readonly end: number
}

export interface InstructionPredictionSignalInput {
  readonly sessionId?: string | null
  readonly previousAssistantSummary?: string | null
  readonly userMessage: string
  readonly feedback?: InstructionPredictionFeedbackSignal | null
  readonly origins?: readonly PredictionOrigin[]
}

export interface InstructionPredictionSummarizeRequest {
  readonly rebuild?: boolean
  readonly workspacePath?: string | null
  /** Set only by the host timer. */
  readonly automatic?: boolean
  /** Derived from the records and any earlier summary, never from the renderer. */
  readonly forceLocalOnly?: boolean
  readonly sessionId?: string | null
  readonly fallbackModel?: InstructionPredictionFallbackModel | null
}

export type InstructionPredictionSummarizeResult =
  | {
    readonly ok: true
    readonly profile: InstructionPredictionProfileSnapshot
  }
  | {
    readonly ok: false
    readonly code: string
    readonly message: string
  }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSafeIdentifier(value: unknown, maxLength = 256): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || /[\0\r\n]/u.test(trimmed)) return null
  return trimmed
}

export function normalizeInstructionPredictionModelSelection(
  raw: unknown,
): InstructionPredictionModelSelection | null {
  if (raw === null || raw === undefined) return null
  if (!isPlainObject(raw)) return null
  const provider = normalizeSafeIdentifier(raw.provider, 128)
  const model = normalizeSafeIdentifier(raw.model, 256)
  if (!provider || !model) return null
  return { provider, model }
}

export function validateInstructionPredictionModelSelection(
  raw: unknown,
): InstructionPredictionModelSelection | null {
  if (raw === null) return null
  if (!isPlainObject(raw) || Object.keys(raw).some((key) => key !== 'provider' && key !== 'model')) {
    throw new TypeError('instruction_prediction_model_selection_invalid')
  }
  const normalized = normalizeInstructionPredictionModelSelection(raw)
  if (!normalized) {
    throw new TypeError('instruction_prediction_model_selection_invalid')
  }
  return normalized
}

export function normalizeInstructionPredictionThreshold(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_INSTRUCTION_PREDICTION_SETTINGS.profileAutoUpdateThreshold
  }
  return Math.max(5, Math.min(200, Math.round(raw)))
}

export function normalizeInstructionPredictionSettings(
  raw: unknown,
): InstructionPredictionSettings {
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_INSTRUCTION_PREDICTION_SETTINGS }
  }
  return {
    ...(raw.policy !== undefined && { policy: parsePredictionPolicy(raw.policy) }),
    ...(raw.overrides !== undefined && { overrides: parsePredictionOverrides(raw.overrides) }),
    enabled: typeof raw.enabled === 'boolean'
      ? raw.enabled
      : DEFAULT_INSTRUCTION_PREDICTION_SETTINGS.enabled,
    autoTriggerAfterTurn: typeof raw.autoTriggerAfterTurn === 'boolean'
      ? raw.autoTriggerAfterTurn
      : DEFAULT_INSTRUCTION_PREDICTION_SETTINGS.autoTriggerAfterTurn,
    showComposerButton: typeof raw.showComposerButton === 'boolean'
      ? raw.showComposerButton
      : DEFAULT_INSTRUCTION_PREDICTION_SETTINGS.showComposerButton,
    modelSelection: normalizeInstructionPredictionModelSelection(raw.modelSelection),
    profileAutoUpdateEnabled: typeof raw.profileAutoUpdateEnabled === 'boolean'
      ? raw.profileAutoUpdateEnabled
      : DEFAULT_INSTRUCTION_PREDICTION_SETTINGS.profileAutoUpdateEnabled,
    profileAutoUpdateThreshold: normalizeInstructionPredictionThreshold(raw.profileAutoUpdateThreshold),
  }
}

export function patchInstructionPredictionSettings(
  current: unknown,
  rawPatch: unknown,
): InstructionPredictionSettings {
  if (!isPlainObject(rawPatch)) {
    throw new TypeError('instruction_prediction_settings_patch_invalid')
  }
  const base = normalizeInstructionPredictionSettings(current)
  let next: InstructionPredictionSettings = { ...base }

  for (const [key, value] of Object.entries(rawPatch)) {
    if (key === 'expectedSettings') {
      if (JSON.stringify(base) !== JSON.stringify(normalizeInstructionPredictionSettings(value))) throw new Error('预测设置已变更，请刷新后重试。')
    } else if (key === 'policy') next = { ...next, policy: value === null ? undefined : parsePredictionPolicy(value) }
    else if (key === 'overrides') next = { ...next, overrides: parsePredictionOverrides(value) }
    else if (key === 'enabled' || key === 'autoTriggerAfterTurn' || key === 'showComposerButton' || key === 'profileAutoUpdateEnabled') {
      if (typeof value !== 'boolean') {
        throw new TypeError(`instruction_prediction_${key}_invalid`)
      }
      next = { ...next, [key]: value }
    } else if (key === 'modelSelection') {
      next = { ...next, modelSelection: validateInstructionPredictionModelSelection(value) }
    } else if (key === 'profileAutoUpdateThreshold') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 5 || value > 200) {
        throw new TypeError('instruction_prediction_threshold_invalid')
      }
      next = { ...next, profileAutoUpdateThreshold: Math.round(value) }
    } else {
      throw new TypeError(`instruction_prediction_unknown_field:${key}`)
    }
  }
  return next
}

function parseFallbackModel(raw: unknown): InstructionPredictionFallbackModel | null {
  if (raw === null || raw === undefined) return null
  if (!isPlainObject(raw)) return null
  const provider = normalizeSafeIdentifier(raw.provider, 128) ?? undefined
  const model = normalizeSafeIdentifier(raw.model, 256) ?? undefined
  const backendType = normalizeSafeIdentifier(raw.backendType, 64) ?? undefined
  if (!provider && !model && !backendType) return null
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(backendType ? { backendType } : {}),
  }
}

export function parseInstructionPredictionRequest(raw: unknown): InstructionPredictionRequest {
  if (!isPlainObject(raw)) {
    throw new TypeError('instruction_prediction_request_invalid')
  }
  const requestId = normalizeSafeIdentifier(raw.requestId, 128)
  if (!requestId) {
    throw new TypeError('instruction_prediction_request_id_invalid')
  }
  const sessionId = raw.sessionId === null || raw.sessionId === undefined
    ? null
    : normalizeSafeIdentifier(raw.sessionId, 256)
  if (raw.sessionId !== null && raw.sessionId !== undefined && !sessionId) {
    throw new TypeError('instruction_prediction_session_id_invalid')
  }
  const workspaceId = raw.workspaceId === null || raw.workspaceId === undefined
    ? null
    : normalizeSafeIdentifier(raw.workspaceId, 256)
  const workspacePath = typeof raw.workspacePath === 'string' && raw.workspacePath.trim() && !raw.workspacePath.includes('\0')
    ? raw.workspacePath.trim()
    : null
  if (typeof raw.draftText !== 'string' || raw.draftText.includes('\0')) {
    throw new TypeError('instruction_prediction_draft_invalid')
  }
  if (raw.directionHint !== undefined && (typeof raw.directionHint !== 'string' || raw.directionHint.includes('\0'))
    || raw.excludeCandidates !== undefined && (!Array.isArray(raw.excludeCandidates)
      || !raw.excludeCandidates.every(text => typeof text === 'string' && !text.includes('\0')))) {
    throw new TypeError('instruction_prediction_direction_invalid')
  }
  const trigger = raw.trigger === 'auto_after_turn' ? 'auto_after_turn' : raw.trigger === 'manual' ? 'manual' : null
  if (raw.media !== undefined && (trigger !== 'manual' || raw.review !== 'deep')) throw new TypeError('prediction_media_invalid')
  if (!trigger) {
    throw new TypeError('instruction_prediction_trigger_invalid')
  }
  return {
    requestId,
    sessionId,
    workspaceId,
    workspacePath,
    draftText: raw.draftText,
    ...(typeof raw.directionHint === 'string' && raw.directionHint.trim() && { directionHint: raw.directionHint.trim() }),
    ...(Array.isArray(raw.excludeCandidates) && { excludeCandidates: [...new Set<string>(raw.excludeCandidates)] }),
    trigger,
    fallbackModel: parseFallbackModel(raw.fallbackModel),
    ...(raw.estimate !== undefined && { estimate: decodeDraftEstimate(raw.estimate) }),
    ...(trigger === 'manual' && raw.review === 'deep' && { review: 'deep' }),
    ...(raw.media !== undefined && { media: decodeReviewMedia(raw.media) }),
  }
}

export function parsePredictionOrigins(raw: unknown, text: string): PredictionOrigin[] | undefined {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new TypeError('prediction_origins_invalid')
  const start = text.length - text.trimStart().length
  const stop = text.trimEnd().length
  let cursor = 0
  const origins: PredictionOrigin[] = []
  for (const row of raw) {
    if (!isPlainObject(row) || row.start !== cursor || typeof row.end !== 'number' || !Number.isSafeInteger(row.end)
      || row.end <= cursor || row.end > text.length
      || typeof row.source !== 'string' || !['typed', 'paste', 'voice', 'prediction', 'unknown'].includes(row.source)) {
      throw new TypeError('prediction_origins_invalid')
    }
    const from = Math.max(start, cursor), to = Math.min(stop, row.end)
    if (from < to) origins.push({ source: row.source as PredictionOrigin['source'], start: from - start, end: to - start })
    cursor = row.end
  }
  if (cursor !== text.length) throw new TypeError('prediction_origins_invalid')
  return origins
}

export function parseInstructionPredictionSignalInput(raw: unknown): InstructionPredictionSignalInput {
  if (!isPlainObject(raw) || typeof raw.userMessage !== 'string') {
    throw new TypeError('instruction_prediction_signal_invalid')
  }
  const userMessage = raw.userMessage.trim()
  if (!userMessage || userMessage.includes('\0')) {
    throw new TypeError('instruction_prediction_signal_empty')
  }
  const sessionId = normalizeSafeIdentifier(raw.sessionId, 256)
  if (raw.sessionId != null && !sessionId) throw new TypeError('instruction_prediction_session_invalid')
  const origins = parsePredictionOrigins(raw.origins, raw.userMessage)
  const previousAssistantSummary = typeof raw.previousAssistantSummary === 'string' && !raw.previousAssistantSummary.includes('\0')
    ? raw.previousAssistantSummary.trim().slice(0, 320)
    : null

  let feedback: InstructionPredictionFeedbackSignal | null = null
  if (isPlainObject(raw.feedback)) {
    const outcome = raw.feedback.outcome
    const suggestedText = typeof raw.feedback.suggestedText === 'string' && !raw.feedback.suggestedText.includes('\0')
      ? raw.feedback.suggestedText.trim().slice(0, 400)
      : ''
    if (
      (outcome === 'accepted_exact' || outcome === 'accepted_edited' || outcome === 'dismissed')
      && suggestedText
    ) {
      const { candidateId, insertionStart, insertedText, partial, reason } = raw.feedback
      feedback = {
        outcome, suggestedText,
        ...(typeof candidateId === 'string' && normalizeSafeIdentifier(candidateId) && { candidateId }),
        ...(typeof insertionStart === 'number' && Number.isSafeInteger(insertionStart) && insertionStart >= 0 && { insertionStart }),
        ...(typeof insertedText === 'string' && !insertedText.includes('\0') && { insertedText }),
        ...(partial === true && { partial }),
        ...(typeof reason === 'string' && reason.trim() && !reason.includes('\0') && { reason: reason.trim() }),
      }
    }
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(previousAssistantSummary ? { previousAssistantSummary } : {}),
    userMessage,
    ...(origins && { origins }),
    ...(feedback ? { feedback } : {}),
  }
}

export function parseInstructionPredictionSummarizeRequest(
  raw: unknown,
): InstructionPredictionSummarizeRequest {
  if (raw === null || raw === undefined) return {}
  if (!isPlainObject(raw)) {
    throw new TypeError('instruction_prediction_summarize_request_invalid')
  }
  const sessionId = normalizeSafeIdentifier(raw.sessionId, 256)
  const fallbackModel = parseFallbackModel(raw.fallbackModel)
  if (raw.sessionId != null && !sessionId) throw new TypeError('instruction_prediction_session_invalid')
  const workspacePath = typeof raw.workspacePath === 'string' && raw.workspacePath.trim() && !raw.workspacePath.includes('\0')
    ? raw.workspacePath.trim() : null
  return {
    ...(workspacePath ? { workspacePath } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(fallbackModel ? { fallbackModel } : {}),
  }
}
