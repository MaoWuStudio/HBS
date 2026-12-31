// SPDX-License-Identifier: MPL-2.0
import { normalizeCanonicalModelSlug } from '../modelIdentity'
import { isLegacyKimiCodeModel, subscriptionRoute } from '../subscriptionPresets'
import { reasoning, THREE_TIERS, TOGGLE_TIERS } from './types'
import type { CompatibleModelPolicy, CompatibleRoute, PolicyInput } from './types'
import { deepseekPolicy } from './deepseek'
import { matchesOfficialAutoResponsesAllowlist } from '../openaiProtocol'
import { resolveOfficialOpenAIEndpoint } from '../providerDefaults'
import { hunyuanPolicy, isOfficialHunyuanEndpoint } from './hunyuan'
import { mimoPolicy, isOfficialMimoEndpoint } from './xiaomi'
import { metaPolicy, isOfficialMetaEndpoint } from './meta'
import { kimiPolicy } from './moonshotai'
import { miniMaxPolicy, isOfficialMiniMaxEndpoint } from './minimax'
import { openaiPolicy } from './openai'
import { qwenPolicy } from './qwen'
import { arkPolicy, isOfficialArkEndpoint } from './volcengine'
import { glmPolicy } from './zhipuai'

/** Keep the editor's output field and the transmitted Chat parameters in sync. */
export function chatRouteParameters(route: CompatibleRoute) {
  const provider = route.provider.trim().toLowerCase()
  const { baseUrl, protocolAdapterId } = route
  const plan = !protocolAdapterId && subscriptionRoute(provider, baseUrl)
  const openai = provider === 'openai' && Boolean(resolveOfficialOpenAIEndpoint(baseUrl))
  const sessionKey = !protocolAdapterId && (openai
    || (provider === 'moonshotai' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl))
    || (provider === 'meta_muse' && isOfficialMetaEndpoint(baseUrl))
    || (provider === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(baseUrl)))
  const modern = openai || sessionKey || (plan && ['xiaomi_mimo', 'tencent_hunyuan', 'moonshotai'].includes(plan.vendor)) || (!protocolAdapterId && (
    (provider === 'xiaomi_mimo' && isOfficialMimoEndpoint(baseUrl))
    || (provider === 'minimax' && (!baseUrl || isOfficialMiniMaxEndpoint(baseUrl)))
  ))
  return {
    outputLimit: modern ? 'max_completion_tokens' as const : 'max_tokens' as const,
    promptCacheKey: sessionKey || (!protocolAdapterId && provider === 'volcengine' && isOfficialArkEndpoint(baseUrl)),
  }
}

const policies = new Map<string, (input: PolicyInput) => CompatibleModelPolicy>([
  ['deepseek', deepseekPolicy], ['openai', openaiPolicy],
  ['qwen', qwenPolicy], ['bailian', qwenPolicy], ['aliyun', qwenPolicy],
  ['moonshotai', kimiPolicy], ['moonshot', kimiPolicy], ['kimi', kimiPolicy],
  ['zhipuai', glmPolicy], ['zhipu', glmPolicy], ['glm', glmPolicy],
  ['minimax', miniMaxPolicy],
  ['meta_muse', metaPolicy],
  ['tencent_hunyuan', hunyuanPolicy], ['xiaomi_mimo', mimoPolicy],
  ['volcengine', arkPolicy], ['doubao', arkPolicy], ['ark', arkPolicy], ['byteplus', arkPolicy],
])

/**
 * Model aliases may share reasoning parameters. Hosted features require a matching
 * deployment and its documented wire ID. Never rewrite the model sent upstream.
 * An unrecognized provider or model keeps the generic compatibility path.
 */
export function resolveCompatibleModelPolicy(route: CompatibleRoute, model: string): CompatibleModelPolicy {
  const direct = !route.protocolAdapterId
  const provider = route.provider.trim().toLowerCase()
  const raw = model.trim().toLowerCase()
  const id = normalizeCanonicalModelSlug(model)
  const exact = direct && raw === id
  const plan = direct && subscriptionRoute(provider, route.baseUrl)
  if (plan && exact && plan.id === 'kimi_code') {
    if (!plan.models.some(item => item === raw) && !isLegacyKimiCodeModel(raw)) return {}
    // Code has its own model IDs and three efforts. Never send the API-only
    // cache or hosted search options, or a disabled thinking request to K3.2.
    const contract = raw === 'kimi-for-coding-highspeed'
      ? reasoning('kimi-always', 'unsupported', TOGGLE_TIERS, false)
      : reasoning('kimi-effort', 'unsupported', THREE_TIERS, true)
    const fixed = { ...contract, omitTemperature: true } as const
    return { reasoning: fixed, responsesReasoning: fixed, vision: true }
  }
  if (plan && plan.vendor !== 'moonshotai') {
    // The vendor's base chat parameters apply, not its pay-as-you-go hosted tools or cache.
    const policy = policies.get(plan.vendor)?.({ provider: plan.vendor, raw, id, exact, direct, baseUrl: undefined })
    if (policy?.reasoning) return { reasoning: policy.reasoning, ...(policy.vision && { vision: true }) }
    return {}
  }
  const resolve = policies.get(provider)
  if (!resolve) return {}
  return resolve({ provider, raw, id, exact, direct, baseUrl: route.baseUrl })
}
