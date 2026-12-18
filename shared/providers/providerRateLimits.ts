// SPDX-License-Identifier: MPL-2.0
/** Recent response observations. Each sample belongs to one model request and identity. */
export const PROVIDER_RATE_LIMIT_CHANNELS = { read: 'provider:rate-limits:read', changed: 'provider:rate-limits:changed' } as const
export type ProviderRateMetric = 'TPM' | 'RPM' | 'IPM' | 'TPD' | 'RPD' | 'projectTPM' | 'inputTPM' | 'outputTPM' | 'tokens' | 'requests' | 'images' | 'projectTokens'
export interface ProviderRateBucket {
  metric: ProviderRateMetric
  remaining?: number
  limit?: number
  resetsAt?: number
}
export interface ProviderRateSample {
  source: 'http' | 'websocket'
  provider: string
  model: string
  endpointFingerprint: string
  credentialId?: string
  observedAt: number
  buckets: ProviderRateBucket[]
  httpStatus?: number
  retryAt?: number
}
/** Project observation supplied by the provider. Times are per metric. */
export interface DashboardRateReading {
  usage?: number
  limit?: number
  observedAt?: number
  /** Compact figures exactly as displayed in Google AI Studio's peak usage table. */
  display?: string
}
export interface DashboardModelRates {
  tpm?: DashboardRateReading
  rpm?: DashboardRateReading
  rpd?: DashboardRateReading
}
/** Facts observed in the isolated OpenAI usage page; no URLs, headers or account identifiers. */
export type DashboardAccessIssue = 'http_401' | 'http_403' | 'sign_in_redirect' | 'unexpected_navigation'
  | 'organization_missing' | 'organization_mismatch' | 'permission_notice'
export interface SessionDashboardRates extends DashboardModelRates {
  provider: 'openai' | 'google' | 'google-vertex'
  model: string
  endpointFingerprint: string
  credentialId: string
  checkedAt?: number
  accessIssue?: DashboardAccessIssue
  status: 'loading' | 'ready' | 'unavailable' | 'rate_limited' | 'authorization_required'
}
export interface SessionLocalRates {
  provider: 'google' | 'google-vertex'
  model: string
  endpointFingerprint: string
  credentialId: string
  requests: number
  inputTokens?: number
  incomplete: boolean
}
export interface SessionRateLimits {
  chat?: ProviderRateSample
  image?: ProviderRateSample
  dashboard?: SessionDashboardRates
  local?: SessionLocalRates
}
