// SPDX-License-Identifier: MPL-2.0
export type ProviderAuthMode = 'api_key' | 'oauth'

const API_KEY_ONLY = Object.freeze<readonly ProviderAuthMode[]>(['api_key'])
const OAUTH_ONLY = Object.freeze<readonly ProviderAuthMode[]>(['oauth'])
const API_KEY_AND_OAUTH = Object.freeze<readonly ProviderAuthMode[]>(['api_key', 'oauth'])

const providerAuthModes = Object.freeze<Record<string, readonly ProviderAuthMode[]>>({
  'openai-codex': OAUTH_ONLY,
  xai: API_KEY_AND_OAUTH,
})

export function resolveProviderAuthModes(providerId: string | null | undefined): readonly ProviderAuthMode[] {
  const normalized = providerId?.trim().toLowerCase()
  return normalized ? providerAuthModes[normalized] ?? API_KEY_ONLY : API_KEY_ONLY
}

export function providerSupportsAuthMode(
  providerId: string | null | undefined,
  authMode: ProviderAuthMode,
): boolean {
  return resolveProviderAuthModes(providerId).includes(authMode)
}
