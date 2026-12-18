// SPDX-License-Identifier: MPL-2.0
export const OPENAI_BILLING_CHANNEL = 'provider:openai-billing' as const
export const OPENAI_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview'
export const OPENAI_USAGE_URL = 'https://platform.openai.com/usage'
export const OPENAI_ADMIN_KEYS_URL = 'https://platform.openai.com/settings/organization/admin-keys'

/** Public settings only. A saved administrative credential never returns to Renderer. */
export interface OpenAIBillingSettings {
  keyId: string
  revision: string
  configured: boolean
  maskedKey?: string
  bindingChanged?: boolean
  projectId?: string
  apiKeyId?: string
}
export type OpenAIBillingRequest = { action: 'read'; keyId: string }
  | { action: 'save'; keyId: string; revision: string; adminKey?: string; projectId?: string; apiKeyId?: string }
  | { action: 'remove' | 'copy'; keyId: string; revision: string }

export function parseOpenAIBillingRequest(value: unknown): OpenAIBillingRequest {
  const invalid = () => { throw new Error('openai_billing_input_invalid') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const input = value as Record<string, unknown>
  const string = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || /[\s\u0000-\u001f\u007f]/u.test(value)) return invalid()
    return value
  }
  const keyId = string(input.keyId)
  let result: OpenAIBillingRequest
  if (input.action === 'read') result = { action: 'read', keyId }
  else if (input.action === 'remove' || input.action === 'copy') result = { action: input.action, keyId, revision: string(input.revision) }
  else if (input.action === 'save') result = { action: 'save', keyId, revision: string(input.revision),
    ...(input.adminKey === undefined ? {} : { adminKey: string(input.adminKey) }),
    ...(input.projectId === undefined ? {} : { projectId: string(input.projectId) }),
    ...(input.apiKeyId === undefined ? {} : { apiKeyId: string(input.apiKeyId) }),
  }
  else return invalid()
  if (Object.keys(input).some(key => !Object.hasOwn(result, key))) return invalid()
  return result
}

/** Account costs are only meaningful for the official API route. */
export function isOfficialOpenAIBillingEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    return url.origin === 'https://api.openai.com' && !url.username && !url.password
      && !url.search && !url.hash && ['/', '/v1', '/v1/'].includes(url.pathname)
  } catch { return false }
}
