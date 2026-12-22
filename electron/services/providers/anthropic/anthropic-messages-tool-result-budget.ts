// SPDX-License-Identifier: MPL-2.0
import { GOOGLE_VERTEX_PROVIDER_ID, stripGoogleVertexAnthropicModelPrefix } from '@shared/providers/googleVertex'
import type { ChatParams, ProviderConfig } from '../../ai/types'
import { resolveMainModelMaxOutputTokens } from '../capabilities/main-context-capability-registry'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import { isMiniMaxMessagesProvider, miniMaxMessagesDefaultMaxOutputTokens } from './minimax-messages-policy'
import { isOfficialAnthropicMessagesEndpoint } from './anthropic-client-options'
import { usesOfficialGoogleVertexAnthropic } from './vertex-anthropic-endpoint'

export const ANTHROPIC_PROTOCOL_FALLBACK_MAX_OUTPUT_TOKENS = 16_384
const ANTHROPIC_THINKING_FALLBACK_HEADROOM_TOKENS = 4_096

// Documented ordinary Messages output capacities for official Claude models.
// An unlisted official model can still query /v1/models and falls back cleanly.
// https://platform.claude.com/docs/en/build-with-claude/thinking#long-requests
const documentedOutputTokens = new Map<string, number>([
  ...['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-mythos-5-1', 'claude-fable-5', 'claude-mythos-5', 'claude-mythos-preview',
    'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
    'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5'].map(model => [model, 128_000] as const),
  ...['claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929',
    'claude-haiku-4-5', 'claude-haiku-4-5-20251001',
    'claude-sonnet-4', 'claude-sonnet-4-0', 'claude-sonnet-4-20250514',
    'claude-3-7-sonnet', 'claude-3-7-sonnet-20250219'].map(model => [model, 64_000] as const),
  ...['claude-opus-4-1', 'claude-opus-4-1-20250805',
    'claude-opus-4', 'claude-opus-4-0', 'claude-opus-4-20250514'].map(model => [model, 32_000] as const),
  ...['claude-3-5-sonnet', 'claude-3-5-haiku'].map(model => [model, 8_192] as const),
])

const documentedPrefixOutputTokens: readonly (readonly [RegExp, number])[] = [
  [/^claude-(?:fable|mythos|opus|sonnet|haiku)-5(?:-|$)/u, 128_000],
  [/^claude-(?:opus|sonnet)-4-(?:6|7|8)(?:-|$)/u, 128_000],
  [/^claude-(?:opus|sonnet|haiku)-4-5(?:-|$)/u, 64_000],
  [/^claude-sonnet-4(?:-0)?(?:-|$)/u, 64_000],
  [/^claude-3-7-sonnet(?:-|$)/u, 64_000],
  [/^claude-opus-4-1(?:-|$)/u, 32_000],
  [/^claude-opus-4(?:-0)?(?:-|$)/u, 32_000],
  [/^claude-3-5-(?:sonnet|haiku)(?:-|$)/u, 8_192],
]

function resolveDocumentedAnthropicOutputTokens(model: string): number | undefined {
  const trimmed = stripGoogleVertexAnthropicModelPrefix(model).toLowerCase()
  if (!trimmed) return undefined
  const direct = documentedOutputTokens.get(trimmed)
  if (direct !== undefined) return direct
  const normalized = trimmed
    .replace(/@(?:\d{8}|default)$/u, '')
    .replace(/-\d{8}$/u, '')
    .replace(/-latest$/u, '')
  const byNormalized = documentedOutputTokens.get(normalized)
  if (byNormalized !== undefined) return byNormalized
  for (const [pattern, tokens] of documentedPrefixOutputTokens) {
    if (pattern.test(normalized)) return tokens
  }
  return undefined
}

export function resolveAnthropicProtocolFallbackMaxOutputTokens(
  thinkingBudgetTokens?: number,
): number {
  const safeThinkingBudget = typeof thinkingBudgetTokens === 'number'
    && Number.isSafeInteger(thinkingBudgetTokens)
    && thinkingBudgetTokens > 0
    ? thinkingBudgetTokens
    : 0
  return Math.max(
    ANTHROPIC_PROTOCOL_FALLBACK_MAX_OUTPUT_TOKENS,
    safeThinkingBudget + ANTHROPIC_THINKING_FALLBACK_HEADROOM_TOKENS,
  )
}

export function resolveAnthropicMessagesMaxOutputTokens(
  config: ProviderConfig,
  params: Pick<
    ChatParams,
    'model' | 'hostMaxOutputTokens' | 'hostContextWindowCapability'
  >,
) {
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    hostMaxOutputTokens: params.hostMaxOutputTokens,
    configuredMaxTokens: config.maxTokens,
    contextWindowCapability: params.hostContextWindowCapability,
  })
  if (maxOutputTokens !== undefined) return maxOutputTokens
  const model = params.model ?? config.model
  if (isMiniMaxMessagesProvider(config.provider)) return miniMaxMessagesDefaultMaxOutputTokens(model ?? 'MiniMax-M3.1-Flash')
  const normalizedProvider = config.provider.trim().toLowerCase()
  if ((normalizedProvider !== 'anthropic' && normalizedProvider !== GOOGLE_VERTEX_PROVIDER_ID) || !model) return undefined
  const discovered = resolveMainModelMaxOutputTokens({
    provider: normalizedProvider,
    model,
    endpoint: config.baseUrl,
  })
  if (discovered !== undefined) return discovered
  const isOfficialRoute = (normalizedProvider === 'anthropic' && isOfficialAnthropicMessagesEndpoint(config.baseUrl))
    || usesOfficialGoogleVertexAnthropic({ provider: config.provider, baseUrl: config.baseUrl, model })
  if (!isOfficialRoute) return undefined
  return resolveDocumentedAnthropicOutputTokens(model)
}
