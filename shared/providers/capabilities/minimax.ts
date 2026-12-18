// SPDX-License-Identifier: MPL-2.0
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

const ALL_TIERS = ['low', 'mid', 'high', 'xhigh', 'max'] as const

export function isOfficialMiniMaxEndpoint(endpoint: string): boolean {
  return /^https:\/\/api\.(?:minimax\.(?:cn|io)|minimaxi\.com)\/(?:v1|anthropic(?:\/v1)?)\/*$/u.test(endpoint.trim())
}

export function miniMaxPolicy({ provider, id, baseUrl, exact }: PolicyInput): CompatibleModelPolicy {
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
