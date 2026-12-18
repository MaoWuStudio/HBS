// SPDX-License-Identifier: MPL-2.0
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { emitNativeRuntimeObservation } from '../diagnostics/native-runtime-observer'
import { providerRetryAfterMs } from '../protocol/provider-request-failure'
import { GOOGLE_CLOUD_TOKEN_URL as TOKEN_URL, readGoogleVertexEndpoint, readGoogleVertexServiceAccount } from '@shared/providers/googleVertex'

const CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
const SHARED_ACCOUNT_CACHE_LIMIT = 64

/** The Messages SDK wraps fetch failures. Only trust status from our own token exchange. */
class VertexTokenExchangeError extends Error {
  readonly status: number
  readonly retryAfterMs?: number

  constructor(response: Response, reason: string) {
    super(`Google Cloud authentication ${response.status}${reason}`)
    this.status = response.status
    this.retryAfterMs = providerRetryAfterMs(response.headers)
  }
}

export function unwrapVertexTokenError(provider: string, failure: unknown): unknown {
  return provider === 'google-vertex' && failure instanceof Error && failure.cause instanceof VertexTokenExchangeError
    ? failure.cause : failure
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface SharedVertexAccountState {
  readonly account: ReturnType<typeof readGoogleVertexServiceAccount>
  readonly privateKey: ReturnType<typeof createPrivateKey>
  cachedToken?: { value: string; expires: number }
  inFlight?: { controller: AbortController; promise: Promise<string>; waiters: number }
}

const sharedAccountsByTransport = new WeakMap<typeof fetch, BoundedLruMap<string, SharedVertexAccountState>>()

function createVertexAccountState(secret: string): SharedVertexAccountState {
  const account = readGoogleVertexServiceAccount(secret)
  let privateKey: ReturnType<typeof createPrivateKey>
  try {
    privateKey = createPrivateKey(account.private_key)
  } catch {
    throw new Error('google_vertex_private_key_invalid')
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error('google_vertex_private_key_invalid')
  }
  return { account, privateKey }
}

function resolveVertexAccountState(
  secret: string,
  requestFetch: typeof fetch,
  shareAcrossCallers: boolean,
): SharedVertexAccountState {
  if (!shareAcrossCallers) return createVertexAccountState(secret)
  let bySecret = sharedAccountsByTransport.get(requestFetch)
  if (!bySecret) {
    bySecret = new BoundedLruMap<string, SharedVertexAccountState>(SHARED_ACCOUNT_CACHE_LIMIT)
    sharedAccountsByTransport.set(requestFetch, bySecret)
  }
  const key = createHash('sha256').update(secret).digest('hex')
  const existing = bySecret.get(key)
  if (existing) return existing
  const created = createVertexAccountState(secret)
  bySecret.set(key, created)
  return created
}

async function refreshVertexServiceAccountToken(
  state: SharedVertexAccountState,
  requestFetch: typeof fetch,
  signal: AbortSignal,
  now: () => number,
  requireExpiresIn: boolean,
): Promise<string> {
  const { account, privateKey } = state
  const issued = Math.floor(now() / 1000)
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${encode({
    alg: 'RS256',
    typ: 'JWT',
    ...(account.private_key_id ? { kid: account.private_key_id } : {}),
  })}.${encode({
    iss: account.client_email,
    scope: CLOUD_SCOPE,
    aud: TOKEN_URL,
    iat: issued,
    exp: issued + 3600,
  })}`
  const assertion = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`
  const response = await requestFetch(TOKEN_URL, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  })
  const data: unknown = await response.json().catch(() => undefined)
  emitNativeRuntimeObservation('google-vertex-auth', {
    kind: 'provider_auth',
    provider: 'google-vertex',
    credentialKind: 'service_account',
    endpoint: TOKEN_URL,
    status: response.status,
  })
  signal.throwIfAborted()
  if (!response.ok) {
    const reason = record(data) && typeof data.error === 'string' && /^[a-z_]+$/.test(data.error) ? ` ${data.error}` : ''
    throw new VertexTokenExchangeError(response, reason)
  }
  const hasValidExpiry = record(data)
    && typeof data.expires_in === 'number'
    && Number.isFinite(data.expires_in)
    && data.expires_in > 0
  if (
    !record(data)
    || typeof data.access_token !== 'string'
    || !data.access_token
    || (requireExpiresIn && !hasValidExpiry)
  ) {
    throw new Error('google_vertex_token_response_invalid')
  }
  if (hasValidExpiry) {
    state.cachedToken = { value: data.access_token, expires: now() + Number(data.expires_in) * 1000 }
  }
  return data.access_token
}

async function acquireVertexServiceAccountToken(
  state: SharedVertexAccountState,
  requestFetch: typeof fetch,
  signal: AbortSignal,
  now: () => number,
  requireExpiresIn: boolean,
): Promise<string> {
  if (state.cachedToken && state.cachedToken.expires - now() > 60_000) {
    return state.cachedToken.value
  }
  if (!state.inFlight || state.inFlight.controller.signal.aborted) {
    const controller = new AbortController()
    const exchange = {
      controller,
      promise: refreshVertexServiceAccountToken(state, requestFetch, controller.signal, now, requireExpiresIn),
      waiters: 0,
    }
    state.inFlight = exchange
    exchange.promise = exchange.promise.finally(() => {
      if (state.inFlight === exchange) state.inFlight = undefined
    })
  }
  const exchange = state.inFlight
  exchange.waiters++
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try {
    return await Promise.race([exchange.promise, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
    if (--exchange.waiters === 0 && state.inFlight === exchange) {
      state.inFlight = undefined
      exchange.controller.abort(signal.reason)
    }
  }
}

/**
 * Vertex reuses the Host credential pool's historical `apiKey` storage slot for
 * service-account JSON or a service-account-bound Cloud API key. JSON is
 * exchanged for short-lived tokens; neither form is sent as an OpenAI bearer.
 * Credentials remain in the existing Host secret store.
 */
export function createGoogleVertexFetch(
  credential: string,
  baseUrl: string | undefined,
  requestFetch: typeof fetch,
  now: () => number = Date.now,
): (
  input: Parameters<typeof fetch>[0], init?: RequestInit, observeAuthHeaders?: (headers: Headers) => void,
  wrapAuthorizedFetch?: (send: typeof fetch) => typeof fetch,
) => Promise<Response> {
  const endpoint = readGoogleVertexEndpoint(baseUrl)
  const prepare = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const original = input instanceof Request ? input : undefined
    const options = { ...init }
    // Validate the same native Request URL the transport will use, including for subclasses.
    const url = new URL(original ? Reflect.get(Request.prototype, 'url', original) as string : String(input))
    const rawMethod = options.method ?? original?.method ?? 'GET'
    const method = rawMethod.toUpperCase()
    const headers = new Headers(options.headers ?? original?.headers)
    const signal = options.signal === undefined ? original?.signal : options.signal
    const catalog = /^\/v1(?:beta1)?\/publishers\/(?:google|anthropic)\/models$/.test(url.pathname)
    const countPrefixV1 = new URL(endpoint.baseUrl).pathname.replace(/\/endpoints\/openapi$/, '/publishers/google/models/')
    const countPrefixV1Beta1 = countPrefixV1.replace(/^\/v1(?:beta1)?\//, '/v1beta1/')
    const matchedCountPrefix = url.pathname.startsWith(countPrefixV1Beta1)
      ? countPrefixV1Beta1
      : url.pathname.startsWith(countPrefixV1)
        ? countPrefixV1
        : null
    const modelAction = matchedCountPrefix ? url.pathname.slice(matchedCountPrefix.length) : ''
    const tokenCount = method === 'POST' && matchedCountPrefix !== null
      && /^[^/]+:countTokens$/.test(modelAction) && url.search === ''
    const generateContent = method === 'POST' && matchedCountPrefix !== null && (
      (/^[^/]+:generateContent$/.test(modelAction) && url.search === '')
      || (/^[^/]+:streamGenerateContent$/.test(modelAction) && (url.search === '' || url.search === '?alt=sse'))
    )
    const videoPrediction = method === 'POST' && matchedCountPrefix === countPrefixV1
      && !url.search && !url.hash && /^[\w-][\w.-]*:(?:predictLongRunning|fetchPredictOperation)$/.test(modelAction)
    const interactionsPath = new URL(endpoint.baseUrl).pathname
      .replace(/^\/v1(?:beta1)?\//, '/v1beta1/')
      .replace(/\/endpoints\/openapi$/, '/interactions')
    const interactions = !url.search && !url.hash && (
      (method === 'POST' && url.pathname === interactionsPath)
      || (method === 'GET' && url.pathname.startsWith(interactionsPath + '/')
        && /^[\w-][\w.-]*$/u.test(url.pathname.slice(interactionsPath.length + 1)))
    )
    const anthropicPrefix = new URL(endpoint.baseUrl).pathname.replace(/\/endpoints\/openapi$/, '/publishers/anthropic/models/')
    const anthropicAction = url.pathname.startsWith(anthropicPrefix) ? url.pathname.slice(anthropicPrefix.length) : ''
    const anthropicPredict = method === 'POST' && url.pathname.startsWith(anthropicPrefix)
      && url.search === ''
      && /^[^/]+:(?:rawPredict|streamRawPredict)$/.test(anthropicAction)
    if (url.origin !== endpoint.origin || url.username || url.password
      || (!url.href.startsWith(`${endpoint.baseUrl}/`) && !catalog && !tokenCount && !generateContent && !videoPrediction && !interactions && !anthropicPredict)) {
      throw new Error('google_vertex_credential_destination_invalid')
    }
    signal?.throwIfAborted()
    return { input: original ?? url.href, init: { ...options, method: rawMethod }, headers, signal: signal ?? new AbortController().signal }
  }
  const secret = credential.trim()
  if (!secret.startsWith('{')) {
    if (!secret || /\s/.test(secret)) throw new Error('google_vertex_credential_invalid')
    return async (input, init, observeAuthHeaders, wrapAuthorizedFetch) => {
      const request = prepare(input, init)
      const { headers } = request
      headers.delete('Authorization')
      headers.set('x-goog-api-key', secret)
      observeAuthHeaders?.(new Headers(headers))
      const send = wrapAuthorizedFetch?.(requestFetch) ?? requestFetch
      return send(request.input, { ...request.init, headers, redirect: 'error', signal: request.signal })
    }
  }
  const state = resolveVertexAccountState(secret, requestFetch, now === Date.now)
  const { account } = state

  return async (input, init, observeAuthHeaders, wrapAuthorizedFetch) => {
    const request = prepare(input, init)
    const token = await acquireVertexServiceAccountToken(state, requestFetch, request.signal, now, true)
    request.signal.throwIfAborted()
    const { headers } = request
    headers.set('Authorization', `Bearer ${token}`)
    if (account.quota_project_id && !headers.has('x-goog-user-project')) {
      headers.set('x-goog-user-project', account.quota_project_id)
    }
    observeAuthHeaders?.(new Headers(headers))
    // Token acquisition can be shared across requests. Observe only this caller's authorized send.
    const send = wrapAuthorizedFetch?.(requestFetch) ?? requestFetch
    return send(request.input, { ...request.init, headers, redirect: 'error', signal: request.signal })
  }
}

export interface MintedGoogleVertexAuth {
  readonly headers: Readonly<Record<string, string>>
  readonly projectId: string
  readonly location: string
}

/**
 * Mints headers for the Vertex Live upgrade and the project's Cloud Monitoring
 * reader using the same credential semantics as HTTP generateContent. Each
 * caller owns its fixed Google destination.
 */
export async function mintGoogleVertexAuthHeaders(
  credential: string,
  baseUrl: string | undefined,
  requestFetch: typeof fetch,
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<MintedGoogleVertexAuth> {
  const endpoint = readGoogleVertexEndpoint(baseUrl)
  signal?.throwIfAborted()
  const secret = credential.trim()
  if (!secret.startsWith('{')) {
    if (!secret || /\s/.test(secret)) throw new Error('google_vertex_credential_invalid')
    return {
      headers: Object.freeze({ 'x-goog-api-key': secret }),
      projectId: endpoint.projectId,
      location: endpoint.location,
    }
  }
  const state = resolveVertexAccountState(secret, requestFetch, now === Date.now)
  const effectiveSignal = signal ?? new AbortController().signal
  const token = await acquireVertexServiceAccountToken(state, requestFetch, effectiveSignal, now, false)
  signal?.throwIfAborted()
  return {
    headers: Object.freeze({
      Authorization: `Bearer ${token}`,
      ...(state.account.quota_project_id ? { 'x-goog-user-project': state.account.quota_project_id } : {}),
    }),
    projectId: endpoint.projectId,
    location: endpoint.location,
  }
}
