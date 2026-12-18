// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'

export const PROVIDER_OAUTH_IDS = ['openai-codex', 'xai'] as const

export type ProviderOAuthId = typeof PROVIDER_OAUTH_IDS[number]

export interface ProviderOAuthCredentials {
  provider: ProviderOAuthId
  access: string
  refresh: string
  expires: number
  /** Stable local identity. It must not rotate with access or refresh tokens. */
  credentialId: string
  /** Display-only account identity, derived from the provider when available. */
  accountId?: string
}

export function isProviderOAuthId(value: unknown): value is ProviderOAuthId {
  return value === 'openai-codex' || value === 'xai'
}

export function normalizeProviderOAuthCredentials(
  provider: ProviderOAuthId,
  value: unknown,
): ProviderOAuthCredentials | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  const access = typeof candidate.access === 'string' ? candidate.access.trim() : ''
  const refresh = typeof candidate.refresh === 'string' ? candidate.refresh.trim() : ''
  const expires = typeof candidate.expires === 'number' && Number.isFinite(candidate.expires)
    ? candidate.expires
    : 0
  if (!access || !refresh || expires <= 0) return null

  const storedProvider = isProviderOAuthId(candidate.provider) ? candidate.provider : provider
  if (storedProvider !== provider) return null
  const credentialId = typeof candidate.credentialId === 'string' && candidate.credentialId.trim()
    ? candidate.credentialId.trim()
    : randomUUID()
  const accountId = typeof candidate.accountId === 'string' && candidate.accountId.trim()
    ? candidate.accountId.trim()
    : undefined

  return {
    ...candidate,
    provider,
    access,
    refresh,
    expires,
    credentialId,
    ...(accountId ? { accountId } : {}),
  }
}

export function providerOAuthDisplayAccount(credentials: ProviderOAuthCredentials): string {
  return credentials.accountId?.trim() || `${credentials.provider} subscription`
}

/** Unverified claims from a provider-issued token, used for account metadata. */
function readProviderOAuthTokenClaims(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null
  } catch { return null }
}

export function readCodexAccessTokenAccountId(token: string): string | undefined {
  const auth = readProviderOAuthTokenClaims(token)?.['https://api.openai.com/auth']
  if (!auth || typeof auth !== 'object' || Array.isArray(auth) || !('chatgpt_account_id' in auth)) return undefined
  const value = auth.chatgpt_account_id
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function readCodexTokenExpirationMs(token: string): number | undefined {
  const exp = readProviderOAuthTokenClaims(token)?.exp
  return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
}

/** Compare identities from an OAuth login response, never display names or balances. Opaque tokens stay unknown. */
export function providerOAuthPrincipalIdentity(credentials: ProviderOAuthCredentials): string | null {
  const subject = readProviderOAuthTokenClaims(credentials.access)?.sub
  if (typeof subject !== 'string' || !subject.trim()) return null
  if (credentials.provider === 'openai-codex' && !credentials.accountId) return null
  return JSON.stringify([credentials.provider, credentials.accountId ?? null, subject])
}
