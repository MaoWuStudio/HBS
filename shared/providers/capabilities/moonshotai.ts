// SPDX-License-Identifier: MPL-2.0
import { matchesOfficialAutoResponsesAllowlist } from '../openaiProtocol'
import { reasoning, THREE_TIERS, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

// Exact wire IDs supported by Kimi's Messages API and K3 caching policy.
// https://platform.kimi.com/docs/api/messages
export const KIMI_K3_MODELS: readonly string[] = ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']

// https://platform.kimi.com/docs/models — no exact shutdown date has been announced.
export function isRetiringKimiModel(id: string) {
  return id === 'kimi-k2.6' || id === 'kimi-k2.7-code' || id === 'kimi-k2.7-code-highspeed'
}

export function kimiPolicy({ id, provider, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  const official = exact && provider === 'moonshotai' && matchesOfficialAutoResponsesAllowlist(provider, baseUrl)
  if (KIMI_K3_MODELS.includes(id)) {
    const contract = { ...reasoning('kimi-effort', 'unsupported', THREE_TIERS, true), omitTemperature: true } as const
    return {
      reasoning: contract,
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
