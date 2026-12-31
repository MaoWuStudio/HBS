// SPDX-License-Identifier: MPL-2.0
/** Serializable subscription sign-in interaction; credentials remain in the Host. */
export type ProviderOAuthLoginMethod = 'browser' | 'device_code'

// Old installations used "xai" for either billing mode. Keep that channel's
// identity (and its secret store, model preferences and sessions) in place.
export function xaiChannels(providers: Readonly<Record<string, {
  authType?: string; apiKeys?: readonly unknown[]; apiKeysUnavailable?: boolean; baseUrl?: unknown
} | undefined>>) {
  const original = providers.xai
  const legacyLogin = original?.authType === 'oauth'
  const metered = !legacyLogin && !!(original?.authType === 'api_key' || original?.apiKeys?.length
    || original?.apiKeysUnavailable || original?.baseUrl)
  return {
    api: legacyLogin || providers.xai_api ? 'xai_api' : 'xai',
    subscription: metered || providers.grok_subscription ? 'grok_subscription' : 'xai',
  } as const
}

/** The OAuth vault and device-code IPC always use the upstream provider ID. */
export function oauthOwner(channel: string | undefined) {
  if (channel === 'grok_subscription' || channel === 'xai') return 'xai'
  if (channel === 'openai-codex') return channel
}

export function isXaiChannel(channel: string) {
  return channel === 'xai' || channel === 'xai_api' || channel === 'grok_subscription'
}

export interface ProviderOAuthLoginOptions {
  method?: ProviderOAuthLoginMethod
  operationId?: string
}

export interface ProviderOAuthDeviceCodeNotice {
  provider: 'openai-codex' | 'xai'
  operationId?: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresAt?: number
}

export interface ProviderOAuthLoginResult {
  success: boolean
  provider?: 'openai-codex' | 'xai'
  message: string
  accountId?: string
  credentialId?: string
  expires?: number
  errorCode?: 'callback_unavailable'
  cancelled?: boolean
}
