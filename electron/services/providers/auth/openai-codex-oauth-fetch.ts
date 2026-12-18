// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import { resolveProviderOAuthCredentials } from './provider-oauth-service'
import type { ProviderOAuthCredentials } from './provider-oauth'

function mergedHeaders(
  requestInput: RequestInfo | URL,
  init: RequestInit | undefined,
  credentials: Readonly<ProviderOAuthCredentials>,
): Headers {
  const headers = new Headers(requestInput instanceof Request ? requestInput.headers : undefined)
  if (init?.headers) {
    const source = new Headers(init.headers)
    source.forEach((value, key) => headers.set(key, value))
  }
  headers.set('authorization', `Bearer ${credentials.access}`)
  headers.delete('chatgpt-account-id')
  if (credentials.accountId) {
    headers.set('chatgpt-account-id', credentials.accountId)
  }
  return headers
}

function authenticatedRequest(
  requestInput: RequestInfo | URL,
  init: RequestInit | undefined,
  credentials: Readonly<ProviderOAuthCredentials>,
): Request {
  return new Request(requestInput, {
    ...init,
    headers: mergedHeaders(requestInput, init, credentials),
  })
}

/**
 * Main-process-owned ChatGPT subscription transport. It mirrors Codex's
 * bearer/account routing headers and replays a cloneable request exactly once
 * after a 401-triggered credential refresh.
 */
export function createOpenAICodexOAuthFetch(input: {
  fetch?: typeof fetch
  onCredentialsUpdated?: (credentials: ProviderOAuthCredentials) => void
  /** Bind account-scoped reads to their initiating login, across token refresh. */
  credentialId?: string
} = {}): typeof fetch {
  const baseFetch = input.fetch ?? (net.fetch.bind(net) as unknown as typeof fetch)

  return async (requestInput: RequestInfo | URL, init?: RequestInit) => {
    const credentials = await resolveProviderOAuthCredentials('openai-codex', {
      credentialId: input.credentialId,
      onUpdated: input.onCredentialsUpdated,
    })
    if (!credentials) {
      throw new Error('ChatGPT subscription is not signed in.')
    }
    if (input.credentialId !== undefined && credentials.credentialId !== input.credentialId) {
      throw new Error('ChatGPT subscription owner changed after this request was admitted.')
    }

    const initialRequest = authenticatedRequest(requestInput, init, credentials)
    let retryInput: Request | null = null
    try {
      retryInput = initialRequest.clone()
    } catch {
      // A rotating refresh token must not be consumed for a request that
      // cannot be replayed safely.
    }
    const response = await baseFetch(initialRequest)
    if (response.status !== 401 || !retryInput) return response

    const refreshed = await resolveProviderOAuthCredentials('openai-codex', {
      credentialId: input.credentialId,
      forceRefresh: true,
      expectedAccess: credentials.access,
      onUpdated: input.onCredentialsUpdated,
    })
    if (!refreshed) return response
    if (input.credentialId !== undefined && refreshed.credentialId !== input.credentialId) {
      throw new Error('ChatGPT subscription owner changed after this request was admitted.')
    }

    return baseFetch(authenticatedRequest(retryInput, undefined, refreshed))
  }
}
