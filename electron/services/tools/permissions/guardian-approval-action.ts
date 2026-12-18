// SPDX-License-Identifier: MPL-2.0
import type { ResolvedHbsApprovalReviewTurnBinding } from './approval-review-turn-binding';
import { isIssuedHbsApprovalReviewerDecisionForFacts } from './approval-reviewer'
import { reportApprovalReview } from './approval-review-display'
import { describeHbsApprovalReviewerLocalLimit } from '@shared/commands/commandApprovalFailure'
import type {
  HbsApprovalReviewFacts,
  HbsApprovalReviewer,
  HbsApprovalReviewerDecision,
} from './approval-reviewer';

export type HbsGuardianApprovalActionResult =
  | Readonly<{ status: 'completed'; decision: Readonly<HbsApprovalReviewerDecision> }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'failed' }>

/**
 * Shared Main approval-action path for command, MCP, settings, and file-operation
 * Guardian reviews. Cancellation settles without falling back to a user prompt.
 */
export async function reviewHbsGuardianApprovalAction(input: Readonly<{
  reviewer: Readonly<HbsApprovalReviewer>
  facts: Readonly<HbsApprovalReviewFacts>
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>
  signal?: AbortSignal
}>): Promise<HbsGuardianApprovalActionResult> {
  const base = { requestId: input.facts.requestId, rationale: '' }
  reportApprovalReview(input.facts.providerToolCallIdentity, { ...base, state: 'judging' })
  const result = await executeGuardianApprovalAction(input)
  const decision = result.status === 'completed' && isIssuedHbsApprovalReviewerDecisionForFacts(result.decision, input.facts) ? result.decision : undefined
  const completed = decision?.status === 'completed'
  const localStreamFailure = decision?.reviewerFailure && describeHbsApprovalReviewerLocalLimit(decision.reviewerFailure.code)
  reportApprovalReview(input.facts.providerToolCallIdentity, {
    ...base,
    state: completed ? decision.decision === 'approve' && decision.authorizationDisposition !== 'explicitly_denied' ? 'allowed' : 'denied' : 'incomplete',
    rationale: completed ? decision.rationale : '',
    ...(!completed && localStreamFailure ? { reviewerFailure: decision!.reviewerFailure } : {}),
    ...(!completed ? { incomplete: result.status === 'cancelled' ? 'aborted' : decision?.status === 'timed_out' ? 'timed_out' : 'failed_closed' } : {}),
  })
  return result
}

async function executeGuardianApprovalAction(input: Readonly<{
  reviewer: Readonly<HbsApprovalReviewer>
  facts: Readonly<HbsApprovalReviewFacts>
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>
  signal?: AbortSignal
}>): Promise<HbsGuardianApprovalActionResult> {
  if (input.signal?.aborted) return Object.freeze({ status: 'cancelled' })
  const review = input.reviewer.review(input.facts, input.binding, input.signal).then(
    (decision): HbsGuardianApprovalActionResult => (
      input.signal?.aborted || decision.status === 'aborted'
        ? Object.freeze({ status: 'cancelled' })
        : Object.freeze({ status: 'completed', decision })
    ),
    (): HbsGuardianApprovalActionResult => (
      input.signal?.aborted
        ? Object.freeze({ status: 'cancelled' })
        : Object.freeze({ status: 'failed' })
    ),
  )
  if (!input.signal) return await review
  let cancel!: () => void
  const cancelled = new Promise<HbsGuardianApprovalActionResult>((resolve) => {
    cancel = () => resolve(Object.freeze({ status: 'cancelled' }))
    input.signal!.addEventListener('abort', cancel, { once: true })
    if (input.signal!.aborted) cancel()
  })
  try {
    return await Promise.race([review, cancelled])
  } finally {
    input.signal.removeEventListener('abort', cancel)
  }
}
