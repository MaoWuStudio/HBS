// SPDX-License-Identifier: MPL-2.0
/** Serializable subscription sign-in interaction; credentials remain in the Host. */
export type ProviderOAuthLoginMethod = 'browser' | 'device_code'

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
