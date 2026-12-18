// SPDX-License-Identifier: MPL-2.0
import {
  type ExecutionRoute,
} from '@shared/providers/executionRoute'
import {
  createReasoningRuntimeConfig,
  resolveReasoningCapability,
  type ReasoningRuntimeConfigPayload,
} from '@shared/runtime/reasoningRuntime'
import { resolveMainModelReasoningCapability } from '../providers/capabilities/main-context-capability-registry'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import type { ProviderConfig } from './types'

const approvalReviewerProviderTransportPolicyBrand: unique symbol = Symbol(
  'approval-reviewer-provider-transport-policy',
)

export const APPROVAL_REVIEWER_OPENAI_COMPATIBLE_RESPONSE_INCOMPLETE_CODE =
  'approval_reviewer_openai_compatible_response_incomplete'
const APPROVAL_REVIEWER_RESPONSE_INCOMPLETE_CODES = new Set([
  APPROVAL_REVIEWER_OPENAI_COMPATIBLE_RESPONSE_INCOMPLETE_CODE,
  'approval_reviewer_anthropic_response_incomplete',
  'approval_reviewer_xai_response_incomplete',
])

const APPROVAL_REVIEWER_PROVIDER_FAILURE_CODE_ALIASES = new Map<string, string>([
  ['approval_reviewer_openai_codex_harness_request_invalid', 'provider_protocol_turn_invalid'],
  ['approval_reviewer_openai_codex_response_invalid', 'provider_protocol_turn_invalid'],
  ['approval_reviewer_openai_codex_stream_reconciliation_failed', 'provider_protocol_turn_invalid'],
  ['approval_reviewer_openai_codex_final_output_reconciliation_failed', 'provider_protocol_turn_invalid'],
  ['approval_reviewer_openai_codex_final_output_invalid', 'provider_protocol_turn_invalid'],
  ['approval_reviewer_openai_codex_replay_state_invalid', 'provider_transcript_history_invalid'],
  ['approval_reviewer_openai_codex_response_refused', 'provider_content_blocked'],
  ['openai_responses_provider_transcript_precommit_failed', 'provider_transcript_commit_failed'],
  ['openai_responses_provider_transcript_settlement_failed', 'provider_transcript_pairing_failed'],
  ['openai_responses_provider_transcript_history_invalid', 'provider_transcript_history_invalid'],
])

export type ApprovalReviewerProviderRuntimeOptions = Readonly<{
  reasoningConfig?: Readonly<ReasoningRuntimeConfigPayload>
}>

export type ApprovalReviewerProviderTransportPolicy = Readonly<{
  [approvalReviewerProviderTransportPolicyBrand]: true
  owner: 'main'
  forceNativeStructuredTransport: true
}>

const issuedPolicies = new WeakSet<object>()

/**
 * Prefer low when exact model metadata allows it. Unknown models keep the
 * protocol's attempt path; known models without low keep their own default.
 * Model selection and output limits belong to the admitted Provider owner.
 */
export function resolveApprovalReviewerProviderRuntimeOptions(input: Readonly<{
  executionRoute: ExecutionRoute
  providerConfig: ProviderConfig
}>): ApprovalReviewerProviderRuntimeOptions {
  const route = {
    backendType: input.executionRoute.backendType,
    provider: input.providerConfig.provider,
    apiProvider: input.executionRoute.kind === 'direct_model' ? input.executionRoute.providerId : undefined,
    model: input.executionRoute.modelId ?? input.providerConfig.model,
    endpoint: resolveProviderRouteBaseUrl(input.providerConfig.provider, input.providerConfig.baseUrl),
  }
  const modelCapability = resolveMainModelReasoningCapability(route)
  const capability = resolveReasoningCapability({ ...route, modelCapability })
  if (capability.requestShape === 'deepseek-reasoning-content') {
    const normalizedModel = (route.model ?? '').trim().toLowerCase()
    if (normalizedModel.includes('chat') && !normalizedModel.includes('reasoner')) {
      return Object.freeze({})
    }
  }
  if (!capability.supportedTiers.includes('low')) return Object.freeze({})
  return Object.freeze({ reasoningConfig: Object.freeze(createReasoningRuntimeConfig({
    ...route, modelCapability, tier: 'low',
  })) })
}

/** Bounded fresh outer review attempts are safe; Core/SDK retries remain disabled. */
export function isRetryableApprovalReviewerProviderCompletion(input: Readonly<{
  code?: unknown
  recoveryRetryable?: unknown
}>): boolean {
  return input.recoveryRetryable === true
    || APPROVAL_REVIEWER_RESPONSE_INCOMPLETE_CODES.has(String(input.code ?? ''))
}

/** Collapse protocol-family diagnostics to the fixed path-free Reviewer vocabulary. */
export function normalizeApprovalReviewerProviderFailureCode(code: unknown): unknown {
  if (typeof code !== 'string') return code
  return APPROVAL_REVIEWER_PROVIDER_FAILURE_CODE_ALIASES.get(code) ?? code
}

/** Main-only token selecting the dedicated Reviewer HarnessModel; inbound chat params cannot enable it. */
export function issueApprovalReviewerProviderTransportPolicy(): ApprovalReviewerProviderTransportPolicy {
  const policy = Object.freeze({
    [approvalReviewerProviderTransportPolicyBrand]: true as const,
    owner: 'main' as const,
    forceNativeStructuredTransport: true as const,
  })
  issuedPolicies.add(policy)
  return policy
}

export function isIssuedApprovalReviewerProviderTransportPolicy(
  value: unknown,
): value is ApprovalReviewerProviderTransportPolicy {
  return typeof value === 'object'
    && value !== null
    && issuedPolicies.has(value)
    && (value as Partial<ApprovalReviewerProviderTransportPolicy>).owner === 'main'
    && (value as Partial<ApprovalReviewerProviderTransportPolicy>)
      .forceNativeStructuredTransport === true
}
