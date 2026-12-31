// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from '../modelCapabilities'
import { GOOGLE_VERTEX_PROVIDER_ID } from '../googleVertex'
import { stripGoogleVertexAnthropicModelPrefix } from './google-vertex'
import { normalizeCanonicalModelSlug } from '../modelIdentity'
import { ANTHROPIC_MESSAGES_DEFAULT_BASE_URL, isOfficialAnthropicMessagesBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl } from '../providerDefaults'
import { parseRuntimeUrl } from '../../runtime/runtimeUrl'

export type AnthropicThinkingOffMode = 'disabled' | 'between_tools' | 'unsupported' | 'unknown'

// Exact documented contracts. Unlisted models and custom
// gateways keep an attempt; this is not an allowed-model list.
// https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting
export const CLAUDE_56_MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6'] as const

/** Reference limits only for official, exact IDs. Account metadata takes precedence. */
export function claude56Limits(model: string) {
  const id = stripGoogleVertexAnthropicModelPrefix(model).replace(/@default$/u, '')
  return CLAUDE_56_MODELS.some(alias => alias === id) ? {
    contextWindow: 1_000_000, outputTokenLimit: 128_000,
    sourceUrl: 'https://platform.claude.com/docs/en/models/overview',
  } : undefined
}

const ALWAYS_ON_MODELS = new Set<string>([
  ...CLAUDE_56_MODELS,
  'claude-opus-5-5', 'claude-mythos-preview', 'claude-mythos-5',
  'claude-fable-5', 'claude-mythos-5-1', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-2',
])
const DISABLED_MODELS = new Set([
  'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
  'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5',
  'claude-opus-4-1', 'claude-opus-4', 'claude-sonnet-4', 'claude-3-7-sonnet',
])
const OFFICIAL_ENDPOINT_FINGERPRINTS = new Set(
  ['', '/', '/v1', '/v1/', '/v1/messages', '/v1/messages/'].map(path => (
    fingerprintProviderEndpoint(`${ANTHROPIC_MESSAGES_DEFAULT_BASE_URL}${path}`)
  )),
)

export function isDirectClaudeEndpoint(input: Readonly<{ endpoint?: string | null; endpointFingerprint?: string | null }>): boolean {
  return input.endpoint || !input.endpointFingerprint
    ? isOfficialAnthropicMessagesBaseUrl(input.endpoint)
    : OFFICIAL_ENDPOINT_FINGERPRINTS.has(input.endpointFingerprint)
}

/** Older official models support max but skip xhigh. Explicit Models API evidence takes precedence. */
export function isClaudeWithoutXhigh(model: string): boolean {
  return /^(?:claude-(?:opus|sonnet)-4-6|claude-mythos-preview)(?:-\d{8})?$/u.test(model)
}

/** Endpoint fingerprints let the UI explain the same contract without exposing URLs. */
export function resolveAnthropicThinkingOffMode(input: Readonly<{
  provider?: string | null
  model?: string | null
  endpoint?: string | null
  endpointFingerprint?: string | null
}>): AnthropicThinkingOffMode {
  const endpoint = input.endpoint ? parseRuntimeUrl(input.endpoint) : null
  const official = input.endpoint
    ? (endpoint?.protocol === 'https:' && endpoint.host === 'api.anthropic.com')
      || isOfficialGoogleVertexOpenApiBaseUrl(input.endpoint)
    : input.provider?.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID
      || (input.endpointFingerprint != null && OFFICIAL_ENDPOINT_FINGERPRINTS.has(input.endpointFingerprint))
  if (!official) return 'unknown'
  const model = normalizeCanonicalModelSlug(input.model)
    .replace(/-\d{8}$/u, '')
  if (ALWAYS_ON_MODELS.has(model)) return 'unsupported'
  if (model === 'claude-sonnet-5-5') return 'between_tools'
  return DISABLED_MODELS.has(model) ? 'disabled' : 'unknown'
}

const ANTHROPIC_DOCUMENTED_WEB_SEARCH_MODELS = new Set([
  ...CLAUDE_56_MODELS,
  'claude-fable-5-2', 'claude-mythos-5-2',
  'claude-fable-5-1', 'claude-mythos-5-1',
  'claude-fable-5', 'claude-mythos-5', 'claude-mythos-preview',
  'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
  'claude-opus-5', 'claude-sonnet-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
  'claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5',
  'claude-opus-4-1', 'claude-opus-4', 'claude-sonnet-4', 'claude-3-7-sonnet',
])

// The Claude API and Claude on Google Cloud share this Messages beta and model list.
// https://platform.claude.com/docs/en/build-with-claude/effort-per-message#feature-availability
const MODELS_WITH_EFFORT_UPDATES = new Set([
  ...CLAUDE_56_MODELS,
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

// Prefix checks and per-message effort have different model lists (e.g. Opus 5).
// https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
const MODELS_WITH_THINKING_BLOCK_BINDING = new Set([
  ...CLAUDE_56_MODELS,
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

// These exact current-generation aliases reject a non-default temperature.
// Omit the field entirely instead of converting the Host preference into a
// Provider-side 400. Older confirmed models continue to receive it.
const ANTHROPIC_MODELS_REQUIRING_DEFAULT_TEMPERATURE = new Set([
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-mythos-5',
  'claude-mythos-5-1',
  'claude-mythos-5-2',
  'claude-mythos-preview',
  ...CLAUDE_56_MODELS,
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
])

export function canonicalAnthropicModelAlias(model: string | undefined): string {
  if (!model) return ''
  return stripGoogleVertexAnthropicModelPrefix(model)
    .toLowerCase()
    .replace(/@(?:\d{8}|default)$/u, '')
    .replace(/-\d{8}$/u, '')
}

export function supportsAnthropicHostedSearch(model: string | undefined) {
  return ANTHROPIC_DOCUMENTED_WEB_SEARCH_MODELS.has(canonicalAnthropicModelAlias(model))
}

export function supportsAnthropicEffortUpdateModel(model: string | undefined): boolean {
  return MODELS_WITH_EFFORT_UPDATES.has(canonicalAnthropicModelAlias(model))
}

export function supportsAnthropicThinkingBlockBinding(model: string | undefined): boolean {
  return MODELS_WITH_THINKING_BLOCK_BINDING.has(canonicalAnthropicModelAlias(model))
}

export function requiresAnthropicDefaultTemperature(model: string | undefined): boolean {
  return ANTHROPIC_MODELS_REQUIRING_DEFAULT_TEMPERATURE.has(canonicalAnthropicModelAlias(model))
}
