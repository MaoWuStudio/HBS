// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from './modelCapabilities'
import { isUnreadableProviderRouteEndpoint, normalizeProviderRouteEndpoint, resolveProviderRouteBaseUrl, type ProviderRouteEndpoint } from './providerDefaults'

export type ProviderRequestMode = 'streaming' | 'non_streaming'
export type EndpointProviderRequestModes = Record<string, ProviderRequestMode>
export interface ProviderRequestModeIssues {
  /** An unreadable map leaves unspecified endpoint modes unknown. */
  unreadableMap?: true
  invalidEndpointKeys?: readonly string[]
  unrecognizedEndpointKeys?: true
}

const endpointKey = /^ep_[0-9a-f]{16}$/

export function parseProviderRequestMode(value: unknown): ProviderRequestMode {
  if (value !== 'streaming' && value !== 'non_streaming') throw new TypeError('provider_request_mode_invalid')
  return value
}

/** Connection preferences belong to the endpoint, independently of model and credentials. */
export function normalizeProviderRequestModes(value: unknown): EndpointProviderRequestModes {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('provider_request_modes_invalid')
  return Object.fromEntries(Object.entries(value).map(([key, mode]) => {
    if (!endpointKey.test(key)) throw new TypeError('provider_request_endpoint_invalid')
    return [key, parseProviderRequestMode(mode)]
  }))
}

/** Read tolerant storage without inferring a mode for an unreadable claimed key. */
export function projectStoredProviderRequestModes(value: unknown, priorUnreadableMap = false): {
  requestModesByEndpoint?: EndpointProviderRequestModes
  requestModeIssues?: ProviderRequestModeIssues
} {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
    return { requestModeIssues: { unreadableMap: true } }
  }
  const modes: EndpointProviderRequestModes = {}
  const invalidEndpointKeys: string[] = []
  let unrecognizedEndpointKeys = false
  for (const [key, mode] of Object.entries(value ?? {})) {
    if (!endpointKey.test(key)) unrecognizedEndpointKeys = true
    else if (mode === 'streaming' || mode === 'non_streaming') modes[key] = mode
    else invalidEndpointKeys.push(key)
  }
  const requestModeIssues: ProviderRequestModeIssues = {
    ...(priorUnreadableMap ? { unreadableMap: true } : {}),
    ...(unrecognizedEndpointKeys ? { unrecognizedEndpointKeys: true } : {}),
    ...(invalidEndpointKeys.length ? { invalidEndpointKeys } : {}),
  }
  return {
    ...(value === undefined ? {} : { requestModesByEndpoint: modes }),
    ...(Object.keys(requestModeIssues).length ? { requestModeIssues } : {}),
  }
}

export function providerRequestEndpointKey(provider: string, baseUrl?: ProviderRouteEndpoint): string {
  return fingerprintProviderEndpoint(resolveProviderRouteBaseUrl(provider, baseUrl))
}

export function resolveProviderRequestMode(provider: string, config: {
  baseUrl?: ProviderRouteEndpoint | undefined; requestModesByEndpoint?: EndpointProviderRequestModes; requestModeIssues?: ProviderRequestModeIssues
}): ProviderRequestMode {
  const key = providerRequestEndpointKey(provider, config.baseUrl)
  const configured = config.requestModesByEndpoint?.[key]
  if (configured === undefined && (config.requestModeIssues?.unreadableMap || config.requestModeIssues?.invalidEndpointKeys?.includes(key))) {
    throw new Error('provider_request_mode_unavailable')
  }
  const mode = configured ?? 'streaming'
  // This subscription route requires streamed responses; do not silently ignore a saved intent.
  if (provider === 'openai-codex' && mode === 'non_streaming') throw new Error('provider_requires_streaming')
  return mode
}

export function resolveCredentialRequestMode(
  providerName: string,
  providerConf: Parameters<typeof resolveProviderRequestMode>[1],
  credential: { readonly baseUrl?: ProviderRouteEndpoint },
  resolvedBaseUrl: string | undefined,
): ProviderRequestMode {
  const explicitCredentialBaseUrl = normalizeProviderRouteEndpoint(credential.baseUrl)
  if (explicitCredentialBaseUrl) {
    const credentialEndpointKey = providerRequestEndpointKey(providerName, explicitCredentialBaseUrl)
    const hasCredentialEndpointMode = (
      providerConf.requestModesByEndpoint?.[credentialEndpointKey] !== undefined
      || Boolean(providerConf.requestModeIssues?.invalidEndpointKeys?.includes(credentialEndpointKey))
    )
    if (hasCredentialEndpointMode || isUnreadableProviderRouteEndpoint(providerConf.baseUrl)) {
      return resolveProviderRequestMode(providerName, { ...providerConf, baseUrl: explicitCredentialBaseUrl })
    }
  } else if (isUnreadableProviderRouteEndpoint(providerConf.baseUrl)) {
    return resolveProviderRequestMode(providerName, { ...providerConf, baseUrl: resolvedBaseUrl })
  }
  return resolveProviderRequestMode(providerName, providerConf)
}
