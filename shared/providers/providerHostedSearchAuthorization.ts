// SPDX-License-Identifier: MPL-2.0
import { normalizeWebSearchExecutionPreference, type WebSearchExecutionPreference } from '../tools/toolExecutionPlan'

/** Audit projection only. This serializable record cannot grant permission to execute tools. */
export interface ProviderHostedSearchAuthorizationMetadata {
  schemaVersion: '2026-09-10.provider-hosted-search-authorization.v1'
  authorizationId: string
  sessionId: string
  turnId: string
  provider: string
  model?: string
  endpoint: string
  endpointDigest: string
  capability: 'web.search'
  profileId: string
  compatibility?: 'supported' | 'unknown'
  options: Record<string, never>
  policyVersion: string
  permissionProfileId: string
  permissionProfileDigest: string
  preference: WebSearchExecutionPreference
  selectionSource: 'session'
  toolSelectionSource: string
  selectionReason: string
  queryReview: 'provider-delegated'
}

export function normalizeProviderHostedSearchAuthorizationMetadata(value: unknown): ProviderHostedSearchAuthorizationMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== '2026-09-10.provider-hosted-search-authorization.v1'
    || record.capability !== 'web.search' || record.selectionSource !== 'session'
    || record.queryReview !== 'provider-delegated') return undefined
  const preference = normalizeWebSearchExecutionPreference(record.preference)
  if (preference !== 'auto' && preference !== 'provider') return undefined
  const fields = ['authorizationId', 'sessionId', 'turnId', 'provider', 'endpoint', 'endpointDigest', 'profileId', 'policyVersion', 'permissionProfileId', 'permissionProfileDigest', 'toolSelectionSource', 'selectionReason'] as const
  if (fields.some((key) => typeof record[key] !== 'string' || !(record[key] as string).trim())) return undefined
  if (!record.options || typeof record.options !== 'object' || Array.isArray(record.options) || Object.keys(record.options).length !== 0) return undefined
  return {
    schemaVersion: record.schemaVersion,
    ...Object.fromEntries(fields.map((key) => [key, record[key]])) as Pick<ProviderHostedSearchAuthorizationMetadata, typeof fields[number]>,
    ...(typeof record.model === 'string' ? { model: record.model } : {}),
    ...(record.compatibility === 'supported' || record.compatibility === 'unknown' ? { compatibility: record.compatibility } : {}),
    capability: 'web.search', options: {}, preference, selectionSource: 'session', queryReview: 'provider-delegated',
  }
}
