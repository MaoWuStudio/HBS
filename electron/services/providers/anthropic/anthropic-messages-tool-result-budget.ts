// SPDX-License-Identifier: MPL-2.0
import { GOOGLE_VERTEX_PROVIDER_ID, stripGoogleVertexAnthropicModelPrefix } from '@shared/providers/googleVertex'
import { officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { KIMI_FLASH_LIMITS } from '@shared/providers/capabilities/moonshotai'
import type { ChatParams, ProviderConfig } from '../../ai/types'
import { resolveMainModelMaxOutputTokens } from '../capabilities/main-context-capability-registry'
import { peekMainMaintainedModelCatalog } from '../catalog/main-maintained-model-catalog'
import { lookupMaintainedModel } from '../catalog/maintained-model-catalog'
import { resolveProviderMaxOutputTokensForDispatch } from '../protocol/provider-tool-result-budget'
import { isMiniMaxMessagesProvider, miniMaxMessagesDefaultMaxOutputTokens } from './minimax-messages-policy'
import { isOfficialAnthropicMessagesEndpoint } from './anthropic-client-options'
import { usesOfficialGoogleVertexAnthropic } from './vertex-anthropic-endpoint'

// Documented ordinary Messages output capacities for official Claude models.
// Let /v1/models describe new releases instead of guessing from a family prefix.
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

function resolveDocumentedAnthropicOutputTokens(model: string): number | undefined {
  const trimmed = stripGoogleVertexAnthropicModelPrefix(model).toLowerCase()
  if (!trimmed) return undefined
  const direct = documentedOutputTokens.get(trimmed)
  if (direct !== undefined) return direct
  const normalized = trimmed
    .replace(/@(?:\d{8}|default)$/u, '')
    .replace(/-\d{8}$/u, '')
    .replace(/-latest$/u, '')
  return documentedOutputTokens.get(normalized)
}

export function resolveAnthropicMessagesMaxOutputTokens(
  config: ProviderConfig,
  params: Pick<ChatParams, 'model' | 'hostMaxOutputTokens'>,
) {
  const maxOutputTokens = resolveProviderMaxOutputTokensForDispatch({
    hostMaxOutputTokens: params.hostMaxOutputTokens,
    configuredMaxTokens: config.maxTokens,
  })
  if (maxOutputTokens !== undefined) return maxOutputTokens
  const model = params.model ?? config.model
  if (isMiniMaxMessagesProvider(config.provider)) return miniMaxMessagesDefaultMaxOutputTokens(model ?? 'MiniMax-M3.1-Flash')
  const normalizedProvider = config.provider.trim().toLowerCase()
  if (!model || config.protocolAdapterId) return undefined
  // DeepSeek accepts omission and chooses its own model/effort-dependent default.
  // https://api-docs.deepseek.com/guides/anthropic_api/
  if (normalizedProvider === 'deepseek') return undefined
  const kimi = normalizedProvider === 'moonshotai' && !config.oauthCredentials
    && Boolean(officialDualProtocolEndpoints(normalizedProvider, config.baseUrl))
  const discovered = resolveMainModelMaxOutputTokens({
    provider: normalizedProvider,
    model,
    endpoint: config.baseUrl,
    matchOfficialCatalog: kimi,
  })
  if (discovered !== undefined) return discovered
  // Kimi requires max_tokens. Use only a named model's output capacity on its
  // own origin, never the context size or a value shared by unrelated models.
  // https://platform.kimi.ai/docs/api/messages
  if (kimi) {
    return lookupMaintainedModel(peekMainMaintainedModelCatalog(), normalizedProvider, model, config.baseUrl)?.hints?.limit?.output
      ?? (model === 'kimi-k3.2-flash' ? KIMI_FLASH_LIMITS.output : undefined)
  }
  const isOfficialRoute = (normalizedProvider === 'anthropic' && isOfficialAnthropicMessagesEndpoint(config.baseUrl))
    || usesOfficialGoogleVertexAnthropic({ provider: config.provider, baseUrl: config.baseUrl, model })
  if (!isOfficialRoute) return undefined
  return resolveDocumentedAnthropicOutputTokens(model)
}
