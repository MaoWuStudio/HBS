// SPDX-License-Identifier: MPL-2.0
import { isOfficialMetaEndpoint } from './capabilities/meta'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import { subscriptionPreset, subscriptionRoute } from './subscriptionPresets'
import { isXaiChannel } from './providerOAuth'
import { normalizeCanonicalModelSlug, supportsNativeApplyPatchModel } from './modelIdentity'
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  GLM_DEFAULT_BASE_URL,
  KIMI_DEFAULT_BASE_URL,
  OFFICIAL_API_PROVIDER_PRESETS,
  QWEN_DEFAULT_BASE_URL,
  resolveOfficialOpenAIEndpoint,
} from './providerDefaults'
import type { ProviderAdapterBaseProtocol } from './providerAdapterContracts'

export const EXPLICIT_MODEL_PROTOCOLS = [
  'chat_completions',
  'responses',
  'anthropic_messages',
  'google_generate_content',
] as const
export type ExplicitModelProtocol = typeof EXPLICIT_MODEL_PROTOCOLS[number]

// The persisted field is named openaiProtocol for compatibility with existing channels.
export const OPENAI_PROTOCOL_PREFERENCES = [
  'auto',
  'responses',
  'chat_completions',
  'anthropic_messages',
  'google_generate_content',
  'google_interactions',
  'by_model',
] as const
export type OpenAIProtocolPreference = typeof OPENAI_PROTOCOL_PREFERENCES[number]

export type ModelProtocolOverrides = Readonly<Record<string, ExplicitModelProtocol>>

const FORBIDDEN_MODEL_PROTOCOL_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const CONTROL_CHAR_RE = /[\0\r\n]/u
const CLAUDE_NATIVE_WIRE_MODEL_RE = /^claude(?:[.-]|$)/u
const GEMINI_NATIVE_WIRE_MODEL_RE = /^gemini(?:[.-]|$)/u

export function isExplicitModelProtocol(value: unknown): value is ExplicitModelProtocol {
  return EXPLICIT_MODEL_PROTOCOLS.some(protocol => protocol === value)
}

export function isOpenAIProtocolPreference(value: unknown): value is OpenAIProtocolPreference {
  return OPENAI_PROTOCOL_PREFERENCES.some(preference => preference === value)
}

/** These channels own a native wire format or a separate credential exchange. */
export function supportsOpenAIProtocolSelection(provider: string): boolean {
  const id = provider.trim().toLowerCase()
  return !isXaiChannel(id) && !['anthropic', 'minimax', 'openai-codex', 'google', 'google-vertex', 'doubao_voice'].includes(id)
}

function isCustomProtocolGateway(provider: string): boolean {
  const id = provider.trim().toLowerCase()
  return supportsOpenAIProtocolSelection(id)
    && !subscriptionPreset(id)
    && !OFFICIAL_API_PROVIDER_PRESETS.some(preset => preset.id === id)
}

/** Native Messages is selectable on the dual-protocol presets and user-defined gateways. */
export function supportsAnthropicMessagesSelection(provider: string): boolean {
  const id = provider.trim().toLowerCase()
  return id === 'deepseek' || id === 'moonshotai' || id === 'minimax_m_plan' || isCustomProtocolGateway(id)
}

/** Native Google Gemini generateContent is selectable on user-defined gateways. */
export function supportsGoogleGenerateContentSelection(provider: string): boolean {
  return isCustomProtocolGateway(provider)
}

/** Per-model native routing (GPT-5+/6+ -> Responses, Claude -> Messages, Gemini -> generateContent) is selectable on user-defined gateways. */
export function supportsByModelProtocolSelection(provider: string): boolean {
  return isCustomProtocolGateway(provider)
}

export function allowedExplicitModelProtocols(provider: string): readonly ExplicitModelProtocol[] {
  if (!supportsOpenAIProtocolSelection(provider)) return []
  const plan = subscriptionPreset(provider.trim().toLowerCase())
  if (plan) return plan.id === 'kimi_code' ? ['responses', 'chat_completions'] : [plan.protocol]
  const protocols: ExplicitModelProtocol[] = ['chat_completions', 'responses']
  if (supportsAnthropicMessagesSelection(provider)) protocols.push('anthropic_messages')
  if (supportsGoogleGenerateContentSelection(provider)) protocols.push('google_generate_content')
  return protocols
}

export function supportsGoogleProtocolSelection(provider: string): boolean {
  return ['google', 'google-vertex'].includes(provider.trim().toLowerCase())
}

export function allowedChannelProtocolPreferences(provider: string): readonly OpenAIProtocolPreference[] {
  if (supportsGoogleProtocolSelection(provider)) return ['auto', 'google_interactions', 'google_generate_content']
  if (!supportsOpenAIProtocolSelection(provider)) return []
  const preferences: OpenAIProtocolPreference[] = ['auto']
  if (supportsByModelProtocolSelection(provider)) preferences.push('by_model')
  preferences.push(...allowedExplicitModelProtocols(provider))
  return preferences
}

export function supportsModelProtocolOverrides(provider: string): boolean {
  return allowedExplicitModelProtocols(provider).length > 1
}

export function isAllowedExplicitModelProtocol(provider: string, value: unknown): value is ExplicitModelProtocol {
  return isExplicitModelProtocol(value) && allowedExplicitModelProtocols(provider).includes(value)
}

export function isAllowedChannelProtocolPreference(provider: string, value: unknown): value is OpenAIProtocolPreference {
  return isOpenAIProtocolPreference(value) && allowedChannelProtocolPreferences(provider).includes(value)
}

function isValidModelProtocolKey(rawKey: string): string | undefined {
  const key = rawKey.trim()
  if (!key || CONTROL_CHAR_RE.test(key) || FORBIDDEN_MODEL_PROTOCOL_KEYS.has(key)) return undefined
  return key
}

/**
 * Lenient loader/projection normalizer: keeps recognizable entries and isolates
 * malformed or unsupported entries without discarding the rest of the channel.
 */
export function normalizeModelProtocolOverrides(
  value: unknown,
  provider?: string,
): Record<string, ExplicitModelProtocol> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const normalized: Record<string, ExplicitModelProtocol> = {}
  for (const [rawKey, rawProtocol] of Object.entries(value)) {
    const key = isValidModelProtocolKey(rawKey)
    if (!key) continue
    if (provider !== undefined) {
      if (isAllowedExplicitModelProtocol(provider, rawProtocol)) normalized[key] = rawProtocol
    } else if (isExplicitModelProtocol(rawProtocol)) {
      normalized[key] = rawProtocol
    }
  }
  return normalized
}

/**
 * Strict boundary validator for explicit configuration writes (IPC and tools).
 */
export function validateModelProtocolOverridesUpdate(
  value: unknown,
  provider: string,
): Record<string, ExplicitModelProtocol> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('provider_protocol_invalid')
  }
  if (!supportsModelProtocolOverrides(provider)) {
    throw new Error('provider_protocol_invalid')
  }
  const validated: Record<string, ExplicitModelProtocol> = {}
  for (const [rawKey, rawProtocol] of Object.entries(value)) {
    const key = isValidModelProtocolKey(rawKey)
    if (!key || !isAllowedExplicitModelProtocol(provider, rawProtocol)) {
      throw new Error('provider_protocol_invalid')
    }
    validated[key] = rawProtocol
  }
  return validated
}

export function resolveModelProtocolOverride(
  modelProtocols: unknown,
  model: string | null | undefined,
  provider?: string,
): ExplicitModelProtocol | undefined {
  if (!modelProtocols || typeof modelProtocols !== 'object' || Array.isArray(modelProtocols)) return undefined
  const trimmed = model?.trim()
  if (!trimmed) return undefined
  const record = modelProtocols as Record<string, unknown>
  const lookup = (candidate: string): ExplicitModelProtocol | undefined => {
    if (!candidate || FORBIDDEN_MODEL_PROTOCOL_KEYS.has(candidate) || !Object.prototype.hasOwnProperty.call(record, candidate)) {
      return undefined
    }
    const value = record[candidate]
    if (provider !== undefined) {
      return isAllowedExplicitModelProtocol(provider, value) ? value : undefined
    }
    return isExplicitModelProtocol(value) ? value : undefined
  }
  const direct = lookup(trimmed)
  if (direct) return direct
  const withoutSyntheticPrefix = trimmed.replace(/^api_[^:]+::/iu, '')
  return withoutSyntheticPrefix !== trimmed ? lookup(withoutSyntheticPrefix) : undefined
}

/**
 * Infers the native wire protocol for a model on a multi-protocol gateway when
 * the user explicitly selects `by_model` routing:
 * - Claude -> Anthropic Messages
 * - Gemini -> Google Gemini generateContent
 * - GPT-5+/6+ / GPT-Daybreak / codex-auto-review -> OpenAI Responses
 * - Everything else (DeepSeek, Qwen, Kimi, GLM, MiniMax, GPT-4o, OSS, unknown) -> OpenAI Chat Completions
 */
export function inferNativeModelWireProtocol(model: string | null | undefined): ExplicitModelProtocol {
  const slug = normalizeCanonicalModelSlug(model)
  if (!slug) return 'chat_completions'
  if (CLAUDE_NATIVE_WIRE_MODEL_RE.test(slug)) return 'anthropic_messages'
  if (GEMINI_NATIVE_WIRE_MODEL_RE.test(slug)) return 'google_generate_content'
  if (supportsNativeApplyPatchModel(slug)) return 'responses'
  return 'chat_completions'
}

export function resolveEffectiveChannelProtocolPreference(input: Readonly<{
  provider: string
  baseUrl?: string
  model?: string | null
  openaiProtocol?: OpenAIProtocolPreference
  modelProtocols?: ModelProtocolOverrides
}>): ExplicitModelProtocol {
  const provider = input.provider.trim().toLowerCase()
  const modelOverride = resolveModelProtocolOverride(input.modelProtocols, input.model, provider)
  if (modelOverride) return modelOverride
  if (input.openaiProtocol === 'by_model' && supportsByModelProtocolSelection(provider)) {
    return inferNativeModelWireProtocol(input.model)
  }
  if (input.openaiProtocol && input.openaiProtocol !== 'auto' && isAllowedExplicitModelProtocol(provider, input.openaiProtocol)) {
    return input.openaiProtocol
  }
  const plan = subscriptionPreset(provider)
  if (plan) return plan.protocol
  // The dedicated search model is a Chat Completions endpoint, unlike Responses web_search.
  if (provider === 'openai' && resolveOfficialOpenAIEndpoint(input.baseUrl)
    && /^gpt-5-search-api(?:-2025-10-14)?$/u.test(input.model?.trim() ?? '')) return 'chat_completions'
  // Kimi Responses starts with K3. Older account-visible models still use Chat.
  if (provider === 'moonshotai' && matchesOfficialAutoResponsesAllowlist(provider, input.baseUrl)
    && /^(?:kimi-k2|moonshot-v1)(?:[.-]|$)/u.test(input.model?.trim() ?? '')) return 'chat_completions'
  const autoMode = resolveAutoChannelProtocolMode(provider, input.baseUrl)
  return autoMode === 'by_model' ? inferNativeModelWireProtocol(input.model) : autoMode
}

const OPENAI_ONLY_ADAPTER_PROVIDERS = new Set([
  'deepseek',
  'openai',
  'google',
  'qwen',
  'moonshotai',
  'zhipuai',
  'volcengine',
  'tencent_hunyuan',
  'xiaomi_mimo',
  'meta_muse',
  'google-vertex',
])

export function allowedProtocolAdapterBaseProtocols(provider: string): readonly ProviderAdapterBaseProtocol[] {
  const normalized = provider.trim().toLowerCase()
  if (normalized === 'openai-codex' || isXaiChannel(normalized) || normalized === 'doubao_voice') return []
  if (normalized === 'anthropic') return ['anthropic-messages']
  if (OPENAI_ONLY_ADAPTER_PROVIDERS.has(normalized)) return ['openai-compatible']
  return ['openai-compatible', 'anthropic-messages']
}

/** Subscription and stateful Responses-only owners do not bind wire adapters. */
export function supportsProtocolAdapterBinding(provider: string): boolean {
  return allowedProtocolAdapterBaseProtocols(provider).length > 0
}

const QWEN_OFFICIAL_RESPONSES_PUBLIC_HOSTS: readonly string[] = Object.freeze([
  'dashscope.aliyuncs.com',
  'dashscope-intl.aliyuncs.com',
  'dashscope-us.aliyuncs.com',
  'cn-hongkong.dashscope.aliyuncs.com',
])
const QWEN_OFFICIAL_WORKSPACE_HOST_RE = /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/u

export function isOfficialQwenHost(hostname: string): boolean {
  return QWEN_OFFICIAL_RESPONSES_PUBLIC_HOSTS.includes(hostname) || QWEN_OFFICIAL_WORKSPACE_HOST_RE.test(hostname)
}

const MOONSHOT_OFFICIAL_RESPONSES_HOSTS: readonly string[] = Object.freeze([
  'api.moonshot.cn',
  'api.moonshot.ai',
])
const ZHIPU_OFFICIAL_RESPONSES_HOSTS: readonly string[] = Object.freeze([
  'open.bigmodel.cn',
  'api.z.ai',
])

function parseStrictHttpsEndpoint(value?: string | null, fallback?: string): { hostname: string; pathname: string } | undefined {
  const raw = value?.trim() || fallback
  if (!raw) return undefined
  const endpoint = parseRuntimeUrl(raw)
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.port || endpoint.username
    || endpoint.password || endpoint.search || endpoint.hash) {
    return undefined
  }
  return {
    hostname: endpoint.hostname.toLowerCase(),
    pathname: endpoint.pathname.replace(/\/+$/u, ''),
  }
}

export function resolveOfficialQwenHostname(baseUrl?: string): string | undefined {
  const endpoint = parseStrictHttpsEndpoint(baseUrl, QWEN_DEFAULT_BASE_URL)
  return endpoint?.pathname === '/compatible-mode/v1' && isOfficialQwenHost(endpoint.hostname)
    ? endpoint.hostname : undefined
}

/** Vision and streamed events depend on the official endpoint, independently of the selected protocol. */
export function isOfficialDeepSeekOpenAIEndpoint(baseUrl?: string): boolean {
  const endpoint = parseStrictHttpsEndpoint(baseUrl, DEEPSEEK_DEFAULT_BASE_URL)
  return endpoint?.hostname === 'api.deepseek.com' && (endpoint.pathname === '' || endpoint.pathname === '/v1')
}

/** Only switch paths on a recognized first-party origin. A relay owns its complete supplied path. */
export function officialDualProtocolEndpoints(provider: string, baseUrl?: string) {
  const deepseek = provider === 'deepseek'
  if (!deepseek && provider !== 'moonshotai') return undefined
  const endpoint = parseStrictHttpsEndpoint(baseUrl, deepseek ? DEEPSEEK_DEFAULT_BASE_URL : KIMI_DEFAULT_BASE_URL)
  if (!endpoint || !['', '/v1', '/anthropic', '/anthropic/v1'].includes(endpoint.pathname)) return undefined
  if (deepseek ? endpoint.hostname !== 'api.deepseek.com' : !MOONSHOT_OFFICIAL_RESPONSES_HOSTS.includes(endpoint.hostname)) return undefined
  const origin = 'https://' + endpoint.hostname
  return { messages: origin + '/anthropic', openai: deepseek ? origin : origin + '/v1' }
}

export function selectedProtocolBaseUrl(provider: string, baseUrl: string | undefined, preference?: OpenAIProtocolPreference): string | undefined {
  if (!preference || preference === 'auto') return baseUrl
  if (provider === 'zhipuai') {
    // https://docs.bigmodel.cn/cn/guide/develop/responses/introduction
    const endpoint = parseStrictHttpsEndpoint(baseUrl, GLM_DEFAULT_BASE_URL)
    if (endpoint?.hostname !== 'open.bigmodel.cn') return baseUrl
    if (preference === 'responses' && endpoint.pathname === '/api/paas/v4') return 'https://open.bigmodel.cn/api/v1'
    if (preference === 'chat_completions' && endpoint.pathname === '/api/v1') return GLM_DEFAULT_BASE_URL
    return baseUrl
  }
  const endpoints = officialDualProtocolEndpoints(provider, baseUrl)
  if (!endpoints) return baseUrl
  if (preference === 'anthropic_messages') return endpoints.messages
  return baseUrl && /\/anthropic(?:\/v1)?\/?$/iu.test(baseUrl) ? endpoints.openai : baseUrl
}

/**
 * Official auto-Responses allowlist for OpenAI-compatible channels when the
 * user leaves API protocol on `auto`. Third-party relays and legacy paths
 * (such as Zhipu `/api/paas/v4` or deprecated DashScope `/api/v2/...`) stay on
 * Chat Completions unless explicitly switched to `responses`.
 */
export function matchesOfficialAutoResponsesAllowlist(provider: string, baseUrl?: string): boolean {
  if (provider === 'kimi_code') return !!subscriptionRoute(provider, baseUrl)
  switch (provider) {
    case 'meta_muse':
      return isOfficialMetaEndpoint(baseUrl)
    case 'openai':
      return resolveOfficialOpenAIEndpoint(baseUrl) !== undefined
    case 'qwen':
      return resolveOfficialQwenHostname(baseUrl) !== undefined
    case 'moonshotai': {
      // Moonshot / Kimi Responses API: /v1/responses
      const endpoint = parseStrictHttpsEndpoint(baseUrl, KIMI_DEFAULT_BASE_URL)
      return endpoint !== undefined
        && MOONSHOT_OFFICIAL_RESPONSES_HOSTS.includes(endpoint.hostname)
        && endpoint.pathname === '/v1'
    }
    case 'zhipuai': {
      // Zhipu GLM Responses API lives under /api/v1/responses; default /api/paas/v4 is Chat Completions only.
      const endpoint = parseStrictHttpsEndpoint(baseUrl)
      return endpoint !== undefined
        && ZHIPU_OFFICIAL_RESPONSES_HOSTS.includes(endpoint.hostname)
        && endpoint.pathname === '/api/v1'
    }
    default:
      return false
  }
}

export function isKnownOpenRouterEndpoint(baseUrl?: string): boolean {
  const endpoint = parseStrictHttpsEndpoint(baseUrl)
  return endpoint !== undefined
    && endpoint.hostname === 'openrouter.ai'
    && endpoint.pathname === '/api/v1'
}

function isKnownOpenCodeZenEndpoint(baseUrl?: string): boolean {
  const endpoint = parseStrictHttpsEndpoint(baseUrl)
  return endpoint !== undefined
    && endpoint.hostname === 'opencode.ai'
    && (endpoint.pathname === '/zen/v1' || endpoint.pathname === '/zen/go/v1')
}

/** Recognized public gateways that support `include: ['reasoning.encrypted_content']` on Responses. */
export function isKnownEncryptedReasoningGatewayEndpoint(baseUrl?: string): boolean {
  return isKnownOpenRouterEndpoint(baseUrl) || isKnownOpenCodeZenEndpoint(baseUrl)
}

/**
 * Resolves the automatic (`openaiProtocol === 'auto'`) routing mode for a channel:
 * - Recognized multi-protocol gateways (OpenCode Zen / Go) auto-route per model.
 * - Official auto-Responses allowlist endpoints and OpenRouter auto-select Responses.
 * - All other third-party relays (SiliconFlow, Groq, custom proxies, legacy paths) stay on Chat Completions.
 */
export function resolveAutoChannelProtocolMode(
  provider: string,
  baseUrl?: string,
): 'responses' | 'by_model' | 'chat_completions' {
  const normalized = provider.trim().toLowerCase()
  if (normalized === 'kimi_code') return 'responses'
  // Keep Responses opt-in for the DeepSeek channel, including custom gateway URLs.
  if (normalized === 'deepseek' || !supportsOpenAIProtocolSelection(normalized)) return 'chat_completions'
  if (supportsByModelProtocolSelection(normalized) && isKnownOpenCodeZenEndpoint(baseUrl)) {
    return 'by_model'
  }
  if (matchesOfficialAutoResponsesAllowlist(normalized, baseUrl) || isKnownOpenRouterEndpoint(baseUrl)) {
    return 'responses'
  }
  return 'chat_completions'
}

export function resolvesToOpenAIResponses(provider: string, baseUrl?: string, preference?: OpenAIProtocolPreference): boolean {
  if (preference && preference !== 'auto' && supportsOpenAIProtocolSelection(provider)) return preference === 'responses'
  return resolveAutoChannelProtocolMode(provider, baseUrl) === 'responses'
}
