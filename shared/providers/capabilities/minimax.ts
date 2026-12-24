// SPDX-License-Identifier: MPL-2.0
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type CompatibleRoute, type PolicyInput } from './types'

const ALL_TIERS = ['low', 'mid', 'high', 'xhigh', 'max'] as const

export function isOfficialMiniMaxEndpoint(endpoint: string): boolean {
  return /^https:\/\/api\.(?:minimax\.(?:cn|io)|minimaxi\.com)\/(?:v1|anthropic(?:\/v1)?)\/*$/u.test(endpoint.trim())
}

export function isMiniMaxHostedFlash(route: CompatibleRoute, model: string): boolean {
  return route.provider.trim().toLowerCase() === 'minimax' && !route.protocolAdapterId
    && model.trim().toLowerCase() === 'deepseek-flash' && (!route.baseUrl || isOfficialMiniMaxEndpoint(route.baseUrl))
}

// https://platform.minimax.cn/docs/guides/text-models-matrix — thinking defaults to on.
export function miniMaxHostedFlashSampling(config: Readonly<{ temperature?: number; topP?: number }>, disabled: boolean) {
  const { temperature, topP } = config
  if (disabled) return typeof temperature === 'number' && temperature >= 0 && temperature <= 2 ? { temperature } : {}
  return typeof topP === 'number' && topP >= 0.95 && topP <= 1 ? { top_p: topP } : {}
}

export function miniMaxPolicy({ provider, id, baseUrl, exact }: PolicyInput): CompatibleModelPolicy {
  if (exact && isMiniMaxHostedFlash({ provider, baseUrl }, id)) {
    return { reasoning: reasoning('minimax-effort', 'disabled', ALL_TIERS, true) }
  }
  // These models have fixed sampling on the public Chat route.
  const fixed = exact && provider === 'minimax' && (!baseUrl || isOfficialMiniMaxEndpoint(baseUrl))
    ? { omitTemperature: true as const } : {}
  if (id === 'minimax-m4' || id === 'minimax-m4-highspeed' || id === 'minimax-m3.1-flash') {
    return { reasoning: { ...reasoning('minimax-effort', 'unsupported', ALL_TIERS, true), ...fixed } }
  }
  if (id === 'minimax-m3') return { reasoning: { ...reasoning('minimax-toggle', 'disabled', TOGGLE_TIERS, false), ...fixed } }
  if (/^minimax-m2(?:\.[157])?(?:-highspeed)?$/u.test(id)) {
    return { reasoning: reasoning('minimax-always', 'unsupported', TOGGLE_TIERS, false) }
  }
  return {}
}
