// SPDX-License-Identifier: MPL-2.0
import {
  loadProviderOAuthCredentials,
  listProviderOAuthCredentials,
  saveProviderOAuthCredentials,
} from './provider-auth-store'
import {
  loginOpenAICodexOAuth,
  refreshOpenAICodexOAuthCredentials,
  shouldRefreshOpenAICodexCredentials,
} from './openai-codex-oauth'
import {
  loginXaiOAuth,
  refreshXaiOAuthCredentials,
  XAI_ACCESS_TOKEN_REFRESH_SKEW_MS,
  xaiAccessTokenIsExpiring,
} from './xai-oauth'
import {
  providerOAuthPrincipalIdentity,
  readCodexTokenExpirationMs,
  type ProviderOAuthCredentials,
  type ProviderOAuthId,
} from './provider-oauth'
import type { ProviderOAuthDeviceCodeNotice, ProviderOAuthLoginMethod } from '@shared/providers/providerOAuth'

const refreshFlights = new Map<string, Promise<ProviderOAuthCredentials>>()

function shouldRefresh(credentials: ProviderOAuthCredentials): boolean {
  if (credentials.provider === 'openai-codex') {
    return shouldRefreshOpenAICodexCredentials(
      credentials as ProviderOAuthCredentials & { provider: 'openai-codex' },
    )
  }
  return credentials.expires <= Date.now() + XAI_ACCESS_TOKEN_REFRESH_SKEW_MS
    || xaiAccessTokenIsExpiring(credentials.access)
}

function isAccessTokenExpired(credentials: ProviderOAuthCredentials): boolean {
  const now = Date.now()
  if (!Number.isFinite(credentials.expires) || credentials.expires <= now) {
    return true
  }
  if (credentials.provider === 'openai-codex') {
    const jwtExpires = readCodexTokenExpirationMs(credentials.access)
    return jwtExpires !== undefined && jwtExpires <= now
  }
  return xaiAccessTokenIsExpiring(credentials.access, 0, now)
}

export async function loginProviderOAuth(
  provider: ProviderOAuthId,
  input: { method?: ProviderOAuthLoginMethod; onDeviceCode?: (notice: ProviderOAuthDeviceCodeNotice) => void; onAuthorizationUrl?: (url: string) => void; signal?: AbortSignal; beforeCommit?: () => void } = {},
): Promise<ProviderOAuthCredentials> {
  const received = provider === 'openai-codex'
    ? await loginOpenAICodexOAuth(input)
    : await loginXaiOAuth({ onDeviceCode: input.onDeviceCode, onAuthorizationUrl: input.onAuthorizationUrl, options: { signal: input.signal } })
  input.signal?.throwIfAborted()
  input.beforeCommit?.()
  const principal = providerOAuthPrincipalIdentity(received)
  const existing = principal ? listProviderOAuthCredentials(provider).find(account => providerOAuthPrincipalIdentity(account) === principal) : undefined
  const credentials = existing ? { ...received, credentialId: existing.credentialId } : received
  saveProviderOAuthCredentials(credentials)
  return credentials
}

export async function resolveProviderOAuthCredentials(
  provider: ProviderOAuthId,
  options: {
    credentialId?: string
    forceRefresh?: boolean
    /** Avoid replaying a rotating refresh token if another request already refreshed it. */
    expectedAccess?: string
    onUpdated?: (credentials: ProviderOAuthCredentials) => void
  } = {},
): Promise<ProviderOAuthCredentials | null> {
  const credentials = loadProviderOAuthCredentials(provider, options.credentialId)
  if (!credentials) return null
  if (options.expectedAccess && credentials.access !== options.expectedAccess && !shouldRefresh(credentials)) {
    options.onUpdated?.(credentials)
    return credentials
  }
  if (!options.forceRefresh && !shouldRefresh(credentials)) {
    return credentials
  }

  const flightKey = JSON.stringify([provider, credentials.credentialId])
  let flight = refreshFlights.get(flightKey)
  if (!flight) {
    const startingCredentialId = credentials.credentialId
    const startingAccess = credentials.access
    const startingRefresh = credentials.refresh
    flight = (provider === 'openai-codex'
      ? refreshOpenAICodexOAuthCredentials(
          credentials as ProviderOAuthCredentials & { provider: 'openai-codex' },
          true,
        )
      : refreshXaiOAuthCredentials(credentials as ProviderOAuthCredentials & { provider: 'xai' }))
      .then((refreshed) => {
        const latest = loadProviderOAuthCredentials(provider, startingCredentialId)
        if (!latest || latest.credentialId !== startingCredentialId) {
          throw new Error(`${provider} sign-in changed while its token was refreshing.`)
        }
        const resolved = latest.access !== startingAccess || latest.refresh !== startingRefresh
          ? latest
          : (saveProviderOAuthCredentials(refreshed), refreshed)
        if (isAccessTokenExpired(resolved)) {
          throw new Error(`${provider} token refresh did not return a usable access token.`)
        }
        return resolved
      })
      .finally(() => {
        refreshFlights.delete(flightKey)
      })
    refreshFlights.set(flightKey, flight)
  }
  const refreshed = await flight
  options.onUpdated?.(refreshed)
  return refreshed
}

export function hasProviderOAuthCredentials(provider: ProviderOAuthId): boolean {
  return loadProviderOAuthCredentials(provider) !== null
}

export function clearProviderOAuthRefreshFlightsForTest(): void {
  refreshFlights.clear()
}
