// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../../runtime/runtimeUrl'
import { META_DEFAULT_BASE_URL } from '../providerDefaults'
import { reasoning, type CompatibleModelPolicy, type PolicyInput } from './types'

export function isOfficialMetaEndpoint(value?: string): boolean {
  return parseRuntimeUrl(value?.trim() || META_DEFAULT_BASE_URL)?.toString().replace(/\/+$/u, '') === META_DEFAULT_BASE_URL
}

// https://dev.meta.ai/help/policies-and-privacy/contributor-tier
export function isRetiredMetaModel(id: string): boolean {
  return id === 'muse-spark-1.2-contributor' || id === 'muse-spark-1.3-contributor'
}

// https://dev.meta.ai/docs/choose-a-model
export function metaPolicy({ provider, id, exact, baseUrl }: PolicyInput): CompatibleModelPolicy {
  if (!exact || provider !== 'meta_muse' || !isOfficialMetaEndpoint(baseUrl)) return {}
  const max = id === 'muse-wonder-1.0' || id === 'muse-spark-1.3' || id === 'muse-ember-1.0' || id === 'muse-ember-1.1'
  if (!max && id !== 'muse-spark-1.2' && id !== 'muse-spark-1.1') return {}
  const effort = reasoning('meta-effort', 'unsupported',
    max ? ['low', 'mid', 'high', 'xhigh', 'max'] : ['low', 'mid', 'high', 'xhigh'], true)
  return {
    reasoning: effort, responsesReasoning: effort, vision: true, responsesPdf: true,
    responsesSearch: 'https://dev.meta.ai/docs/search-grounding', limits: { context: 1_048_576 },
  }
}
