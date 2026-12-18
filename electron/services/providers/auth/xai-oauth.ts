// SPDX-License-Identifier: MPL-2.0
import { setTimeout as wait } from 'node:timers/promises'
import { app, net, shell } from 'electron'
import { randomUUID } from 'crypto'
import type { ProviderOAuthCredentials } from './provider-oauth'
import { XAI_DEFAULT_BASE_URL, XAI_DEFAULT_MODEL } from '@shared/providers/providerDefaults'

export const XAI_PROVIDER_ID = 'xai' as const
export { XAI_DEFAULT_BASE_URL, XAI_DEFAULT_MODEL }

export const XAI_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
export const XAI_OAUTH_TOKEN_URL = 'https://auth.x.ai/oauth2/token'
export const XAI_OAUTH_DEVICE_URL = 'https://auth.x.ai/oauth2/device/code'
export const XAI_OAUTH_SCOPE = 'openid profile email offline_access grok-cli:access api:access'

const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const DEFAULT_INTERVAL_MS = 5_000
const MIN_INTERVAL_MS = 1_000
const SLOW_DOWN_INCREMENT_MS = 5_000
const DEFAULT_EXPIRES_MS = 5 * 60 * 1000
const POLLING_SAFETY_MARGIN_MS = 3_000
export const XAI_ACCESS_TOKEN_REFRESH_SKEW_MS = 120_000

export interface XaiDeviceCode {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete?: string
  expires_in?: number
  interval?: number
}

export interface XaiOAuthDeviceCodeNotice {
  provider: typeof XAI_PROVIDER_ID
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresAt: number
}

interface XaiTokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
}

export interface XaiOAuthOptions {
  signal?: AbortSignal
  fetch?: typeof fetch
  tokenUrl?: string
  deviceUrl?: string
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

interface JwtClaims {
  [key: string]: unknown
  exp?: number
}

function oauthFetch(options: XaiOAuthOptions): typeof fetch {
  return options.fetch ?? (net.fetch.bind(net) as unknown as typeof fetch)
}

export function xaiOAuthUserAgent(): string {
  const version = typeof app?.getVersion === 'function' ? app.getVersion() : 'dev'
  return `HongBaoShu/${version}`
}

function oauthHeaders() {
  return {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'User-Agent': xaiOAuthUserAgent(),
  }
}

function positiveSecondsToMs(value: unknown, fallbackMs: number): number {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : fallbackMs
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseXaiTokenResponse(raw: unknown): XaiTokenResponse {
  if (!isRecord(raw)) return {}
  return {
    ...(typeof raw.access_token === 'string' ? { access_token: raw.access_token } : {}),
    ...(typeof raw.refresh_token === 'string' ? { refresh_token: raw.refresh_token } : {}),
    ...(typeof raw.id_token === 'string' ? { id_token: raw.id_token } : {}),
    ...(typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) ? { expires_in: raw.expires_in } : {}),
  }
}

async function readOAuthError(response: Response): Promise<string> {
  const rawBody: unknown = await response.json().catch(() => undefined)
  const body = isRecord(rawBody) ? rawBody : {}
  const description = typeof body.error_description === 'string' ? body.error_description : ''
  const code = typeof body.error === 'string' ? body.error : ''
  return description || code
}

function requireTokenPair(tokens: XaiTokenResponse, fallbackRefresh?: string) {
  const access = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : ''
  const refresh = typeof tokens.refresh_token === 'string' && tokens.refresh_token.trim()
    ? tokens.refresh_token.trim()
    : fallbackRefresh?.trim() || ''
  if (!access || !refresh) {
    throw new Error('xAI OAuth response did not include a usable access/refresh token pair.')
  }
  return { access, refresh }
}

function decodeJwtClaims(token: string | undefined): JwtClaims | undefined {
  if (!token) return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const payload = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const padded = payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')
    const claims = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as unknown
    return claims && typeof claims === 'object' && !Array.isArray(claims)
      ? claims as JwtClaims
      : undefined
  } catch {
    return undefined
  }
}

function decodeJwtAccountId(token: string | undefined): string | undefined {
  const claims = decodeJwtClaims(token)
  if (!claims) return undefined
  for (const key of ['email', 'preferred_username', 'sub']) {
    const value = claims[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/**
 * Unverified decode is used only for refresh timing, never authorization.
 * Opaque or malformed tokens conservatively defer to the stored deadline and
 * the reactive 401 path.
 */
export function xaiAccessTokenIsExpiring(
  token: string | undefined,
  skewMs = XAI_ACCESS_TOKEN_REFRESH_SKEW_MS,
  now = Date.now(),
): boolean {
  const expiresAtSeconds = decodeJwtClaims(token)?.exp
  return typeof expiresAtSeconds === 'number'
    && Number.isFinite(expiresAtSeconds)
    && expiresAtSeconds * 1_000 <= now + Math.max(0, skewMs)
}

export async function requestXaiDeviceCode(options: XaiOAuthOptions = {}): Promise<XaiDeviceCode> {
  options.signal?.throwIfAborted()
  const response = await oauthFetch(options)(options.deviceUrl ?? XAI_OAUTH_DEVICE_URL, {
    method: 'POST',
    signal: options.signal,
    headers: oauthHeaders(),
    body: new URLSearchParams({
      client_id: XAI_OAUTH_CLIENT_ID,
      scope: XAI_OAUTH_SCOPE,
      referrer: 'hongbaoshu',
    }).toString(),
  })
  if (!response.ok) {
    const detail = await readOAuthError(response)
    throw new Error(`xAI device authorization request failed (${response.status})${detail ? `: ${detail}` : ''}`)
  }
  const rawDevice: unknown = await response.json()
  if (
    !isRecord(rawDevice)
    || typeof rawDevice.device_code !== 'string' || !rawDevice.device_code
    || typeof rawDevice.user_code !== 'string' || !rawDevice.user_code
    || typeof rawDevice.verification_uri !== 'string' || !rawDevice.verification_uri
  ) {
    throw new Error('xAI device authorization response is incomplete.')
  }
  const device: XaiDeviceCode = {
    device_code: rawDevice.device_code,
    user_code: rawDevice.user_code,
    verification_uri: rawDevice.verification_uri,
    ...(typeof rawDevice.verification_uri_complete === 'string' && rawDevice.verification_uri_complete
      ? { verification_uri_complete: rawDevice.verification_uri_complete }
      : {}),
    ...(typeof rawDevice.expires_in === 'number' && Number.isFinite(rawDevice.expires_in)
      ? { expires_in: rawDevice.expires_in }
      : {}),
    ...(typeof rawDevice.interval === 'number' && Number.isFinite(rawDevice.interval)
      ? { interval: rawDevice.interval }
      : {}),
  }
  return device
}

export async function pollXaiDeviceCode(
  device: XaiDeviceCode,
  options: XaiOAuthOptions = {},
): Promise<XaiTokenResponse> {
  const now = options.now ?? (() => Date.now())
  const sleep = async (ms: number) => {
    options.signal?.throwIfAborted()
    if (!options.sleep) { await wait(ms, undefined, { signal: options.signal }); return }
    let detach = () => {}
    try {
      await Promise.race([Promise.resolve().then(() => options.sleep!(ms)), new Promise<never>((_resolve, reject) => {
        const abort = () => reject(options.signal?.reason ?? new Error('OAuth cancelled'))
        options.signal?.addEventListener('abort', abort, { once: true })
        detach = () => options.signal?.removeEventListener('abort', abort)
      })])
    } finally { detach() }
  }
  const deadline = now() + positiveSecondsToMs(device.expires_in, DEFAULT_EXPIRES_MS)
  let intervalMs = Math.max(positiveSecondsToMs(device.interval, DEFAULT_INTERVAL_MS), MIN_INTERVAL_MS)

  while (now() < deadline) {
    options.signal?.throwIfAborted()
    const response = await oauthFetch(options)(options.tokenUrl ?? XAI_OAUTH_TOKEN_URL, {
      method: 'POST',
      signal: options.signal,
      headers: oauthHeaders(),
      body: new URLSearchParams({
        grant_type: DEVICE_CODE_GRANT_TYPE,
        client_id: XAI_OAUTH_CLIENT_ID,
        device_code: device.device_code,
      }).toString(),
    })
    if (response.ok) {
      const rawTokens: unknown = await response.json()
      return parseXaiTokenResponse(rawTokens)
    }

    const rawBody: unknown = await response.json().catch(() => undefined)
    const body = isRecord(rawBody) ? rawBody : {}
    const code = typeof body.error === 'string' ? body.error : ''
    const remaining = Math.max(0, deadline - now())
    if (code === 'authorization_pending') {
      await sleep(Math.min(intervalMs + POLLING_SAFETY_MARGIN_MS, remaining))
      continue
    }
    if (code === 'slow_down') {
      intervalMs += SLOW_DOWN_INCREMENT_MS
      await sleep(Math.min(intervalMs + POLLING_SAFETY_MARGIN_MS, remaining))
      continue
    }
    if (code === 'access_denied' || code === 'authorization_denied') {
      throw new Error('xAI device authorization was denied.')
    }
    if (code === 'expired_token') {
      throw new Error('xAI device authorization expired. Please sign in again.')
    }
    const detail = typeof body.error_description === 'string' ? body.error_description : code
    throw new Error(`xAI device token exchange failed (${response.status})${detail ? `: ${detail}` : ''}`)
  }
  throw new Error('xAI device authorization timed out.')
}

export async function loginXaiOAuth(input: {
  onDeviceCode?: (notice: XaiOAuthDeviceCodeNotice) => void
  onAuthorizationUrl?: (url: string) => void
  options?: XaiOAuthOptions
} = {}): Promise<ProviderOAuthCredentials & { provider: 'xai' }> {
  const options = input.options ?? {}
  const now = options.now ?? (() => Date.now())
  const device = await requestXaiDeviceCode(options)
  const expiresAt = now() + positiveSecondsToMs(device.expires_in, DEFAULT_EXPIRES_MS)
  input.onDeviceCode?.({
    provider: XAI_PROVIDER_ID,
    userCode: device.user_code,
    verificationUri: device.verification_uri,
    ...(device.verification_uri_complete
      ? { verificationUriComplete: device.verification_uri_complete }
      : {}),
    expiresAt,
  })
  options.signal?.throwIfAborted()
  input.onAuthorizationUrl?.(device.verification_uri_complete ?? device.verification_uri)
  await shell.openExternal(device.verification_uri_complete ?? device.verification_uri)
  const tokens = await pollXaiDeviceCode(device, options)
  const pair = requireTokenPair(tokens)
  const accountId = decodeJwtAccountId(tokens.id_token ?? tokens.access_token)
  return {
    provider: XAI_PROVIDER_ID,
    access: pair.access,
    refresh: pair.refresh,
    expires: now() + positiveSecondsToMs(tokens.expires_in, 60 * 60 * 1_000),
    credentialId: randomUUID(),
    ...(accountId ? { accountId } : {}),
  }
}

export async function refreshXaiOAuthCredentials(
  credentials: ProviderOAuthCredentials & { provider: 'xai' },
  options: XaiOAuthOptions = {},
): Promise<ProviderOAuthCredentials & { provider: 'xai' }> {
  options.signal?.throwIfAborted()
  const response = await oauthFetch(options)(options.tokenUrl ?? XAI_OAUTH_TOKEN_URL, {
    method: 'POST',
    signal: options.signal,
    headers: oauthHeaders(),
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: credentials.refresh,
      client_id: XAI_OAUTH_CLIENT_ID,
    }).toString(),
  })
  if (!response.ok) {
    const detail = await readOAuthError(response)
    throw new Error(`xAI token refresh failed (${response.status})${detail ? `: ${detail}` : ''}`)
  }
  const rawTokens: unknown = await response.json()
  const tokens = parseXaiTokenResponse(rawTokens)
  const pair = requireTokenPair(tokens, credentials.refresh)
  const accountId = credentials.accountId ?? decodeJwtAccountId(tokens.id_token ?? tokens.access_token)
  const now = options.now ?? (() => Date.now())
  return {
    provider: XAI_PROVIDER_ID,
    access: pair.access,
    refresh: pair.refresh,
    expires: now() + positiveSecondsToMs(tokens.expires_in, 60 * 60 * 1_000),
    credentialId: credentials.credentialId,
    ...(accountId ? { accountId } : {}),
  }
}

export const xaiOAuthTestHooks = {
  decodeJwtAccountId,
  decodeJwtClaims,
  positiveSecondsToMs,
}
