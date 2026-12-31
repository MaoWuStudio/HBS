// SPDX-License-Identifier: MPL-2.0
import type { ProviderHostedToolSupportEvidence } from '../providerHostedTools'
import { matchesOfficialAutoResponsesAllowlist } from '../openaiProtocol'
import type { CompatibleModelPolicy, PolicyInput } from './types'
import { fingerprintProviderEndpoint } from '../modelCapabilities'
import { isModernOpenAIGptModel, normalizeCanonicalModelSlug } from '../modelIdentity'
import {
  OPENAI_CODEX_DEFAULT_BASE_URL,
  OPENAI_OFFICIAL_API_HOSTS,
  resolveOfficialOpenAICodexEndpoint,
  resolveOfficialOpenAIEndpoint,
} from '../providerDefaults'

// https://developers.openai.com/api/docs/guides/latest-model#update-api-and-model-parameters
const MANDATORY_REASONING_MODELS = new Set([
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
])
const OPTIONAL_REASONING_MODELS = new Set(['gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna'])
const GPT_56_MODELS = new Set(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])

const OFFICIAL_ENDPOINT_FINGERPRINTS = new Set(OPENAI_OFFICIAL_API_HOSTS.flatMap(host => [
  fingerprintProviderEndpoint(`https://${host}/v1`),
  fingerprintProviderEndpoint(`https://${host}/v1/`),
]))

const OFFICIAL_CODEX_ENDPOINT_FINGERPRINTS = new Set([
  ...OFFICIAL_ENDPOINT_FINGERPRINTS,
  fingerprintProviderEndpoint(OPENAI_CODEX_DEFAULT_BASE_URL),
  fingerprintProviderEndpoint(`${OPENAI_CODEX_DEFAULT_BASE_URL}/`),
  fingerprintProviderEndpoint(`${OPENAI_CODEX_DEFAULT_BASE_URL}/codex`),
  fingerprintProviderEndpoint(`${OPENAI_CODEX_DEFAULT_BASE_URL}/codex/`),
  fingerprintProviderEndpoint(`${OPENAI_CODEX_DEFAULT_BASE_URL}/codex/responses`),
])

// https://developers.openai.com/api/docs/models/gpt-5.6-sol — keep the requested ID on the wire.
function openAICapabilityModel(model: string): string {
  return model === 'gpt-5.6' ? 'gpt-5.6-sol' : model
}

function normalizeOpenAIReasoningModelSlug(model?: string | null): string {
  return normalizeCanonicalModelSlug(openAICapabilityModel(model?.trim() ?? ''))
    .replace(/-\d{4}-\d{2}-\d{2}$/u, '')
    .replace(/-fast$/u, '')
}

// https://developers.openai.com/api/docs/guides/migrate-to-responses — Chat tools require none from GPT-5.4.
export function openAIChatFunctionToolPolicy(model?: string): 'responses_only' | 'reasoning_none' | 'none_by_default' | undefined {
  const slug = normalizeOpenAIReasoningModelSlug(model)
  if (/^gpt-5\.4(?:-mini|-nano)?$/u.test(slug)) return 'none_by_default'
  if (slug === 'gpt-5.5' || GPT_56_MODELS.has(slug) || slug === 'gpt-6-sol' || slug === 'gpt-6-luna') return 'reasoning_none'
  if (slug === 'gpt-5.4-pro' || slug === 'gpt-5.5-pro') return 'responses_only'
  if (/^gpt-(?:6-astra|6\.1-(?:sol|terra)|6\.2-(?:sol|astra)|6\.3-astra)$/u.test(slug)) return 'responses_only'
  return undefined
}

export function openAIChatFunctionToolIssue(model: string, effort: unknown): string | undefined {
  const policy = openAIChatFunctionToolPolicy(model)
  if (!policy || (policy === 'none_by_default' && effort === undefined)) return undefined
  if (policy === 'responses_only') return `${model} requires the Responses API for function tools. Select Responses for this channel.`
  if (effort !== 'none') {
    return `${model} needs reasoning_effort="none" to use function tools in Chat Completions. Turn reasoning off or select Responses for this channel.`
  }
  return undefined
}

export function resolveOpenAICodexReasoningSupport(
  model?: string | null,
): 'mandatory' | 'optional' | undefined {
  const normalized = normalizeOpenAIReasoningModelSlug(model)
  if (MANDATORY_REASONING_MODELS.has(normalized)) return 'mandatory'
  if (OPTIONAL_REASONING_MODELS.has(normalized)) return 'optional'
  return undefined
}

export function resolveOfficialOpenAICodexReasoningSupport(input: Readonly<{
  model?: string | null
  endpoint?: string | null
  endpointFingerprint?: string | null
}>): 'mandatory' | 'optional' | undefined {
  const official = input.endpoint !== undefined
    ? resolveOfficialOpenAICodexEndpoint(input.endpoint) !== undefined
    : input.endpointFingerprint == null || OFFICIAL_CODEX_ENDPOINT_FINGERPRINTS.has(input.endpointFingerprint)
  if (!official) return undefined
  return resolveOpenAICodexReasoningSupport(input.model)
}

export function resolveOfficialOpenAIReasoningSupport(input: Readonly<{
  model?: string | null
  endpoint?: string | null
  endpointFingerprint?: string | null
}>): 'mandatory' | 'optional' | undefined {
  const official = input.endpoint !== undefined
    ? resolveOfficialOpenAIEndpoint(input.endpoint) !== undefined
    : input.endpointFingerprint != null && OFFICIAL_ENDPOINT_FINGERPRINTS.has(input.endpointFingerprint)
  if (!official) return undefined
  return resolveOpenAICodexReasoningSupport(input.model)
}

/**
 * Newer OpenAI GPT reasoning models (GPT-5.4+, GPT-6+, and GPT-Daybreak, excluding
 * `-pro` tiers) ship with server-side `default_reasoning_summary = "none"`, where
 * `summary: "auto"` frequently resolves to an empty `summary: []`. Requesting
 * `summary: "detailed"` forces the summarizer to emit short-chain summary blocks.
 */
export function defaultsOpenAIReasoningSummaryToNone(model?: string | null): boolean {
  const slug = normalizeOpenAIReasoningModelSlug(model)
  if (!slug || /(?:^|-)pro(?:-|$)/u.test(slug)) return false
  if (/^gpt-daybreak(?:[.-]|$)/u.test(slug)) return true
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:[.-]|$)/u.exec(slug)
  if (!version) return false
  const major = Number(version[1])
  const minor = Number(version[2] ?? 0)
  return major > 5 || (major === 5 && minor >= 4)
}

type OpenAIEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
const effortOrder: readonly OpenAIEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

interface OpenAIParameterPolicy {
  efforts: readonly OpenAIEffort[]
  temperature: 'always' | 'without_reasoning' | 'explicit_none' | 'never'
}

/** Public API model contracts; compatible endpoints may implement different parameters. */
export function officialOpenAIParameterPolicy(input: Readonly<{
  model?: string | null; endpoint?: string | null; endpointFingerprint?: string | null
}>): OpenAIParameterPolicy | undefined {
  const official = input.endpoint === undefined && input.endpointFingerprint != null
    ? OFFICIAL_ENDPOINT_FINGERPRINTS.has(input.endpointFingerprint) : resolveOfficialOpenAIEndpoint(input.endpoint) !== undefined
  if (!official) return undefined
  const model = normalizeOpenAIReasoningModelSlug(input.model)
  if (MANDATORY_REASONING_MODELS.has(model)) return { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], temperature: 'never' }
  // Defaults depend on the model and protocol. Only explicit "none" authorizes custom sampling here.
  if (OPTIONAL_REASONING_MODELS.has(model) || GPT_56_MODELS.has(model)) {
    return { efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], temperature: 'explicit_none' }
  }
  if (model === 'gpt-5.5') return { efforts: ['none', 'low', 'medium', 'high', 'xhigh'], temperature: 'explicit_none' }
  if (/^gpt-(?:4\.1(?:-mini|-nano)?|4o(?:-mini)?)$/u.test(model)) return { efforts: [], temperature: 'always' }
  if (/^gpt-5(?:-mini|-nano)?$/u.test(model)) return { efforts: ['minimal', 'low', 'medium', 'high'], temperature: 'never' }
  if (model === 'gpt-5-search-api') return { efforts: [], temperature: 'never' }
  if (model === 'gpt-5.3-codex') return { efforts: ['low', 'medium', 'high', 'xhigh'], temperature: 'never' }
  if (model === 'gpt-5-pro') return { efforts: ['high'], temperature: 'never' }
  if (/^gpt-5\.(?:2|4|5)-pro$/u.test(model)) return { efforts: ['medium', 'high', 'xhigh'], temperature: 'never' }
  if (/^(?:o3|o3-mini|o4-mini)$/u.test(model)) return { efforts: ['low', 'medium', 'high'], temperature: 'never' }
  if (model === 'gpt-5.1') return { efforts: ['none', 'low', 'medium', 'high'], temperature: 'without_reasoning' }
  if (/^gpt-5\.(?:2|4(?:-mini|-nano)?)$/u.test(model)) return { efforts: ['none', 'low', 'medium', 'high', 'xhigh'], temperature: 'without_reasoning' }
  return undefined
}

export function projectOpenAIModelEffort(policy: OpenAIParameterPolicy, requested: OpenAIEffort): OpenAIEffort | undefined {
  if (requested === 'minimal' && !policy.efforts.includes('minimal') && policy.efforts.includes('low')) return 'low'
  const index = effortOrder.indexOf(requested)
  return policy.efforts.filter(effort => effortOrder.indexOf(effort) <= index).at(-1) ?? policy.efforts[0]
}

export function openaiPolicy({ direct, raw, provider, baseUrl }: PolicyInput): CompatibleModelPolicy {
  return direct && isModernOpenAIGptModel(raw) && matchesOfficialAutoResponsesAllowlist(provider, baseUrl)
    ? { responsesPdf: true } : {}
}

// Only model pages with Responses web_search support. Do not infer support from a family prefix.
const OPENAI_WEB_SEARCH_MODELS = new Set([
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.4-pro',
  'gpt-5.3-codex', 'gpt-5.2', 'gpt-5.2-pro', 'gpt-5.1',
])

export function openaiWebSearchEvidence(
  endpoint: string | undefined,
  model: string | undefined,
): ProviderHostedToolSupportEvidence {
  if (!resolveOfficialOpenAIEndpoint(endpoint)) {
    return { support: 'unknown', source: 'custom endpoint has no recorded hosted tool evidence' }
  }
  const canonical = openAICapabilityModel(model ?? '')
  if (!OPENAI_WEB_SEARCH_MODELS.has(canonical)) return { support: 'unknown', source: 'No recorded OpenAI model evidence' }
  return { support: 'supported', source: `https://developers.openai.com/api/docs/models/${canonical}` }
}
