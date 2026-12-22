// SPDX-License-Identifier: MPL-2.0
import {
  isOfficialGoogleGenerateContentBaseUrl,
  isOfficialGoogleVertexOpenApiBaseUrl,
  resolveOfficialOpenAIEndpoint,
} from '@shared/providers/providerDefaults'
import type { ModelContextWindowOptions } from '@shared/providers/contextWindowOverrides'

// Only published long-context tiers. A large window alone says nothing about price.
// https://developers.openai.com/api/docs/pricing and the individual model pages.
const OPENAI_LONG_CONTEXT_MODELS = new Set([
  'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro',
  'gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra',
  'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra',
  'gpt-6.3-astra-healthcare', 'gpt-6.2-astra-healthcare', 'gpt-6.3-astra-law',
  'gpt-6-cyber', 'gpt-6-rosalind',
])

// https://ai.google.dev/gemini-api/docs/pricing and https://cloud.google.com/model-garden/pricing
const GEMINI_LONG_CONTEXT_MODELS = new Set([
  'gemini-2.5-pro', 'gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools',
])

export function longContextThreshold(
  provider: string, endpoint: string | undefined, modelId: string, options: ModelContextWindowOptions,
): number | undefined {
  if (!options.maximumTokens || !options.defaultTokens) return undefined
  const window = Math.min(options.maximumTokens, options.defaultTokens, options.defaultEffectiveTokens ?? Infinity)
  if (provider === 'openai' && window > 272_000
    && OPENAI_LONG_CONTEXT_MODELS.has(modelId.replace(/-\d{4}-\d{2}-\d{2}$/u, ''))
    && resolveOfficialOpenAIEndpoint(endpoint)) return 272_000
  if (window > 200_000 && GEMINI_LONG_CONTEXT_MODELS.has(modelId.replace(/^(?:google|models)\//u, ''))
    && ((provider === 'google' && isOfficialGoogleGenerateContentBaseUrl(endpoint))
      || (provider === 'google-vertex' && isOfficialGoogleVertexOpenApiBaseUrl(endpoint)))) return 200_000
  return undefined
}
