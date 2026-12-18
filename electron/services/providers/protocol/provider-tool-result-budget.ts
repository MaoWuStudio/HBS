// SPDX-License-Identifier: MPL-2.0
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'

export const DEFAULT_DIRECT_PROVIDER_MAX_OUTPUT_TOKENS = 4_096

/**
 * Main context accounting must always leave room for a response item (visible
 * text or a structured tool call) inside the Provider's unified wire output
 * ceiling. This is an accounting floor, not a Provider-enforced partition:
 * Providers such as DeepSeek can still spend the unified ceiling on reasoning.
 */
export const MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS = 512

function positiveInteger(value: unknown, fallback: number) {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? value as number
    : fallback
}

export function resolveMainProviderWireOutputBudget(input: {
  readonly configuredMaxOutputTokens?: number
  readonly outputReserveTokens: number
  readonly reasoningReserveTokens: number
}) {
  const requestedOutputReserveTokens = Math.max(0, Math.round(input.outputReserveTokens))
  const requestedReasoningReserveTokens = Math.max(0, Math.round(input.reasoningReserveTokens))
  const configuredMaxOutputTokens = positiveInteger(input.configuredMaxOutputTokens, 0)
  if (configuredMaxOutputTokens <= 0) {
    const outputReserveTokens = requestedOutputReserveTokens > 0
      ? requestedOutputReserveTokens
      : requestedReasoningReserveTokens > 0
        ? MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS
        : DEFAULT_DIRECT_PROVIDER_MAX_OUTPUT_TOKENS
    return Object.freeze({
      maxOutputTokens: undefined,
      outputReserveTokens,
      reasoningReserveTokens: requestedReasoningReserveTokens,
    })
  }
  const maxOutputTokens = configuredMaxOutputTokens
  const minimumOutputReserveTokens = Math.min(
    maxOutputTokens,
    MIN_PROVIDER_RESPONSE_OUTPUT_RESERVE_TOKENS,
  )
  const reasoningReserveTokens = Math.min(
    requestedReasoningReserveTokens,
    maxOutputTokens - minimumOutputReserveTokens,
  )
  return Object.freeze({
    maxOutputTokens,
    outputReserveTokens: maxOutputTokens - reasoningReserveTokens,
    reasoningReserveTokens,
  })
}

export function resolveProviderMaxOutputTokensForDispatch(input: {
  readonly hostMaxOutputTokens?: number
  readonly configuredMaxTokens?: number
  readonly contextWindowCapability?: Readonly<ContextWindowCapability>
  /** @deprecated Route identity is ignored; output limits are never inferred from it. */
  readonly provider?: string
  /** @deprecated Route identity is ignored; output limits are never inferred from it. */
  readonly baseUrl?: string
  /** @deprecated Route identity is ignored; output limits are never inferred from it. */
  readonly model?: string
}) {
  const hostMaxOutputTokens = positiveInteger(input.hostMaxOutputTokens, 0)
  const resolved = hostMaxOutputTokens > 0
    ? hostMaxOutputTokens
    : positiveInteger(input.configuredMaxTokens, 0)
  if (resolved <= 0) return undefined
  return input.contextWindowCapability?.status === 'known'
    ? Math.max(1, Math.min(resolved, input.contextWindowCapability.tokens))
    : resolved
}
