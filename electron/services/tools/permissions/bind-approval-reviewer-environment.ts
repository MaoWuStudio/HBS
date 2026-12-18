// SPDX-License-Identifier: MPL-2.0
import {
  executeProviderNeutralCommand,
  resolveProviderNeutralCommandTaskControl,
  resolveProviderNeutralCommandUnifiedExecControl,
} from '../runtime-command/provider-neutral-command-executor'
import {
  issueHbsReviewerReadOnlyAuthorizedCommandPlan,
} from './authorized-command-plan'
import { bindReviewerEnvironment } from './approval-reviewer-read-only-environment'
import type { HbsApprovalReviewFacts } from './approval-reviewer'
import type { ResolvedHbsApprovalReviewTurnBinding } from './approval-review-turn-binding'

// Bind the Host command operations with the parent turn. A review request carries
// only its original facts and cannot choose an executor or supply an authorization plan.
const commands = Object.freeze({
  get executeProviderNeutralCommand() { return executeProviderNeutralCommand },
  get resolveProviderNeutralCommandTaskControl() { return resolveProviderNeutralCommandTaskControl },
  get resolveProviderNeutralCommandUnifiedExecControl() { return resolveProviderNeutralCommandUnifiedExecControl },
  get issueHbsReviewerReadOnlyAuthorizedCommandPlan() { return issueHbsReviewerReadOnlyAuthorizedCommandPlan },
})

export function bindApprovalReviewerReadOnlyEnvironment(
  facts: Readonly<HbsApprovalReviewFacts>,
  parentPermissionState: unknown,
  binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
): boolean {
  return bindReviewerEnvironment(facts, parentPermissionState, binding, commands)
}
