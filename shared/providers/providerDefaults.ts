// SPDX-License-Identifier: MPL-2.0
import { tryReadGoogleVertexEndpoint } from './capabilities/google-vertex'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import { subscriptionPreset, subscriptionRoute } from './subscriptionPresets'

export const OPENAI_COMPATIBLE_DEFAULT_BASE_URL = 'https://api.openai.com/v1' as const
export const OPENAI_COMPATIBLE_LEGACY_FALLBACK_MODEL = 'gpt-6.2-sol' as const

// https://developers.openai.com/api/docs/guides/your-data#data-residency
export const OPENAI_OFFICIAL_API_HOSTS: readonly string[] = Object.freeze([
  'api.openai.com', 'us.api.openai.com', 'eu.api.openai.com', 'au.api.openai.com',
  'ca.api.openai.com', 'jp.api.openai.com', 'in.api.openai.com', 'sg.api.openai.com',
  'kr.api.openai.com', 'gb.api.openai.com', 'ae.api.openai.com',
])

/** Resolve the public OpenAI API route without moving a request to a different region. */
export function resolveOfficialOpenAIEndpoint(value?: string | null): string | undefined {
  const endpoint = parseRuntimeUrl(value?.trim() || OPENAI_COMPATIBLE_DEFAULT_BASE_URL)
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.port || endpoint.username
    || endpoint.password || endpoint.search || endpoint.hash
    || endpoint.pathname.replace(/\/+$/u, '') !== '/v1'
    || !OPENAI_OFFICIAL_API_HOSTS.includes(endpoint.hostname)) return undefined
  return `https://${endpoint.hostname}/v1`
}

export function isOfficialOpenAIGlobalEndpoint(value?: string | null): boolean {
  return resolveOfficialOpenAIEndpoint(value) === OPENAI_COMPATIBLE_DEFAULT_BASE_URL
}

export const GOOGLE_OPENAI_COMPATIBLE_DEFAULT_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/openai/' as const

export const GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta' as const

export function isOfficialGoogleGenerateContentBaseUrl(value?: string | null): boolean {
  const endpoint = parseRuntimeUrl(value?.trim() || GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL)
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.port || endpoint.username
    || endpoint.password || endpoint.search || endpoint.hash
    || endpoint.hostname !== 'generativelanguage.googleapis.com') {
    return false
  }
  const pathname = endpoint.pathname.replace(/\/+$/u, '')
  return pathname === '/v1beta' || pathname === '/v1beta/openai' || pathname === '/v1'
}

export function isOfficialGoogleVertexOpenApiBaseUrl(value?: string | null): boolean {
  return tryReadGoogleVertexEndpoint(value ?? undefined) !== undefined
}

export const OPENAI_CODEX_DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api' as const
export const OPENAI_CODEX_MODEL = 'gpt-6.2-sol' as const
/** First-use/offline fallback only. Saved subscription catalogs normally discover
 * the official stable release dynamically and retain the last working version.
 * This is independent of both the HBS version and any locally installed CLI. */
export const OPENAI_CODEX_CATALOG_COMPATIBILITY_VERSION = '0.177.3' as const
export const OPENAI_CODEX_FALLBACK_MODELS = [
  OPENAI_CODEX_MODEL,
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
] as const

export function resolveOfficialOpenAICodexEndpoint(value?: string | null): string | undefined {
  const endpoint = parseRuntimeUrl(value?.trim() || OPENAI_CODEX_DEFAULT_BASE_URL)
  if (
    !endpoint
    || endpoint.protocol !== 'https:'
    || endpoint.port
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
  ) {
    return undefined
  }
  const pathname = endpoint.pathname.replace(/\/+$/u, '')
  if (
    endpoint.hostname === 'chatgpt.com'
    && (
      pathname === '/backend-api'
      || pathname === '/backend-api/codex'
      || pathname === '/backend-api/codex/responses'
    )
  ) {
    return OPENAI_CODEX_DEFAULT_BASE_URL
  }
  return resolveOfficialOpenAIEndpoint(value)
}

export const XAI_DEFAULT_BASE_URL = 'https://api.x.ai/v1' as const
export const XAI_DEFAULT_MODEL = 'grok-4.7' as const

export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com' as const
export const DEEPSEEK_FALLBACK_MODEL = 'deepseek-flash' as const

export const ANTHROPIC_MESSAGES_DEFAULT_BASE_URL = 'https://api.anthropic.com' as const

export function isOfficialAnthropicMessagesBaseUrl(value?: string | null): boolean {
  const endpoint = parseRuntimeUrl(value?.trim() || ANTHROPIC_MESSAGES_DEFAULT_BASE_URL)
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.port || endpoint.username
    || endpoint.password || endpoint.search || endpoint.hash
    || endpoint.hostname !== 'api.anthropic.com') {
    return false
  }
  return ['', '/v1'].includes(endpoint.pathname.replace(/\/+$/u, ''))
}

export const QWEN_DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1' as const
export const KIMI_DEFAULT_BASE_URL = 'https://api.moonshot.cn/v1' as const
export const GLM_DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4' as const
export const MINIMAX_DEFAULT_BASE_URL = 'https://api.minimax.cn/anthropic' as const
export const MINIMAX_DEFAULT_MODEL = 'MiniMax-M3.1-Flash' as const
export const HUNYUAN_DEFAULT_BASE_URL = 'https://tokenhub.tencentmaas.com/v1' as const
export const META_DEFAULT_BASE_URL = 'https://api.meta.ai/v1' as const
export const MIMO_DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1' as const
export const VOLCENGINE_DEFAULT_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3' as const

/** Official API presets shared by the channel editors. Saved channels retain their own identity and endpoint. */
export const OFFICIAL_API_PROVIDER_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', defaultEndpoint: DEEPSEEK_DEFAULT_BASE_URL },
  { id: 'openai', name: 'OpenAI', defaultEndpoint: OPENAI_COMPATIBLE_DEFAULT_BASE_URL },
  { id: 'anthropic', name: 'Anthropic', defaultEndpoint: ANTHROPIC_MESSAGES_DEFAULT_BASE_URL },
  { id: 'google', name: 'Gemini', defaultEndpoint: GOOGLE_OPENAI_COMPATIBLE_DEFAULT_BASE_URL },
  { id: 'xai', name: 'xAI', defaultEndpoint: XAI_DEFAULT_BASE_URL },
  { id: 'qwen', name: 'Qwen / 阿里云百炼', defaultEndpoint: QWEN_DEFAULT_BASE_URL },
  { id: 'moonshotai', name: 'Kimi / 月之暗面', defaultEndpoint: KIMI_DEFAULT_BASE_URL },
  { id: 'zhipuai', name: 'GLM / 智谱', defaultEndpoint: GLM_DEFAULT_BASE_URL },
  { id: 'minimax', name: 'MiniMax', defaultEndpoint: MINIMAX_DEFAULT_BASE_URL },
  { id: 'volcengine', name: '豆包 / 火山方舟', defaultEndpoint: VOLCENGINE_DEFAULT_BASE_URL },
  { id: 'tencent_hunyuan', name: '腾讯混元 / Tencent Hy', defaultEndpoint: HUNYUAN_DEFAULT_BASE_URL },
  { id: 'xiaomi_mimo', name: '小米 MiMo', defaultEndpoint: MIMO_DEFAULT_BASE_URL },
  { id: 'meta_muse', name: 'Meta Muse', defaultEndpoint: META_DEFAULT_BASE_URL },
  { id: 'google-vertex', name: 'Google Vertex AI', defaultEndpoint: '' },
] as const

// Voice-only service. Keep it out of onboarding choices for the primary chat model.
export const DOUBAO_VOICE_ENDPOINT = 'https://openspeech.bytedance.com/api/v3'

/** A missing endpoint may use a preset. A damaged explicit endpoint cannot. */
export const UNREADABLE_PROVIDER_ROUTE_ENDPOINT = Object.freeze({ kind: 'unreadable-provider-endpoint' } as const)
export type ProviderRouteEndpoint = string | null | typeof UNREADABLE_PROVIDER_ROUTE_ENDPOINT

export function isUnreadableProviderRouteEndpoint(value: unknown): value is typeof UNREADABLE_PROVIDER_ROUTE_ENDPOINT {
  return Boolean(value && typeof value === 'object' && 'kind' in value && value.kind === UNREADABLE_PROVIDER_ROUTE_ENDPOINT.kind)
}

export function normalizeProviderRouteEndpoint(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('provider_endpoint_invalid')
  const configured = value.trim()
  if (!configured) return undefined
  const endpoint = parseRuntimeUrl(configured)
  if (!endpoint || (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:')) {
    throw new Error('provider_endpoint_invalid')
  }
  return configured
}

/** Canonical route endpoint identity shared by model discovery and dispatch. */
export function resolveProviderRouteBaseUrl(
  provider: string | null | undefined,
  configuredBaseUrl: ProviderRouteEndpoint | undefined,
): string | undefined {
  const configured = normalizeProviderRouteEndpoint(configuredBaseUrl)
  if (configured) return configured
  const id = provider?.trim().toLowerCase()
  if (id === 'doubao_voice') return DOUBAO_VOICE_ENDPOINT
  if (id === 'openai-codex') return OPENAI_CODEX_DEFAULT_BASE_URL
  if (id === 'grok_subscription' || id === 'xai_api') return XAI_DEFAULT_BASE_URL
  return subscriptionPreset(id)?.defaultEndpoint || OFFICIAL_API_PROVIDER_PRESETS.find(preset => preset.id === id)?.defaultEndpoint || undefined
}

/** Credentialed requests must have a channel-owned destination before reaching an SDK. */
export function requireProviderRouteBaseUrl(
  provider: string | null | undefined,
  configuredBaseUrl: ProviderRouteEndpoint | undefined,
): string {
  const endpoint = resolveProviderRouteBaseUrl(provider, configuredBaseUrl)
  if (!endpoint) throw new Error('provider_endpoint_invalid')
  const plan = subscriptionPreset(provider?.trim().toLowerCase())
  if (plan && !subscriptionRoute(plan.id, endpoint)) throw new Error('provider_endpoint_invalid')
  return endpoint
}

export function isDeepSeekLegacyModel(model: string | null | undefined): boolean {
  return model === 'deepseek-chat' || model === 'deepseek-reasoner'
}
