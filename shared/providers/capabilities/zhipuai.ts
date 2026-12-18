// SPDX-License-Identifier: MPL-2.0
import { GLM_DEFAULT_BASE_URL } from '../providerDefaults'
import { reasoning, THREE_TIERS, TOGGLE_TIERS, type CompatibleModelPolicy, type PolicyInput } from './types'

export function isOfficialGlmChatEndpoint(value?: string): boolean {
  const endpoint = (value?.trim() || GLM_DEFAULT_BASE_URL).replace(/\/+$/u, '')
  return endpoint === GLM_DEFAULT_BASE_URL || endpoint === 'https://api.z.ai/api/paas/v4'
}

export function glmPolicy({ provider, id, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  if (id === 'glm-5.4' || id === 'glm-5.3' || id === 'glm-5.3-flash' || id === 'glm-5.3-flashx') {
    const toolStream = exact && provider === 'zhipuai' && id === 'glm-5.4'
      && isOfficialGlmChatEndpoint(baseUrl)
    return { reasoning: reasoning('glm-effort', 'unsupported', THREE_TIERS, true), ...(toolStream ? { toolStream: true } : {}) }
  }
  if (id === 'glm-5.2') {
    return {
      reasoning: {
        ...reasoning('glm-effort', 'disabled', ['high', 'max'], true),
        codexReasoningLevelByTier: { low: 'high', mid: 'high', xhigh: 'max' },
      },
    }
  }
  if (/^glm-(?:5(?:\.1)?|4\.[567](?:-air|-flash|-flashx)?)$/u.test(id)) {
    return { reasoning: reasoning('glm-toggle', 'disabled', TOGGLE_TIERS, false) }
  }
  return {}
}
