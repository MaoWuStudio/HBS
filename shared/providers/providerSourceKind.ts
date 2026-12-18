// SPDX-License-Identifier: MPL-2.0
import type { ProviderAuthType } from '../contracts/providerConfig'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

/** Where a provider's models come from. Settings tabs and the model menu group by this. */
export type ProviderSourceKind = 'api' | 'subscription' | 'local'

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isLoopbackProviderEndpoint(endpoint: string | null | undefined): boolean {
  const url = endpoint ? parseRuntimeUrl(endpoint) : null
  return Boolean(url && LOOPBACK_HOSTNAMES.has(url.hostname))
}

/** Subscription sign-in wins; other endpoints distinguish local services from remote APIs. */
export function resolveProviderSourceKind(
  authType: ProviderAuthType | null | undefined,
  endpoint: string | null | undefined,
): ProviderSourceKind {
  if (authType === 'oauth') return 'subscription'
  return isLoopbackProviderEndpoint(endpoint) ? 'local' : 'api'
}

/** These routes have their own transport and sign-in, so a local endpoint does not waive their credentials. */
const DEDICATED_TRANSPORT_PROVIDER_IDS = new Set(['anthropic', 'xai', 'openai-codex'])

/**
 * A local OpenAI-compatible service may be used without a Host key; its requests then carry
 * no credentials. Callers check for an enabled key first, and that key always wins.
 */
export function allowsKeylessProviderAccess(
  providerId: string,
  authType: ProviderAuthType | null | undefined,
  endpoint: string | null | undefined,
): boolean {
  return !DEDICATED_TRANSPORT_PROVIDER_IDS.has(providerId.trim().toLowerCase())
    && resolveProviderSourceKind(authType, endpoint) === 'local'
}
