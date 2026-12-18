// SPDX-License-Identifier: MPL-2.0
import type { HbsApprovalReviewDiagnostics, HbsApprovalReviewEffort, HbsApprovalReviewStage } from '@shared/permissions/approvalReview'
import { bindApprovalReviewDiagnostics } from './approval-review-display'
import { APPROVAL_TOKEN_FIELDS, projectApprovalTokenUsage, type ApprovalModelUsage } from '@shared/permissions/approvalReviewUsage'

/** Private completion telemetry; never passed to a Provider. */
export interface ApprovalReviewerProgress {
  readonly stage?: HbsApprovalReviewStage
  readonly reasoningEffort?: HbsApprovalReviewEffort
  readonly responseObserved?: boolean
  readonly modelStepStarted?: boolean
  readonly toolStarted?: boolean
  readonly sessionMode?: HbsApprovalReviewDiagnostics['sessionMode']
  readonly preparationMs?: number
  readonly reusedTurns?: number
  readonly modelUsage?: Pick<ApprovalModelUsage, 'modelRequestId' | 'phase'> & Partial<Pick<ApprovalModelUsage, 'tokens' | 'final'>>
}

export function createApprovalReviewDiagnostics(input: {
  invocationId: string; provider: string; model?: string; signal?: AbortSignal
}) {
  const startedAt = performance.now()
  const report = bindApprovalReviewDiagnostics(input.invocationId)
  let stageStartedAt = startedAt
  let stage: HbsApprovalReviewStage = 'preparing'
  let reasoningEffort: HbsApprovalReviewEffort = 'provider_default'
  let firstResponseMs: number | undefined
  let attempt = 0
  let modelSteps = 0
  let toolCalls = 0
  let retryReason: HbsApprovalReviewDiagnostics['retryReason']
  let sessionMode: HbsApprovalReviewDiagnostics['sessionMode']
  let preparationMs: number | undefined
  let reusedTurns: number | undefined
  const stageMs: Record<HbsApprovalReviewStage, number> = { preparing: 0, sampling: 0, investigating: 0, finalizing: 0 }
  let finished = false
  const modelUsage = new Map<string, ApprovalModelUsage>()
  const elapsed = (from: number, to = performance.now()) => Math.max(0, Math.round(to - from))
  const publish = () => {
    const now = performance.now()
    report({
      provider: input.provider, ...(input.model ? { model: input.model } : {}), reasoningEffort,
      attempt, stage, elapsedMs: elapsed(startedAt, now),
      stageMs: { ...stageMs, [stage]: stageMs[stage] + elapsed(stageStartedAt, now) },
      ...(firstResponseMs === undefined ? {} : { firstResponseMs }), modelSteps, toolCalls,
      ...(retryReason ? { retryReason } : {}),
      ...(sessionMode ? { sessionMode } : {}),
      ...(preparationMs === undefined ? {} : { preparationMs }),
      ...(reusedTurns === undefined ? {} : { reusedTurns }),
      modelUsage: [...modelUsage.values()],
    })
  }
  const progress = (update: Readonly<ApprovalReviewerProgress>, sampleAttempt = attempt) => {
    if (finished) return
    if (update.modelUsage) {
      const sample = update.modelUsage
      const prior = modelUsage.get(sample.modelRequestId)
      const tokens = { ...prior?.tokens, ...projectApprovalTokenUsage(sample.tokens) }
      const final = prior?.final === true || sample.final === true
      if (prior && Object.keys(update).length === 1 && prior.final === final
        && APPROVAL_TOKEN_FIELDS.every(field => prior.tokens[field] === tokens[field])) return
      modelUsage.set(sample.modelRequestId, { modelRequestId: sample.modelRequestId, attempt: sampleAttempt, phase: sample.phase,
        provider: input.provider, ...(input.model ? { model: input.model } : {}),
        tokens, final })
    }
    const now = performance.now()
    if (update.stage && update.stage !== stage) {
      stageMs[stage] += elapsed(stageStartedAt, now)
      stage = update.stage
      stageStartedAt = now
    }
    if (update.reasoningEffort) reasoningEffort = update.reasoningEffort
    if (update.responseObserved && firstResponseMs === undefined) firstResponseMs = elapsed(startedAt, now)
    if (update.modelStepStarted) modelSteps += 1
    if (update.toolStarted) toolCalls += 1
    if (update.sessionMode) sessionMode = update.sessionMode
    if (update.preparationMs !== undefined) preparationMs = update.preparationMs
    if (update.reusedTurns !== undefined) reusedTurns = update.reusedTurns
    publish()
  }
  const finish = () => {
    if (finished) return
    publish()
    finished = true
    input.signal?.removeEventListener('abort', finish)
  }
  // Flush before the caller's cancellation race closes the display capture.
  input.signal?.addEventListener('abort', finish, { once: true })
  if (input.signal?.aborted) finish()
  return {
    progress,
    forAttempt: (number: number) => (update: Readonly<ApprovalReviewerProgress>) => progress(update, number),
    beginAttempt(number: number, reason?: HbsApprovalReviewDiagnostics['retryReason']) {
      if (finished) return
      attempt = number
      retryReason = reason
      progress({ stage: 'preparing' })
    },
    finish,
  }
}
