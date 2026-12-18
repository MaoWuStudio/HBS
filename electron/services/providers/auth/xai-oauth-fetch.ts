// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import { resolveProviderOAuthCredentials } from './provider-oauth-service'
import type { ProviderOAuthCredentials } from './provider-oauth'
import { xaiOAuthUserAgent } from './xai-oauth'
import { bindMainProviderDynamicCredentialOwner } from '../../ai/provider-credential-owner'
import { bindProviderConfigTransportIdentity } from '../../ai/provider-manager-config-identity'

export const XAI_OAUTH_SDK_DUMMY_KEY = 'hbs-xai-oauth-managed'

function normalizeCredentialId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized && normalized.length <= 512 && !/[\0\r\n]/u.test(normalized)
    ? normalized
    : undefined
}

function assertCredentialOwner(
  credentials: Readonly<ProviderOAuthCredentials> | null,
  admittedCredentialId: string | undefined,
): asserts credentials is Readonly<ProviderOAuthCredentials> {
  if (!credentials) {
    throw new Error('xAI subscription is not signed in.')
  }
  if (
    admittedCredentialId !== undefined
    && credentials.credentialId !== admittedCredentialId
  ) {
    throw new Error('xAI subscription owner changed after this request was admitted.')
  }
}

function mergedHeaders(
  requestInput: RequestInfo | URL,
  init: RequestInit | undefined,
  accessToken: string,
): Headers {
  const headers = new Headers(requestInput instanceof Request ? requestInput.headers : undefined)
  if (init?.headers) {
    const source = new Headers(init.headers)
    source.forEach((value, key) => headers.set(key, value))
  }
  headers.set('authorization', `Bearer ${accessToken}`)
  headers.set('user-agent', xaiOAuthUserAgent())
  return headers
}

function authenticatedRequest(
  requestInput: RequestInfo | URL,
  init: RequestInit | undefined,
  accessToken: string,
): Request {
  return new Request(requestInput, {
    ...init,
    headers: mergedHeaders(requestInput, init, accessToken),
  })
}

export function createXaiOAuthFetch(input: {
  fetch?: typeof fetch
  onCredentialsUpdated?: (credentials: ProviderOAuthCredentials) => void
  /** Main-owned stable account identity. Token rotation must not change it. */
  credentialId?: string
} = {}): typeof fetch {
  const baseFetch = input.fetch ?? (net.fetch.bind(net) as unknown as typeof fetch)
  const onCredentialsUpdated = input.onCredentialsUpdated
  const admittedCredentialId = input.credentialId === undefined
    ? undefined
    : normalizeCredentialId(input.credentialId)
  if (input.credentialId !== undefined && admittedCredentialId === undefined) {
    throw new Error('xAI OAuth credential owner identity is invalid.')
  }

  const authenticatedFetch: typeof fetch = async (
    requestInput: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const credentials = await resolveProviderOAuthCredentials('xai', {
      credentialId: admittedCredentialId,
      onUpdated: onCredentialsUpdated,
    })
    assertCredentialOwner(credentials, admittedCredentialId)

    const initialRequest = authenticatedRequest(requestInput, init, credentials.access)
    let retryInput: Request | null = null
    try {
      retryInput = initialRequest.clone()
    } catch {
      // Match Grok Build's `try_clone`: never consume a rotating refresh
      // token when the original request cannot be replayed.
    }
    const response = await baseFetch(initialRequest)
    if (response.status !== 401 || !retryInput) return response

    const refreshed = await resolveProviderOAuthCredentials('xai', {
      credentialId: admittedCredentialId,
      forceRefresh: true,
      expectedAccess: credentials.access,
      onUpdated: onCredentialsUpdated,
    })
    assertCredentialOwner(refreshed, admittedCredentialId)

    return baseFetch(authenticatedRequest(retryInput, undefined, refreshed.access))
  }
  if (admittedCredentialId !== undefined) {
    bindMainProviderDynamicCredentialOwner(authenticatedFetch, {
      providerId: 'xai',
      credentialId: admittedCredentialId,
    })
    bindProviderConfigTransportIdentity(authenticatedFetch, {
      implementationRevision: 'xai-oauth-fetch@1',
      principalIdentity: `xai:oauth:${admittedCredentialId}`,
      baseTransport: input.fetch ?? (net.fetch as unknown as typeof fetch),
      onCredentialsUpdated,
    })
  }
  return authenticatedFetch
}
