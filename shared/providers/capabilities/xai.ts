// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from '../modelCapabilities'
import { XAI_DEFAULT_BASE_URL } from '../providerDefaults'
import type { ModelReasoningCapability } from '../../runtime/reasoningRuntime'
import type { ProviderHostedToolSupportEvidence } from '../providerHostedTools'

// https://docs.grok.com/developers/models/grok-5-beta
// A capability profile only. Membership comes from the account's language-models response.
export const GROK_5_BETA = {
  id: 'grok-5-beta',
  contextWindow: 576_000,
  supportedTiers: ['low', 'mid', 'high', 'max'],
} as const

const officialFingerprints = new Set([XAI_DEFAULT_BASE_URL, XAI_DEFAULT_BASE_URL + '/'].map(fingerprintProviderEndpoint))

export function isOfficialXaiEndpoint(endpoint?: string | null, fingerprint?: string | null): boolean {
  if (!endpoint?.trim() && fingerprint) return officialFingerprints.has(fingerprint)
  return !endpoint?.trim() || endpoint.trim().replace(/\/+$/u, '') === XAI_DEFAULT_BASE_URL
}

// https://docs.grok.com/developers/models/grok-4.20-multi-agent
const MULTI_AGENT_MODEL = /^grok-4\.20-multi-agent(?:-0309|-latest|-beta-(?:0309|latest)|-experimental-beta-(?:0304|latest))?$/u

export function isGrokMultiAgentApi(route: Readonly<{
  provider: string
  baseUrl?: string | undefined
  oauthCredentials?: unknown
  protocolAdapterId?: string | null | undefined
}>, model: string | undefined): boolean {
  return (route.provider === 'xai' || route.provider === 'xai_api') && !route.oauthCredentials && !route.protocolAdapterId
    && isOfficialXaiEndpoint(route.baseUrl) && MULTI_AGENT_MODEL.test(model ?? '')
}

export function grokReasoningPolicy(model: string, official: boolean, metadata?: ModelReasoningCapability | null) {
  const alias = model.trim().toLowerCase()
  const id = alias.replace(/-latest$/u, '')
  const declared = official && metadata?.xaiAllowsOff !== undefined ? metadata : undefined
  const beta = official && alias === GROK_5_BETA.id
  const supportedTiers = beta
    ? GROK_5_BETA.supportedTiers.filter(tier => !declared || declared.supportedTiers.includes(tier))
    : declared?.supportedTiers
  const reasoningSeries = /^grok-4\.[567](?=-|$)/u.exec(id)?.[0]
  return {
    supportedTiers,
    defaultEffort: beta ? 'medium' : undefined,
    nonReasoning: supportedTiers ? supportedTiers.length === 0
      : alias.includes('non-reasoning') || /^grok-3(?:-fast|-latest)?$/u.test(alias),
    allowsOff: !beta && (declared?.xaiAllowsOff ?? (official && id === 'grok-4.3')),
    alwaysOn: beta || (declared ? !declared.xaiAllowsOff && declared.supportedTiers.length > 0 : official && reasoningSeries === id),
    streamsSummary: official && id === 'grok-4.7',
    // A routed snapshot can need encrypted replay even if its effort controls are unknown.
    encryptedByDefault: supportedTiers ? supportedTiers.length > 0 : reasoningSeries !== undefined,
    maxEffort: id === 'grok-4.5' || (id === 'grok-4.3' && !official) || /^grok-3-mini(?:-fast)?$/u.test(id)
      ? 'high' : ['grok-4.3', 'grok-4.6', 'grok-4.7'].includes(id) ? 'xhigh' : undefined,
  } as const
}

// The public Responses API and Grok Build have separate search capabilities.
export function xaiWebSearchEvidence(endpoint: string | undefined, model: string | undefined, indirect = false): ProviderHostedToolSupportEvidence {
  if (!isOfficialXaiEndpoint(endpoint)) {
    return { support: 'unknown', source: 'custom endpoint has no recorded hosted tool evidence' }
  }
  if (!indirect && MULTI_AGENT_MODEL.test(model ?? '')) {
    return { support: 'supported', source: 'https://docs.grok.com/developers/model-capabilities/text/multi-agent' }
  }
  return model === GROK_5_BETA.id || /^grok-4\.[67](?:-latest)?$/u.test(model ?? '')
    ? { support: 'supported', source: 'https://docs.grok.com/developers/tools/web-search' }
    : { support: 'unknown', source: 'No recorded Grok API search support for this model' }
}
