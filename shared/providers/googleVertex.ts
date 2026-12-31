// SPDX-License-Identifier: MPL-2.0
import { subscriptionPreset } from './subscriptionPresets'
import { googleVertexBaseUrl, tryReadGoogleVertexEndpoint } from './capabilities/google-vertex'
import {
  isUnreadableProviderRouteEndpoint,
  normalizeProviderRouteEndpoint,
  requireProviderRouteBaseUrl,
  resolveProviderRouteBaseUrl,
  type ProviderRouteEndpoint,
} from './providerDefaults'

export const GOOGLE_VERTEX_PROVIDER_ID = 'google-vertex'
export const GOOGLE_CLOUD_TOKEN_URL = 'https://oauth2.googleapis.com/token'

export {
  googleVertexBaseUrl, tryReadGoogleVertexEndpoint, readGoogleVertexEndpoint, type GoogleVertexEndpoint,
  isGoogleVertexAnthropicModel, stripGoogleVertexAnthropicModelPrefix,
} from './capabilities/google-vertex'

export interface GoogleVertexServiceAccount {
  client_email: string
  private_key: string
  private_key_id?: string
  project_id?: string
  quota_project_id?: string
}

/** File metadata is untrusted; the Host additionally validates the RSA key before use. */
export function readGoogleVertexServiceAccount(contents: string): GoogleVertexServiceAccount {
  let value: unknown
  try { value = JSON.parse(contents.trim()) } catch { throw new Error('google_vertex_service_account_json_invalid') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('google_vertex_service_account_json_invalid')
  const account = value as Record<string, unknown>
  if (account.type !== 'service_account'
    || typeof account.client_email !== 'string' || !/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/.test(account.client_email)
    || typeof account.private_key !== 'string' || !account.private_key.trim()
    || (account.token_uri !== undefined && account.token_uri !== GOOGLE_CLOUD_TOKEN_URL)) {
    throw new Error('google_vertex_service_account_json_invalid')
  }
  return {
    client_email: account.client_email, private_key: account.private_key,
    ...(typeof account.private_key_id === 'string' ? { private_key_id: account.private_key_id } : {}),
    ...(typeof account.project_id === 'string' && account.project_id.trim() ? { project_id: account.project_id.trim() } : {}),
    ...(typeof account.quota_project_id === 'string' && account.quota_project_id.trim()
      ? { quota_project_id: account.quota_project_id.trim() }
      : {}),
  }
}

export function tryReadGoogleVertexServiceAccountProjectId(contents: string | undefined): string | undefined {
  const trimmed = contents?.trim()
  if (!trimmed?.startsWith('{')) return undefined
  try { return readGoogleVertexServiceAccount(trimmed).project_id } catch { return undefined }
}

export interface ProviderCredentialRouteInput {
  readonly baseUrl?: ProviderRouteEndpoint | undefined
  readonly baseUrlUnavailable?: boolean | undefined
  readonly apiKey?: string | undefined
  readonly serviceAccountProjectId?: string | undefined
}

/**
 * Resolves the effective route endpoint for a specific credential:
 * 1. Explicit per-credential `baseUrl` (isolating unreadable per-credential storage).
 * 2. In multi-credential or unconfigured-endpoint `google-vertex` channels, Service Account `project_id`
 *    derives that credential's own GCP project endpoint (retaining configured Vertex location), while a
 *    single un-overridden credential preserves an explicit channel billing/regional project override.
 * 3. Channel `baseUrl` or provider preset default.
 */
export function resolveProviderCredentialRouteBaseUrl(input: {
  provider: string | null | undefined
  channelBaseUrl: ProviderRouteEndpoint | undefined
  credential?: ProviderCredentialRouteInput | null | undefined
  credentialCount?: number | undefined
}): string | undefined {
  const { provider, channelBaseUrl, credential, credentialCount = 1 } = input
  if (credential?.baseUrlUnavailable || isUnreadableProviderRouteEndpoint(credential?.baseUrl)) {
    throw new Error('provider_endpoint_invalid')
  }
  const explicitCredentialBaseUrl = normalizeProviderRouteEndpoint(credential?.baseUrl)
  if (explicitCredentialBaseUrl) return requireProviderRouteBaseUrl(provider, explicitCredentialBaseUrl)

  if (isUnreadableProviderRouteEndpoint(channelBaseUrl)) {
    throw new Error('provider_endpoint_invalid')
  }

  if (provider?.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID && credential) {
    const projectId = credential.apiKey?.trim()
      ? tryReadGoogleVertexServiceAccountProjectId(credential.apiKey)
      : credential.serviceAccountProjectId?.trim()
    if (projectId) {
      const normalizedChannel = normalizeProviderRouteEndpoint(channelBaseUrl)
      if (!normalizedChannel) return googleVertexBaseUrl(projectId)
      const parsedChannel = tryReadGoogleVertexEndpoint(normalizedChannel)
      if (parsedChannel) {
        if (parsedChannel.projectId === projectId) return parsedChannel.baseUrl
        if (credentialCount > 1) return googleVertexBaseUrl(projectId, parsedChannel.location)
      }
    }
  }

  return credential || subscriptionPreset(provider)
    ? requireProviderRouteBaseUrl(provider, channelBaseUrl)
    : resolveProviderRouteBaseUrl(provider, channelBaseUrl)
}

interface ChannelKeyRoute extends ProviderCredentialRouteInput {
  readonly id: string
  readonly enabled?: boolean
}

interface ChannelKeyRoutes {
  readonly baseUrl?: ProviderRouteEndpoint | undefined
  readonly apiKeys: readonly ChannelKeyRoute[]
}

/** An edit may repair one key while an unrelated legacy route is still unavailable. */
export function validateProviderCredentialRouteChanges(provider: string, previous: ChannelKeyRoutes, next: ChannelKeyRoutes): void {
  if (subscriptionPreset(provider)) {
    requireProviderRouteBaseUrl(provider, next.baseUrl)
    for (const key of next.apiKeys) {
      if (key.baseUrl) requireProviderRouteBaseUrl(provider, key.baseUrl)
    }
    return
  }
  const canRoute = (channel: ChannelKeyRoutes, credential: ChannelKeyRoute) => {
    try {
      return Boolean(resolveProviderCredentialRouteBaseUrl({
        provider, channelBaseUrl: channel.baseUrl, credential, credentialCount: channel.apiKeys.length,
      }))
    } catch { return false }
  }
  const previousKeys = new Map(previous.apiKeys.map(key => [key.id, key]))
  for (const key of next.apiKeys) {
    if (key.enabled === false || canRoute(next, key)) continue
    const prior = previousKeys.get(key.id)
    if (!prior || prior.enabled === false || prior.apiKey !== key.apiKey || canRoute(previous, prior)) {
      throw new Error('provider_endpoint_invalid')
    }
  }
}
