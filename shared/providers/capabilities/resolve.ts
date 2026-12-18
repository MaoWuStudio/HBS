// SPDX-License-Identifier: MPL-2.0
import { normalizeCanonicalModelSlug } from '../modelIdentity'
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
  const openai = provider === 'openai' && Boolean(resolveOfficialOpenAIEndpoint(baseUrl))
  const sessionKey = !protocolAdapterId && (openai
    || (provider === 'moonshotai' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl))
    || (provider === 'meta_muse' && isOfficialMetaEndpoint(baseUrl))
    || (provider === 'tencent_hunyuan' && isOfficialHunyuanEndpoint(baseUrl)))
  const modern = openai || sessionKey || (!protocolAdapterId && (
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
  const resolve = policies.get(provider)
  if (!resolve) return {}
  const raw = model.trim().toLowerCase()
  const id = normalizeCanonicalModelSlug(model)
  const exact = direct && raw === id
  return resolve({ provider, raw, id, exact, direct, baseUrl: route.baseUrl })
}
