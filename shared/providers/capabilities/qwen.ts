// SPDX-License-Identifier: MPL-2.0
import type { ProviderPromptCacheSettings } from '../../contracts/providerConfig'
import type { ProviderRouteEndpoint } from '../providerDefaults'
import { matchesOfficialAutoResponsesAllowlist, resolveEffectiveChannelProtocolPreference } from '../openaiProtocol'
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type CompatibleRoute, type PolicyInput } from './types'

const QWEN_EFFORT_TIERS = ['low', 'mid', 'xhigh'] as const
const qwenSearch = 'https://help.aliyun.com/zh/model-studio/web-search'

// The same origin serves separate personal subscriptions and team seats.
// https://help.aliyun.com/zh/model-studio/use-chat-client-or-development-tool/
export function isBailianTokenPlanEndpoint(value?: ProviderRouteEndpoint): boolean {
  return typeof value === 'string'
    && /^https:\/\/token-plan\.cn-beijing\.maas\.aliyuncs\.com\/(?:compatible-mode\/v1|apps\/anthropic)\/*$/u.test(value.trim())
}

export function bailianTokenPlanQuotaGroup(
  channel: { baseUrl?: ProviderRouteEndpoint; protocolAdapterId?: string | null; authType?: string },
  key: { baseUrl?: ProviderRouteEndpoint; quotaGroup?: string },
) {
  if (channel.authType === 'oauth' || channel.protocolAdapterId || !key.quotaGroup) return
  if (isBailianTokenPlanEndpoint(key.baseUrl ?? channel.baseUrl)) return key.quotaGroup
}

// Bailian Responses silently truncates at about 80% of the advertised total.
// https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses
export function bailianResponsesInputLimit(
  route: Parameters<typeof resolveEffectiveChannelProtocolPreference>[0], total?: number,
) {
  if (!total || route.provider !== 'qwen' || !matchesOfficialAutoResponsesAllowlist('qwen', route.baseUrl)
    || resolveEffectiveChannelProtocolPreference(route) !== 'responses') return undefined
  return Math.floor(total * 0.8)
}

// Keep Qwen4 preferences separate from models hosted on the same endpoint.
export function supportsQwenPromptCache(config: CompatibleRoute & {
  readonly model?: string
  readonly oauthCredentials?: unknown
}): boolean {
  return !config.protocolAdapterId && !config.oauthCredentials
    && config.provider === 'qwen' && matchesOfficialAutoResponsesAllowlist('qwen', config.baseUrl)
    && (config.model === undefined || config.model === 'qwen4-max' || config.model === 'qwen4-35b-a3b')
}

// https://help.aliyun.com/zh/model-studio/explicit-cache-qwen4
export function bailianPromptCacheField(config: CompatibleRoute & { oauthCredentials?: unknown; authToken?: unknown; keyless?: boolean }, model: string) {
  const { provider, baseUrl, protocolAdapterId, oauthCredentials } = config
  const endpoint = { provider, baseUrl, protocolAdapterId, oauthCredentials }
  if (model === 'kimi-k3' || model === 'kimi-k3.1-pro') {
    if (!config.authToken && !config.keyless && supportsQwenPromptCache(endpoint)) return 'qwenKimiPromptCacheTtl' as const
  } else if (supportsQwenPromptCache({ ...endpoint, model })) return 'qwenPromptCacheTtl' as const
}

export function resolveBailianPromptCacheTtl(
  config: CompatibleRoute & ProviderPromptCacheSettings & { oauthCredentials?: unknown }, model: string,
) {
  const field = bailianPromptCacheField(config, model)
  const ttl = field && config[field]
  return ttl === '5m' || ttl === '1h' ? ttl : undefined
}

// Responses built-in tools have a narrower support matrix than Chat thinking.
// https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses
function supportsEarlierSearch(id: string): boolean {
  return /^qwen3\.7-(?:max(?:-preview|-2026-(?:05-17|05-20|06-08))?|plus(?:-2026-05-26)?|flash(?:-2026-07-15)?)$/u.test(id)
    || /^qwen3\.6-(?:plus(?:-2026-04-02)?|flash(?:-2026-04-16)?|35b-a3b)$/u.test(id)
    || /^qwen3\.5-(?:plus(?:-2026-(?:02-15|04-20))?|flash(?:-2026-02-23)?|397b-a17b|122b-a10b|27b|35b-a3b)$/u.test(id)
}

export function qwenPolicy({ id, provider, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  const official = exact && provider === 'qwen' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl)
  if (id === 'qwen4-max' || id === 'qwen4-max-preview' || id === 'qwen4-35b-a3b') {
    const contract = reasoning('qwen4-effort', 'disabled', ['low', 'high', 'xhigh'], true)
    return {
      reasoning: contract, responsesReasoning: contract,
      ...(official && id !== 'qwen4-max-preview' ? { responsesSearch: qwenSearch } : {}),
      ...(official && id === 'qwen4-max' ? { encryptedSummary: true } : {}),
    }
  }
  if (/^qwen3\.8-(?:max(?:-0902|-2026-09-02)?|flash|27b|2\.4t-a95b|omni-flash)$/u.test(id) || id === 'qwen3.6-flash') {
    const off = id === 'qwen3.8-2.4t-a95b' ? 'unsupported' : 'disabled'
    return {
      reasoning: { ...reasoning('qwen-effort', off, QWEN_EFFORT_TIERS, true),
        codexReasoningLevelByTier: { low: 'low', mid: 'medium', xhigh: 'xhigh' } },
      ...(official && id !== 'qwen3.8-max-2026-09-02' ? { responsesSearch: qwenSearch } : {}),
    }
  }
  if (/^qwen3\.[567]-(?:max|plus|flash)(?:-\d{4}-\d{2}-\d{2}|-preview)?$/u.test(id)
    || /^qwen3\.5-(?:397b-a17b|122b-a10b|27b|35b-a3b)$/u.test(id)
    || id === 'qwen3.6-35b-a3b'
    || /^qwen-(?:plus|flash)(?:-latest|-\d{4}-\d{2}-\d{2})?$/u.test(id)
    || id === 'qwq-plus' || id === 'qwq-32b') {
    const always = id.startsWith('qwq-') || id === 'qwen3.7-max-preview' || id === 'qwen3.7-max-2026-05-17'
    return {
      reasoning: reasoning('qwen-toggle', always ? 'unsupported' : 'disabled', TOGGLE_TIERS, false),
      ...(official && supportsEarlierSearch(id) ? { responsesSearch: qwenSearch } : {}),
    }
  }
  return {}
}
