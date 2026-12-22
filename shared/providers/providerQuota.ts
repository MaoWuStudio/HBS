// SPDX-License-Identifier: MPL-2.0
/** Account quota is provider-reported data, independent of local token history. */
export const PROVIDER_QUOTA_READ_CHANNEL = 'provider:quota:read' as const
export const PROVIDER_QUOTA_CLAUDE_REFRESH_CHANNEL = 'provider:quota:refresh-claude' as const
export const PROVIDER_QUOTA_CHANGED_CHANNEL = 'provider:quota:changed' as const

export interface ProviderQuotaBalance {
  id: string
  currency?: string
  unit?: 'credits'
  /** Decimal text preserves monetary precision; absence never means zero. */
  amount: string
  granted?: string
  paid?: string
}
export interface ProviderQuotaWindow {
  id: string
  usedPercent: number
  durationSeconds?: number
  resetsAt?: number
  label?: string
}
export interface ProviderQuotaReading {
  balances: ProviderQuotaBalance[]
  windows: ProviderQuotaWindow[]
  /** Reported charges, independent of spendable balances and routing thresholds. */
  costs?: {
    startTime: number
    endTime: number
    scope: 'organization' | 'project' | 'api_key'
    projectId?: string
    apiKeyId?: string
    amounts: Array<{ currency: string; amount: string; listAmount?: string }>
  }
  plan?: string
  unlimitedCredits?: boolean
  spendControlReached?: boolean
  /** Present for web observations so the active connection remains visible. */
  sourceLabel?: string
}
export type ProviderQuotaStatus = 'loading' | 'ready' | 'stale' | 'refresh_required' | 'sign_in_required' | 'authorization_required' | 'connection_required' | 'not_integrated' | 'unavailable'
export type ProviderQuotaReason = 'network' | 'rate_limited' | 'upstream' | 'invalid_response' | 'not_reported' | 'sign_in_required' | 'forbidden' | 'credentials_expired' | 'credentials_changed' | 'credentials_invalid' | 'credential_store_unavailable' | 'unsupported_endpoint' | 'google_billing_authorization' | 'not_integrated' | 'cli_refresh_failed' | 'cli_refresh_unavailable' | 'google_billing_not_connected' | 'google_billing_unavailable' | 'google_billing_sign_in_required' | 'google_billing_reconnect_required' | 'google_billing_paused' | 'openai_billing_not_connected' | 'openai_billing_authorization' | 'openai_billing_binding_changed' | 'openai_balance_paused' | 'openai_balance_organization_changed' | 'openai_balance_sign_in_required' | 'openai_balance_unavailable'
export interface ProviderQuotaChannel {
  id: string
  provider: string
  name: string
  /** Host-verified local credential members sharing this single account observation. */
  credentialIds?: string[]
  status: ProviderQuotaStatus
  reason?: ProviderQuotaReason
  source: 'deepseek_balance' | 'codex_usage' | 'grok_billing' | 'claude_oauth' | 'google_web' | 'openai_costs' | 'openai_web' | 'none'
  billingUrl?: string
  recovery?: 'claude_cli_refresh'
  checkedAt: number
  observedAt?: number
  nextRefreshAt?: number
  reading?: ProviderQuotaReading
  /** A new observation is pending; the previous reading and observedAt remain valid. */
  refreshing?: boolean
}
export interface ProviderQuotaReadInput {
  force?: boolean
  provider?: string
  /** UI reads can return immediately; ordinary Host reads still await their observations. */
  mode?: 'background' | 'cached'
}
export interface ProviderQuotaSnapshot { generatedAt: number; channels: ProviderQuotaChannel[] }

/** Explicit account membership wins; legacy per-credential rows remain readable. */
export function findCredentialQuotaChannel(channels: readonly ProviderQuotaChannel[], provider: string, credentialId: string, kind: 'key' | 'oauth'): ProviderQuotaChannel | undefined {
  return channels.find(channel => channel.provider === provider && (channel.credentialIds !== undefined
    ? channel.credentialIds.includes(credentialId)
    : channel.id === `${provider}:${kind}:${credentialId}`))
}
