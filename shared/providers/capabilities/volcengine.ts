// SPDX-License-Identifier: MPL-2.0
import { VOLCENGINE_DEFAULT_BASE_URL } from '../providerDefaults'
import type { OfficialCompatibleReasoning } from '../openai-compatible/official-compatible-reasoning'
import { DEEPSEEK_REASONING_EFFORTS } from './deepseek'
import { KIMI_FLASH_LIMITS, kimiFlashReasoning } from './moonshotai'
import { reasoning, THREE_TIERS, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

const arkModels = new Set([
  'doubao-seed-evolving', 'doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915',
  'doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-turbo-260628',
])
const STANDARD_THREE_TIERS = ['low', 'mid', 'high'] as const
const FOUR_TIERS = ['low', 'mid', 'high', 'max'] as const
const arkFlashModels = new Set(['deepseek-v4-1-flash-261214', 'deepseek-v4-1-flash-economy-261214'])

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
  return model === 'glm-5-4-261123' || arkFlashModels.has(model)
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
  const official = direct && provider === 'volcengine' && isOfficialArkEndpoint(baseUrl)
  // https://console.volcengine.com/ark/region%3Acn-beijing/docs/context-cache
  if (official && raw === 'kimi-k3-2-flash-261221') {
    const flash = kimiFlashReasoning()
    return { reasoning: flash, responsesReasoning: flash, vision: true, kimiImplicitCache: true,
      limits: { ...KIMI_FLASH_LIMITS, input: 1_048_576 } }
  }
  // Ark fixes temperature and top_p, and maps medium to low on both protocols.
  // https://ark.volcengine.com/region:cn-beijing/docs/deep-thinking
  if (official && raw === 'kimi-k3-1-pro-261024') {
    const kimi = {
      ...reasoning('kimi-effort', 'unsupported', THREE_TIERS, true),
      codexReasoningLevelByTier: { mid: 'low', xhigh: 'max' },
      omitTemperature: true,
    } as const
    return { reasoning: kimi, responsesReasoning: kimi }
  }
  // Ark lists a 384K output ceiling for both deployments. 128K is the default.
  // https://ark.volcengine.com/region:cn-beijing/docs/model-list
  if (official && arkFlashModels.has(raw)) {
    const flash = {
      ...reasoning('thinking-effort', 'disabled', THREE_TIERS, true),
      codexReasoningLevelByTier: DEEPSEEK_REASONING_EFFORTS,
    }
    return {
      reasoning: flash, responsesReasoning: flash, vision: true,
      limits: { context: 1_048_576, input: 1_048_576, output: 393_216 },
    }
  }
  const contract = arkReasoning(id)
  return {
    ...(contract ? { reasoning: contract } : {}),
    ...(official && arkModels.has(raw) ? { responsesSearch: 'https://docs.volcengine.com/docs/ark/web-search?lang=zh', responsesPdf: true } : {}),
  }
}
