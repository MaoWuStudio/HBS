// SPDX-License-Identifier: MPL-2.0
export const OPENAI_BILLING_WEB_CHANNEL = 'provider:openai-billing-web' as const
export const OPENAI_ORGANIZATION_URL = 'https://platform.openai.com/settings/organization/general'

export interface OpenAIWebBalanceObservation {
  organizationId: string
  projectId: string
  organizationName?: string
  currency: 'USD'
  amount: string
  expiresOn?: string
  expiringAmount?: string
  observedAt: number
}
export interface OpenAIWebBalanceState {
  keyId: string
  revision: string
  connected: boolean
  paused: boolean
  reading: boolean
  error?: string
  diagnostic?: string
  nextRefreshAt?: number
  refreshAvailableAt?: number
  observation?: OpenAIWebBalanceObservation
  candidate?: OpenAIWebBalanceObservation
}
export type OpenAIWebBalanceRequest = { action: 'read'; keyId: string }
  | { action: 'open' | 'refresh' | 'disconnect' | 'sign_out'; keyId: string; revision: string }
  | { action: 'bind'; keyId: string; revision: string; organizationId: string }

export function parseOpenAIWebBalanceRequest(value: unknown): OpenAIWebBalanceRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('openai_balance_input_invalid')
  const input = value as Record<string, unknown>
  const string = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('openai_balance_input_invalid')
    return value
  }
  const keyId = string(input.keyId)
  let request: OpenAIWebBalanceRequest
  if (input.action === 'read') request = { action: 'read', keyId }
  else if (input.action === 'open' || input.action === 'refresh' || input.action === 'disconnect' || input.action === 'sign_out') request = { action: input.action, keyId, revision: string(input.revision) }
  else if (input.action === 'bind' && typeof input.organizationId === 'string' && /^org-[\w-]+$/u.test(input.organizationId)) request = { action: 'bind', keyId, revision: string(input.revision), organizationId: input.organizationId }
  else throw new Error('openai_balance_input_invalid')
  if (Object.keys(input).some(key => !Object.hasOwn(request, key))) throw new Error('openai_balance_input_invalid')
  return request
}

export function parseOpenAIWebBalanceObservation(value: unknown): OpenAIWebBalanceObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('openai_balance_page_changed')
  const row = value as Record<string, unknown>
  if (typeof row.organizationId !== 'string' || !/^org-[\w-]+$/u.test(row.organizationId)
    || typeof row.projectId !== 'string' || !/^proj_[\w-]+$/u.test(row.projectId)
    || row.currency !== 'USD' || typeof row.amount !== 'string' || !/^-?\d+(?:\.\d+)?$/u.test(row.amount)
    || typeof row.observedAt !== 'number' || !Number.isFinite(row.observedAt) || row.observedAt < 0
    || row.organizationName !== undefined && typeof row.organizationName !== 'string'
    || row.expiringAmount !== undefined && (typeof row.expiringAmount !== 'string' || !/^\d+(?:\.\d+)?$/u.test(row.expiringAmount))) throw new Error('openai_balance_page_changed')
  if (row.expiresOn !== undefined && (typeof row.expiresOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(row.expiresOn) || !Number.isFinite(Date.parse(row.expiresOn)) || new Date(row.expiresOn).toISOString().slice(0, 10) !== row.expiresOn)) throw new Error('openai_balance_page_changed')
  return { organizationId: row.organizationId, projectId: row.projectId, currency: 'USD', amount: row.amount, observedAt: row.observedAt,
    ...(typeof row.organizationName === 'string' ? { organizationName: row.organizationName } : {}),
    ...(typeof row.expiresOn === 'string' ? { expiresOn: row.expiresOn } : {}),
    ...(typeof row.expiringAmount === 'string' ? { expiringAmount: row.expiringAmount } : {}),
  }
}
