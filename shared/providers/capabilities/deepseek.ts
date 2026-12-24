// SPDX-License-Identifier: MPL-2.0
import { DEEPSEEK_DEFAULT_BASE_URL } from '../providerDefaults'
import { isOfficialDeepSeekOpenAIEndpoint } from '../openaiProtocol'
import type { ProviderHostedToolSupportEvidence } from '../providerHostedTools'
import { reasoning, THREE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

// https://api-docs.deepseek.com/guides/vision/ — these two legacy names now use Flash.
export const DEEPSEEK_FLASH_MODEL_IDS = Object.freeze(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])

// https://api-docs.deepseek.com/guides/thinking_mode/ — medium and xhigh both mean high.
export const DEEPSEEK_REASONING_EFFORTS = {
  low: 'low', mid: 'high', high: 'high', xhigh: 'high', max: 'max',
} as const

const thinking = {
  ...reasoning('thinking-effort', 'disabled', THREE_TIERS, true),
  codexReasoningLevelByTier: DEEPSEEK_REASONING_EFFORTS,
}

export function deepseekPolicy({ raw, provider, direct, baseUrl }: PolicyInput): CompatibleModelPolicy {
  if (provider !== 'deepseek') return {}
  const official = direct && isOfficialDeepSeekOpenAIEndpoint(baseUrl)
  const flash = DEEPSEEK_FLASH_MODEL_IDS.includes(raw)
  return {
    reasoning: thinking,
    ...(official ? { responsesReasoning: thinking } : {}),
    ...(official && (flash || raw === 'deepseek-v4-pro') ? { responsesReasoningText: true } : {}),
    ...(official && flash ? { vision: true } : {}),
  }
}

const DEEPSEEK_WEB_TOOLS_GUIDE = 'DeepSeek API Web Tools docs (checked 2026-11-17)'
const DEEPSEEK_WEB_SEARCH_BY_MODEL: Readonly<Record<string, ProviderHostedToolSupportEvidence>> = Object.freeze({
  'deepseek-flash': { support: 'supported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: deepseek_web_search supported on deepseek-flash` },
  'deepseek-v4-flash': { support: 'supported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: deepseek-v4-flash routes to DeepSeek-V4.1-Flash` },
  'deepseek-v4.1-flash': { support: 'supported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: DeepSeek-V4.1-Flash native web search` },
  'deepseek-v4-flash-vision-exp': { support: 'supported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: vision-exp alias routes to DeepSeek-V4.1-Flash` },
  'deepseek-v4-flash-vision-exp-preview': { support: 'supported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: vision-exp-preview alias routes to DeepSeek-V4.1-Flash` },
  'deepseek-chat': { support: 'unsupported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: legacy deepseek-chat does not support deepseek_web_search` },
  'deepseek-reasoner': { support: 'unsupported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: legacy deepseek-reasoner does not support deepseek_web_search` },
  'deepseek-v3.2': { support: 'unsupported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: V3.2 models do not support deepseek_web_search` },
  'deepseek-v3.2-thinking': { support: 'unsupported', source: `${DEEPSEEK_WEB_TOOLS_GUIDE}: V3.2 thinking models do not support deepseek_web_search` },
})

/** A final usage receipt can be the only indication of a billed server operation. */
export function hasDeepSeekServerToolUsage(usage: unknown): boolean {
  if (!usage || typeof usage !== 'object' || !('server_tool_use' in usage)) return false
  const counts = usage.server_tool_use
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return false
  return ['tool_search', 'tool_fetch', 'tool_image_search'].some(key => {
    const count = (counts as Record<string, unknown>)[key]
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0
  })
}

export function isOfficialDeepSeekHostedEndpoint(endpoint: string | undefined): boolean {
  return endpoint === undefined
    || endpoint === DEEPSEEK_DEFAULT_BASE_URL
    || endpoint === `${DEEPSEEK_DEFAULT_BASE_URL}/v1`
}

export function deepseekWebSearchEvidence(
  endpoint: string | undefined,
  model: string | undefined,
): ProviderHostedToolSupportEvidence {
  if (!isOfficialDeepSeekHostedEndpoint(endpoint)) {
    return { support: 'unknown', source: 'custom endpoint has no recorded hosted tool evidence' }
  }
  if (model === undefined) return { support: 'unknown', source: 'model not specified' }
  return DEEPSEEK_WEB_SEARCH_BY_MODEL[model] ?? {
    support: 'unknown',
    source: `model not listed in ${DEEPSEEK_WEB_TOOLS_GUIDE}`,
  }
}
