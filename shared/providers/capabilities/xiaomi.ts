// SPDX-License-Identifier: MPL-2.0
import { MIMO_DEFAULT_BASE_URL } from '../providerDefaults'
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type CompatibleRoute, type PolicyInput } from './types'

export function isOfficialMimoEndpoint(value?: string): boolean {
  return (value?.trim() || MIMO_DEFAULT_BASE_URL).replace(/\/+$/u, '') === MIMO_DEFAULT_BASE_URL
}

export function isOfficialMimoRoute(route: CompatibleRoute): boolean {
  return route.provider === 'xiaomi_mimo' && !route.protocolAdapterId && isOfficialMimoEndpoint(route.baseUrl)
}

// https://mimo.mi.com/docs/zh-CN/api/chat/openai-api-post
// https://mimo.mi.com/docs/zh-CN/api/chat/responses-post
export function mimoPolicy({ provider, exact, id, baseUrl }: PolicyInput): CompatibleModelPolicy {
  if (!exact || provider !== 'xiaomi_mimo' || !isOfficialMimoEndpoint(baseUrl)
    || !/^mimo-v2\.6-(?:flash|pro(?:-ultraspeed)?)$/u.test(id)) return {}
  const toggle = reasoning('thinking-toggle', 'disabled', TOGGLE_TIERS, false)
  return { reasoning: toggle, responsesReasoning: toggle, responsesReasoningText: true, vision: true, limits: { context: 1_048_576, output: 131_072 } }
}

/** Check the projected fields only. Thinking omits sampling and the host may override the output limit. */
export function assertMimoRequestRanges(
  route: CompatibleRoute,
  policy: CompatibleModelPolicy,
  wire: Readonly<Record<string, unknown> & { model: string }>,
): void {
  const output = policy.limits?.output
  if (output === undefined || !isOfficialMimoRoute(route)) return
  const issues: string[] = []
  const check = (field: string, min: number, max: number) => {
    const value = wire[field]
    if (typeof value === 'number' && !(value >= min && value <= max)) {
      issues.push(`${field} = ${value} [${min}, ${max}]`)
    }
  }
  check('temperature', 0, 1.5)
  check('top_p', 0.01, 1)
  check('max_completion_tokens', 1, output)
  check('max_output_tokens', 1, output)
  if (issues.length) throw new RangeError(`${wire.model} · 参数超出范围 / Out of range · ${issues.join(', ')}`)
}
