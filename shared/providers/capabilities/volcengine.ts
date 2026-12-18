// SPDX-License-Identifier: MPL-2.0
import { VOLCENGINE_DEFAULT_BASE_URL } from '../providerDefaults'
import type { OfficialCompatibleReasoning } from '../openai-compatible/official-compatible-reasoning'
import { reasoning, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

const arkModels = new Set([
  'doubao-seed-evolving', 'doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915',
  'doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-turbo-260628',
])
const STANDARD_THREE_TIERS = ['low', 'mid', 'high'] as const
const FOUR_TIERS = ['low', 'mid', 'high', 'max'] as const

function arkReasoning(id: string): OfficialCompatibleReasoning | undefined {
  if (/^doubao-seed-2[.-]1(?:$|[.-])/u.test(id)) {
    return reasoning('volcengine-effort-max', 'disabled', FOUR_TIERS, true)
  }
  if (/^doubao-seed-(?:2[.-]0|1[.-][68]|code|evolving)(?:$|[.-])/u.test(id)) {
    return reasoning('volcengine-effort', 'disabled', STANDARD_THREE_TIERS, true)
  }
  if (/^doubao-1[.-]5-thinking(?:$|[.-])/u.test(id)) {
    return reasoning('volcengine-toggle', 'disabled', TOGGLE_TIERS, false)
  }
  return undefined
}

export function isOfficialArkEndpoint(value?: string): boolean {
  return !value?.trim() || value.trim().replace(/\/+$/u, '') === VOLCENGINE_DEFAULT_BASE_URL
}

// https://docs.volcengine.com/docs/ark/api-schema-upgrade-notice
// On these deployments reasoning.content replaces the former public summary.
export function usesArkReasoningContent(model: string): boolean {
  return model === 'glm-5-4-261123' || model === 'deepseek-v4-1-flash-261214'
    || model === 'deepseek-v4-1-flash-economy-261214'
}

/** Keep wire indexes for streamed parts. Empty content still permits the old summary. */
export function arkReasoningParts(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return
  const parts = content.map((part: unknown) => {
    if (part && typeof part === 'object' && 'type' in part && part.type === 'reasoning_text'
      && 'text' in part && typeof part.text === 'string') return part.text
    return ''
  })
  return parts.some(Boolean) ? parts : undefined
}

export function arkPolicy({ provider, id, raw, direct, baseUrl }: PolicyInput): CompatibleModelPolicy {
  const contract = arkReasoning(id)
  const official = direct && provider === 'volcengine' && isOfficialArkEndpoint(baseUrl) && arkModels.has(raw)
  return {
    ...(contract ? { reasoning: contract } : {}),
    ...(official ? { responsesSearch: 'https://docs.volcengine.com/docs/ark/web-search?lang=zh', responsesPdf: true } : {}),
  }
}
