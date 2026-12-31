// SPDX-License-Identifier: MPL-2.0
import { matchesOfficialAutoResponsesAllowlist, officialDualProtocolEndpoints } from '../openaiProtocol'
import { reasoning, THREE_TIERS, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

// Exact wire IDs supported by Kimi's Messages API and K3 caching policy.
// https://platform.kimi.com/docs/api/messages
const FLASH = 'kimi-k3.2-flash'
export const KIMI_K3_MODELS: readonly string[] = ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', FLASH]

// https://platform.kimi.ai/docs/pricing/chat.md and https://platform.kimi.ai/docs/api/responses.md
export const KIMI_FLASH_LIMITS = { context: 1_048_576, output: 1_048_576 } as const

// Share only the effort ladder and fixed sampling. Cache and search depend on the channel.
export function kimiFlashReasoning() {
  return {
    ...reasoning('kimi-effort', 'unsupported', ['low', 'mid', 'high', 'xhigh', 'max'], true),
    codexReasoningLevelByTier: { mid: 'medium', xhigh: 'xhigh' },
    omitTemperature: true,
  } as const
}

// https://platform.kimi.com/docs/models — no exact shutdown date has been announced.
export function isRetiringKimiModel(id: string) {
  return id === 'kimi-k2.6' || id === 'kimi-k2.7-code' || id === 'kimi-k2.7-code-highspeed'
}

export function kimiPolicy({ id, provider, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  const official = exact && provider === 'moonshotai' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl)
  if (KIMI_K3_MODELS.includes(id)) {
    // https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart
    const flash = id === FLASH
    if (flash && (!exact || provider !== 'moonshotai' || !officialDualProtocolEndpoints(provider, baseUrl))) return {}
    const contract = flash ? kimiFlashReasoning() : {
      ...reasoning('kimi-effort', 'unsupported', THREE_TIERS, true),
      omitTemperature: true,
    } as const
    return {
      reasoning: contract,
      ...(flash && { limits: KIMI_FLASH_LIMITS, vision: true as const }),
      ...(official ? {
        responsesReasoning: contract, kimiImplicitCache: true,
        responsesSearch: 'https://platform.kimi.com/docs/api/responses',
      } : {}),
    }
  }
  if (id === 'kimi-k2.6') {
    return { reasoning: { ...reasoning('kimi-toggle', 'disabled', TOGGLE_TIERS, false), omitTemperature: true } }
  }
  if (/^(?:kimi-k2\.7-code(?:-highspeed)?|kimi-k2-thinking(?:-turbo)?)$/u.test(id)) {
    return { reasoning: { ...reasoning('kimi-always', 'unsupported', TOGGLE_TIERS, false), omitTemperature: true } }
  }
  return {}
}
