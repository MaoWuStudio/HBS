// SPDX-License-Identifier: MPL-2.0
import type { HarnessIncompleteOutcome } from '@hongbaoshu/harness-core'
import { compileToolExecutionPlan, type ToolExecutionPlan, type ToolExecutionPlanInput } from '@shared/tools/toolExecutionPlan'

/** Selects a fresh Host attempt only after an explicit pre-execution Provider capability rejection. */
export function planProviderHostedSearchUnsupportedFallback(input: Readonly<{
  previousPlan: ToolExecutionPlan
  currentInput: ToolExecutionPlanInput
  failedRequestId: string
  outcome?: Readonly<HarnessIncompleteOutcome>
  failedSamplingHasOutput: boolean
  hostSearchAuthorized: boolean
  sameProviderRoute: boolean
}>): Readonly<{ retryOf: string; plan: ToolExecutionPlan; reason: 'provider_hosted_search_unsupported' }> | undefined {
  if (input.outcome?.reason !== 'provider_hosted_search_unsupported' || !input.outcome.retryable
    || !input.failedRequestId.trim() || input.failedSamplingHasOutput || !input.sameProviderRoute
    || input.previousPlan.preference !== 'auto' || input.previousPlan.search.route !== 'hosted'
    || input.currentInput.preference !== 'auto' || !input.currentInput.searchPermitted
    || !input.currentInput.hostSearchExecutable || !input.hostSearchAuthorized
    || !input.currentInput.hostedCandidate) return undefined
  const plan = compileToolExecutionPlan({
    ...input.currentInput,
    hostedCandidate: {
      ...input.currentInput.hostedCandidate,
      evidence: { support: 'unsupported', source: `provider-request-rejection:${input.failedRequestId}` },
    },
  })
  if (plan.search.route !== 'host') return undefined
  return Object.freeze({ retryOf: input.failedRequestId, plan, reason: 'provider_hosted_search_unsupported' })
}
