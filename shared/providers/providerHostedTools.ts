// SPDX-License-Identifier: MPL-2.0
import {
  isOfficialAnthropicMessagesBaseUrl,
  isOfficialGoogleGenerateContentBaseUrl,
  isOfficialGoogleVertexOpenApiBaseUrl,
} from './providerDefaults'
import { GOOGLE_VERTEX_PROVIDER_ID } from './googleVertex'
import { supportsAnthropicHostedSearch } from './capabilities/anthropic'
import { DEEPSEEK_FLASH_MODEL_IDS, deepseekWebSearchEvidence, isOfficialDeepSeekHostedEndpoint } from './capabilities/deepseek'
import { resolveGoogleHostedSearchModelSupport } from './capabilities/google'
import { openaiWebSearchEvidence } from './capabilities/openai'
import { isOfficialArkEndpoint } from './capabilities/volcengine'
import { xaiWebSearchEvidence } from './capabilities/xai'
import { resolveCompatibleModelPolicy } from './capabilities/resolve'

/**
 * 供应商托管工具的纯规则：哪个协议在哪个端点、哪个模型上提供哪种逻辑能力，
 * 以及它在供应商 `tools` 数组里占用的名字。这里不碰 SDK、网络和密钥；
 * wire 编码留给拥有该 profile 的 Provider adapter。
 */
export type ProviderHostedToolCapability = 'web.search'

/** 已实现托管工具通道的协议。 */
export type ProviderHostedToolProtocol =
  | 'openai-responses'
  | 'openai-compatible-chat-completions'
  | 'anthropic-messages'
  | 'google-generate-content'

export type ProviderHostedToolSupport = 'supported' | 'unsupported' | 'unknown'

export interface ProviderHostedToolProfile {
  readonly profileId: string
  readonly protocol: ProviderHostedToolProtocol
  readonly provider: string
  readonly capability: ProviderHostedToolCapability
  /** 供应商 tools 命名空间里占用的名字；同名函数工具与它互斥。 */
  readonly wireName: string
  /** 被它替代的 HBS 逻辑工具；选中托管后这些 Host 工具不再声明。 */
  readonly replacesLogicalTools: readonly string[]
}

export interface ProviderHostedToolSupportEvidence {
  readonly support: ProviderHostedToolSupport
  /** 证据来源；unknown 时说明为什么不知道，便于追溯与复核。 */
  readonly source: string
}

export interface ProviderHostedToolCandidate {
  readonly profile: ProviderHostedToolProfile
  readonly evidence: ProviderHostedToolSupportEvidence
}

export interface ResolveProviderHostedToolCandidateInput {
  /** 当前路由实际使用的 adapter 协议；没有实现托管通道的 adapter 传 undefined。 */
  readonly protocol: ProviderHostedToolProtocol | undefined
  readonly provider: string | null | undefined
  readonly endpoint?: string | null
  readonly protocolAdapterId?: string | null
  readonly model?: string | null
  /** 本轮实际发给供应商的 reasoning effort；不适用或未知时省略。部分证据按型号与档位组合记录。 */
  readonly reasoningEffort?: string | null
  readonly anthropicWebSearch?: boolean
  readonly arkWebSearch?: boolean
  readonly oauth?: boolean
  readonly capability: ProviderHostedToolCapability
}

const HOSTED_WEB_SEARCH_WIRE_NAME = 'web_search'

export const ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID = 'anthropic-messages:web_search_20250305'
export const GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID = 'google-generate-content:google_search'
export const GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID = 'google-vertex-generate-content:google_search'
export const DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID = 'deepseek-chat-completions:deepseek_web_search'

const ANTHROPIC_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: ANTHROPIC_HOSTED_WEB_SEARCH_PROFILE_ID,
  protocol: 'anthropic-messages',
  provider: 'anthropic',
  capability: 'web.search',
  wireName: HOSTED_WEB_SEARCH_WIRE_NAME,
  replacesLogicalTools: Object.freeze(['web_search']),
})

const GOOGLE_VERTEX_ANTHROPIC_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  ...ANTHROPIC_WEB_SEARCH_PROFILE,
  provider: GOOGLE_VERTEX_PROVIDER_ID,
})

const GOOGLE_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID,
  protocol: 'google-generate-content',
  provider: 'google',
  capability: 'web.search',
  wireName: 'google_search',
  replacesLogicalTools: Object.freeze(['web_search']),
})

const GOOGLE_VERTEX_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: GOOGLE_VERTEX_HOSTED_WEB_SEARCH_PROFILE_ID,
  protocol: 'google-generate-content',
  provider: 'google-vertex',
  capability: 'web.search',
  wireName: 'google_search',
  replacesLogicalTools: Object.freeze(['web_search']),
})

const DEEPSEEK_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID,
  protocol: 'openai-compatible-chat-completions',
  provider: 'deepseek',
  capability: 'web.search',
  wireName: 'deepseek_web_search',
  replacesLogicalTools: Object.freeze(['web_search']),
})

const DEEPSEEK_RESPONSES_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  ...DEEPSEEK_WEB_SEARCH_PROFILE,
  profileId: 'deepseek-responses:web_search',
  protocol: 'openai-responses',
  wireName: HOSTED_WEB_SEARCH_WIRE_NAME,
})

const DEEPSEEK_FLASH_RESPONSES_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  ...DEEPSEEK_WEB_SEARCH_PROFILE,
  profileId: 'deepseek-responses:deepseek_web_search',
  protocol: 'openai-responses',
})

const XAI_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: 'xai-responses:web_search',
  protocol: 'openai-responses',
  provider: 'xai',
  capability: 'web.search',
  wireName: HOSTED_WEB_SEARCH_WIRE_NAME,
  replacesLogicalTools: Object.freeze(['web_search']),
})

const OPENAI_WEB_SEARCH_PROFILE: ProviderHostedToolProfile = Object.freeze({
  profileId: 'openai-responses:web_search',
  protocol: 'openai-responses',
  provider: 'openai',
  capability: 'web.search',
  wireName: HOSTED_WEB_SEARCH_WIRE_NAME,
  replacesLogicalTools: Object.freeze(['web_search']),
})

function normalizeEndpoint(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed.replace(/\/+$/u, '') : undefined
}

function normalizeModel(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase()
  return trimmed || undefined
}

/**
 * 解析当前路由是否有可声明的托管工具 profile，以及对它的支持证据。
 * 返回 undefined 表示这条路由的 adapter 没有该能力的托管通道，与 unsupported 不同：
 * unsupported 是有证据的否定，undefined 只是没有实现。
 */
export function resolveProviderHostedToolCandidate(
  input: ResolveProviderHostedToolCandidateInput,
): ProviderHostedToolCandidate | undefined {
  if (input.capability !== 'web.search') return undefined
  const provider = input.provider?.trim().toLowerCase()
  const endpoint = normalizeEndpoint(input.endpoint)
  const model = normalizeModel(input.model)
  if (input.protocol === 'openai-compatible-chat-completions' && provider === 'deepseek') {
    return {
      profile: DEEPSEEK_WEB_SEARCH_PROFILE,
      evidence: deepseekWebSearchEvidence(endpoint, model),
    }
  }
  if (input.protocol === 'anthropic-messages' && (provider === 'anthropic' || provider === GOOGLE_VERTEX_PROVIDER_ID)) {
    const official = provider === 'anthropic'
      ? endpoint === undefined || isOfficialAnthropicMessagesBaseUrl(endpoint)
      : endpoint !== undefined && isOfficialGoogleVertexOpenApiBaseUrl(endpoint)
    if (provider === 'anthropic' && official && !input.protocolAdapterId && input.anthropicWebSearch !== undefined) {
      return { profile: ANTHROPIC_WEB_SEARCH_PROFILE, evidence: {
        support: input.anthropicWebSearch ? 'supported' : 'unsupported',
        source: 'Claude Models API capabilities.server_tools.web_search',
      } }
    }
    const documented = official && supportsAnthropicHostedSearch(model)
    return {
      profile: provider === GOOGLE_VERTEX_PROVIDER_ID ? GOOGLE_VERTEX_ANTHROPIC_WEB_SEARCH_PROFILE : ANTHROPIC_WEB_SEARCH_PROFILE,
      evidence: {
        support: documented ? 'supported' : 'unknown',
        source: documented
          ? provider === GOOGLE_VERTEX_PROVIDER_ID
            ? 'Anthropic on Vertex AI web search guide: web_search_20250305 (checked 2026-12-09)'
            : 'Anthropic web search guide: web_search_20250305 supported Claude 3.7/4/5 models (checked 2026-12-09)'
          : 'No recorded basic web-search evidence for this Anthropic endpoint and model',
      },
    }
  }
  if (input.protocol === 'google-generate-content') {
    if (provider === 'google') {
      return {
        profile: GOOGLE_WEB_SEARCH_PROFILE,
        evidence: endpoint !== undefined && !isOfficialGoogleGenerateContentBaseUrl(endpoint)
          ? { support: 'unknown', source: 'custom endpoint has no recorded hosted tool evidence' }
          : resolveGoogleHostedSearchModelSupport(model, provider),
      }
    }
    if (provider === 'google-vertex') {
      return {
        profile: GOOGLE_VERTEX_WEB_SEARCH_PROFILE,
        evidence: endpoint === undefined || !isOfficialGoogleVertexOpenApiBaseUrl(endpoint)
          ? { support: 'unknown', source: 'custom endpoint has no recorded hosted tool evidence' }
          : resolveGoogleHostedSearchModelSupport(model, provider),
      }
    }
    return undefined
  }
  if (input.protocol !== 'openai-responses') return undefined
  if (provider && model) {
    const { responsesSearch } = resolveCompatibleModelPolicy({
      provider, baseUrl: endpoint, protocolAdapterId: input.protocolAdapterId,
    }, model)
    const ark = provider === 'volcengine' && !input.protocolAdapterId && !input.oauth && isOfficialArkEndpoint(endpoint)
      ? input.arkWebSearch : undefined
    const source = typeof ark === 'boolean' ? 'Ark Models API features.tools.web_search' : responsesSearch
    if (source) {
      return {
        profile: Object.freeze({ ...OPENAI_WEB_SEARCH_PROFILE, provider, profileId: provider + '-responses:web_search' }),
        evidence: { support: ark === false ? 'unsupported' : 'supported', source },
      }
    }
  }
  if (provider === 'deepseek') {
    if (model && DEEPSEEK_FLASH_MODEL_IDS.includes(model)) {
      return {
        profile: DEEPSEEK_FLASH_RESPONSES_SEARCH_PROFILE,
        evidence: isOfficialDeepSeekHostedEndpoint(endpoint)
          ? { support: 'supported', source: 'https://api-docs.deepseek.com/zh-cn/guides/web_tools/' }
          : { support: 'unknown', source: 'No recorded endpoint evidence for DeepSeek Flash Responses search' },
      }
    }
    return {
      profile: DEEPSEEK_RESPONSES_SEARCH_PROFILE,
      evidence: isOfficialDeepSeekHostedEndpoint(endpoint) && model
        ? { support: model === 'deepseek-v4-pro' ? 'supported' : 'unsupported', source: 'https://api-docs.deepseek.com/api/create-response/' }
        : { support: 'unknown', source: 'No recorded model and endpoint evidence for DeepSeek Responses search' },
    }
  }
  if (provider === 'xai' || provider === 'xai_api') {
    return { profile: XAI_WEB_SEARCH_PROFILE, evidence: xaiWebSearchEvidence(endpoint, model, Boolean(input.oauth || input.protocolAdapterId)) }
  }
  if (provider === 'openai') {
    return {
      profile: OPENAI_WEB_SEARCH_PROFILE,
      evidence: openaiWebSearchEvidence(endpoint, model),
    }
  }
  return undefined
}

/** Host 侧 AIProvider.name 到托管通道协议的映射；未实现的路由得到 undefined。 */
export function resolveProviderHostedToolProtocol(
  providerName: string | null | undefined,
): ProviderHostedToolProtocol | undefined {
  switch (providerName?.trim()) {
    case 'xai-responses':
    case 'openai-responses':
      return 'openai-responses'
    case 'openai-compatible-deepseek':
      return 'openai-compatible-chat-completions'
    case 'anthropic-messages':
      return 'anthropic-messages'
    case 'google-generate-content':
      return 'google-generate-content'
    default:
      return undefined
  }
}
