// SPDX-License-Identifier: MPL-2.0
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { net } from 'electron'
import type { ProviderOAuthDeviceCodeNotice } from '@shared/providers/providerOAuth'
import { readCodexAccessTokenAccountId, readCodexTokenExpirationMs } from './provider-oauth'

const AUTH_ORIGIN = 'https://auth.openai.com'
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CODEX_BROWSER_REDIRECT = 'http://localhost:1455/auth/callback'
const DEVICE_CODE_VALIDITY_MS = 15 * 60_000
const DEFAULT_DEVICE_CODE_INTERVAL_SECONDS = 5

export function createCodexBrowserAuthorization() {
  const state = randomBytes(16).toString('hex')
  const verifier = randomBytes(32).toString('base64url')
  const url = new URL('/oauth/authorize', AUTH_ORIGIN)
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: CODEX_BROWSER_REDIRECT,
    scope: 'openid profile email offline_access',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'HBS',
  }).toString()
  return { state, verifier, url: url.href }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

type AuthorizationCodeGrant = {
  grant_type: 'authorization_code'
  code: string
  code_verifier: string
  redirect_uri: string
}

async function fetchCodexTokenEndpoint(
  operation: 'exchange' | 'refresh',
  grant: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted()
  const response = await net.fetch(`${AUTH_ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...grant }).toString(),
    signal,
  }).catch((error: unknown) => {
    if (signal?.aborted) throw new Error('Login cancelled', { cause: signal.reason })
    if (operation === 'refresh') throw new Error(`OpenAI Codex token refresh error: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    throw error
  })
  signal?.throwIfAborted()
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    if (operation === 'refresh') {
      let payload: unknown
      try { payload = JSON.parse(detail) } catch { /* A non-JSON rejection still has an HTTP status. */ }
      const error = isRecord(payload) ? payload.error : undefined
      const code = isRecord(error) ? error.code : error
      // A rejected refresh grant is an authentication failure of this account.
      // Keep token endpoint bodies out of the inference error and routing metadata.
      const invalidGrant = response.status === 400 && typeof code === 'string'
        && ['invalid_grant', 'invalid_refresh_token', 'refresh_token_expired', 'refresh_token_revoked',
          'refresh_token_reused', 'refresh_token_invalidated'].includes(code)
      const status = invalidGrant ? 401 : response.status
      throw Object.assign(new Error(`OpenAI Codex token refresh failed (${response.status}).`), {
        status, code: invalidGrant ? code : 'openai_codex_refresh_failed', headers: response.headers,
      })
    }
    throw new Error(`OpenAI Codex token ${operation} failed (${response.status}): ${detail || response.statusText}`)
  }
  const tokens: unknown = await response.json()
  if (!isRecord(tokens)) {
    throw new Error(`OpenAI Codex token ${operation} response missing fields`)
  }
  return tokens
}

function resolveCodexTokenExpirationMs(tokens: Record<string, unknown>, accessToken: string): number | undefined {
  if (tokens.expires_in !== undefined && tokens.expires_in !== null) {
    if (typeof tokens.expires_in !== 'number' || !Number.isFinite(tokens.expires_in) || tokens.expires_in < 0) {
      return undefined
    }
    return Date.now() + tokens.expires_in * 1000
  }
  return readCodexTokenExpirationMs(accessToken)
}

function parseOptionalRefreshTokenField(
  tokens: Record<string, unknown>,
  key: 'access_token' | 'refresh_token' | 'id_token',
): string | undefined {
  const raw = tokens[key]
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = nonEmptyString(raw)
  if (!value) {
    throw new Error('OpenAI Codex token refresh response missing fields')
  }
  return value
}

function resolveCodexTokenAccountId(
  tokens: Record<string, unknown>,
  accessToken: string,
): string | undefined {
  const idToken = nonEmptyString(tokens.id_token)
  return readCodexAccessTokenAccountId(accessToken)
    ?? (idToken ? readCodexAccessTokenAccountId(idToken) : undefined)
}

export async function exchangeCodexOAuthTokens(grant: AuthorizationCodeGrant, signal?: AbortSignal) {
  const tokens = await fetchCodexTokenEndpoint('exchange', grant, signal)
  const access = nonEmptyString(tokens.access_token)
  const refresh = nonEmptyString(tokens.refresh_token)
  const expires = access ? resolveCodexTokenExpirationMs(tokens, access) : undefined
  if (!access || !refresh || expires === undefined) {
    throw new Error('OpenAI Codex token exchange response missing fields')
  }
  const accountId = resolveCodexTokenAccountId(tokens, access)
  if (!accountId) throw new Error('Failed to extract accountId from token')
  return { access, refresh, expires, accountId }
}

export async function refreshCodexOAuthTokens(
  current: Readonly<{ access: string; refresh: string; expires: number; accountId?: string }>,
  signal?: AbortSignal,
) {
  const tokens = await fetchCodexTokenEndpoint('refresh', {
    grant_type: 'refresh_token',
    refresh_token: current.refresh,
  }, signal)
  const rotatedAccess = parseOptionalRefreshTokenField(tokens, 'access_token')
  const rotatedRefresh = parseOptionalRefreshTokenField(tokens, 'refresh_token')
  const rotatedIdToken = parseOptionalRefreshTokenField(tokens, 'id_token')
  if (!rotatedAccess && !rotatedRefresh && !rotatedIdToken) {
    throw new Error('OpenAI Codex token refresh response missing fields')
  }
  const access = rotatedAccess ?? current.access
  const refresh = rotatedRefresh ?? current.refresh
  // Only apply expires_in when the refresh response actually issued a new access_token.
  // Refresh-only rotations must preserve the previous access token's real expiration.
  const expires = rotatedAccess
    ? resolveCodexTokenExpirationMs(tokens, rotatedAccess)
    : Number.isFinite(current.expires) && current.expires > 0
      ? current.expires
      : readCodexTokenExpirationMs(current.access)
  if (!access || !refresh || expires === undefined) {
    throw new Error('OpenAI Codex token refresh response missing fields')
  }
  // Preserve an already-bound subscription workspace so refresh cannot silently switch accounts.
  const boundAccountId = nonEmptyString(current.accountId)?.trim()
  const accountId = boundAccountId ?? resolveCodexTokenAccountId(tokens, access)
  if (!accountId) throw new Error('Failed to extract accountId from token')
  return { access, refresh, expires, accountId }
}

function deviceRequest(endpoint: 'usercode' | 'token', body: Record<string, string>, signal: AbortSignal) {
  signal.throwIfAborted()
  return net.fetch(`${AUTH_ORIGIN}/api/accounts/deviceauth/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }).catch((error: unknown) => {
    if (signal.aborted) throw new Error('Login cancelled', { cause: signal.reason })
    throw error
  })
}

async function devicePollError(response: Response): Promise<{ code?: string; detail: string }> {
  const detail = await response.text().catch(() => '')
  try {
    const payload: unknown = JSON.parse(detail)
    const error = isRecord(payload) ? payload.error : undefined
    const code = isRecord(error) ? error.code : error
    return { code: typeof code === 'string' ? code : undefined, detail }
  } catch { return { detail } }
}

export async function authorizeCodexDevice(
  signal: AbortSignal,
  showCode: (notice: ProviderOAuthDeviceCodeNotice) => void,
) {
  const response = await deviceRequest('usercode', { client_id: CLIENT_ID }, signal)
  signal.throwIfAborted()
  if (response.status === 404) throw new Error('OpenAI Codex device code login is not enabled for this server.')
  if (!response.ok) throw new Error(`OpenAI Codex device code request failed with status ${response.status}: ${await response.text()}`)
  const device: unknown = await response.json()
  const deviceAuthId = isRecord(device) ? nonEmptyString(device.device_auth_id) : undefined
  const userCode = isRecord(device) ? (nonEmptyString(device.user_code) ?? nonEmptyString(device.usercode)) : undefined
  if (!isRecord(device) || !deviceAuthId || !userCode) {
    throw new Error('Invalid OpenAI Codex device code response')
  }
  let interval: number
  if (device.interval === undefined || device.interval === null) {
    interval = DEFAULT_DEVICE_CODE_INTERVAL_SECONDS
  } else if (typeof device.interval === 'string') {
    const trimmed = device.interval.trim()
    interval = trimmed ? Number(trimmed) : Number.NaN
  } else if (typeof device.interval === 'number') {
    interval = device.interval
  } else {
    interval = Number.NaN
  }
  if (!Number.isFinite(interval) || interval < 0) {
    throw new Error('Invalid OpenAI Codex device code interval')
  }
  const expiresAt = Date.now() + DEVICE_CODE_VALIDITY_MS
  signal.throwIfAborted()
  showCode({ provider: 'openai-codex', userCode, verificationUri: `${AUTH_ORIGIN}/codex/device`, expiresAt })
  const pollBody = { device_auth_id: deviceAuthId, user_code: userCode }
  const initialIntervalMs = Math.max(1000, Math.floor(interval * 1000))
  let intervalMs = initialIntervalMs
  while (Date.now() < expiresAt) {
    const result = await deviceRequest('token', pollBody, signal)
    if (result.ok) {
      const grant: unknown = await result.json()
      if (!isRecord(grant) || typeof grant.authorization_code !== 'string' || !grant.authorization_code
        || typeof grant.code_verifier !== 'string' || !grant.code_verifier) {
        throw new Error('Invalid OpenAI Codex device auth token response')
      }
      return exchangeCodexOAuthTokens({
        grant_type: 'authorization_code', code: grant.authorization_code,
        code_verifier: grant.code_verifier, redirect_uri: `${AUTH_ORIGIN}/deviceauth/callback`,
      }, signal)
    }
    const { code, detail } = await devicePollError(result)
    if (code === 'slow_down') intervalMs += 5000
    else if (code !== 'deviceauth_authorization_pending' && result.status !== 403 && result.status !== 404) {
      throw new Error(`OpenAI Codex device auth failed with status ${result.status}: ${detail || result.statusText}`)
    }
    const remaining = expiresAt - Date.now()
    if (remaining > 0) {
      try { await delay(Math.min(intervalMs, remaining), undefined, { signal }) }
      catch (error) {
        if (signal.aborted) throw new Error('Login cancelled', { cause: signal.reason })
        throw error
      }
    }
  }
  throw new Error(intervalMs === initialIntervalMs ? 'Device flow timed out'
    : 'Device flow timed out after one or more slow_down responses. Check the system clock and try again.')
}
