// SPDX-License-Identifier: MPL-2.0
import { clipboard, net } from 'electron'
import { createHash } from 'node:crypto'
import { isOfficialOpenAIBillingEndpoint, OPENAI_BILLING_URL, type OpenAIBillingRequest, type OpenAIBillingSettings } from '@shared/providers/openaiBilling'
import type { ProviderQuotaReading } from '@shared/providers/providerQuota'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { getProviderApiKeyEntries } from '../../config/config-store'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import { readOwnerOnlySecretStoreDocument, updateOwnerOnlySecretStoreDocument } from '../../persistence/owner-only-secret-store'
import { ProviderQuotaError } from './provider-quota-adapters'
import { readOpenAICosts } from './openai-billing-adapter'
import { maskProviderApiKey } from '@shared/providers/providerApiKeyPreview'

interface BillingCredential { adminKey: string; keyIdentity: string; projectId?: string; apiKeyId?: string }
type Key = ReturnType<typeof getProviderApiKeyEntries>[number]
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const token = (value: unknown): value is string => typeof value === 'string' && Boolean(value) && !/[\s\u0000-\u001f\u007f]/u.test(value)
function entries(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  const document = record(value), credentials = record(document?.credentials)
  if (document?.version !== 1 || !credentials) throw new Error('openai_billing_store_unavailable')
  return credentials
}
function credential(value: unknown): BillingCredential | undefined {
  if (value === undefined) return
  const row = record(value)
  if (!row || !token(row.adminKey) || typeof row.keyIdentity !== 'string' || !/^[a-f0-9]{64}$/u.test(row.keyIdentity)
    || row.projectId !== undefined && !token(row.projectId) || row.apiKeyId !== undefined && !token(row.apiKeyId)) throw new Error('openai_billing_store_unavailable')
  return { adminKey: row.adminKey, keyIdentity: row.keyIdentity, ...(typeof row.projectId === 'string' ? { projectId: row.projectId } : {}), ...(typeof row.apiKeyId === 'string' ? { apiKeyId: row.apiKeyId } : {}) }
}
const keyIdentity = (config: ApiProviderConfig, key: Key) => digest([key.id, key.apiKey, resolveProviderRouteBaseUrl('openai', config.baseUrl)])
const revision = (identity: string, raw: unknown) => digest([identity, raw ?? null])

/** Separate Host-only credentials for read-only billing; never used for model requests. */
export class OpenAIBillingService {
  command(request: OpenAIBillingRequest, config: ApiProviderConfig | undefined): OpenAIBillingSettings {
    const key = config && config.authType !== 'oauth' ? getProviderApiKeyEntries(config).find(key => key.id === request.keyId) : undefined
    if (!key || !config) throw new Error('openai_billing_key_changed')
    const identity = keyIdentity(config, key)
    const snapshot = (document: unknown) => {
      const rows = entries(document)
      const raw = Object.hasOwn(rows, key.id) ? rows[key.id] : undefined
      const saved = credential(raw)
      return { keyId: key.id, revision: revision(identity, raw), configured: Boolean(saved),
        ...(saved ? { maskedKey: maskProviderApiKey(saved.adminKey), projectId: saved.projectId, apiKeyId: saved.apiKeyId, bindingChanged: saved.keyIdentity !== identity } : {}),
      }
    }
    if (request.action === 'read') return snapshot(readOwnerOnlySecretStoreDocument().openaiBilling)
    if (request.action === 'copy') {
      const document = readOwnerOnlySecretStoreDocument().openaiBilling, rows = entries(document)
      const raw = Object.hasOwn(rows, key.id) ? rows[key.id] : undefined, saved = credential(raw)
      if (request.revision !== revision(identity, raw)) throw new Error('openai_billing_settings_changed')
      if (!saved) throw new Error('openai_billing_admin_key_required')
      clipboard.writeText(saved.adminKey)
      return snapshot(document)
    }
    if (request.action === 'save' && !isOfficialOpenAIBillingEndpoint(resolveProviderRouteBaseUrl('openai', config.baseUrl) ?? '')) throw new Error('openai_billing_endpoint_unsupported')
    const updated = updateOwnerOnlySecretStoreDocument(owner => {
      const rows = entries(owner.openaiBilling)
      const raw = Object.hasOwn(rows, key.id) ? rows[key.id] : undefined
      const saved = credential(raw)
      if (request.revision !== revision(identity, raw)) throw new Error('openai_billing_settings_changed')
      const next: Record<string, unknown> = Object.assign(Object.create(null), rows)
      if (request.action === 'remove') delete next[key.id]
      else if (request.action === 'save') {
        const adminKey = request.adminKey ?? saved?.adminKey
        if (!adminKey) throw new Error('openai_billing_admin_key_required')
        next[key.id] = { ...record(raw), adminKey, keyIdentity: identity, projectId: request.projectId, apiKeyId: request.apiKeyId }
      }
      return { ...owner, openaiBilling: { ...record(owner.openaiBilling), version: 1, credentials: next } }
    })
    return snapshot(updated.openaiBilling)
  }

  quotaSources(config: ApiProviderConfig, keys: Key[], now: number) {
    const rows = [...keys].sort((a, b) => a.id.localeCompare(b.id)).map(key => this.quotaSource(config, key, now))
    const grouped = new Map<string, typeof rows[number]>()
    for (const row of rows) {
      const groupId = 'sharingKey' in row ? row.sharingKey : row.id
      const previous = grouped.get(groupId)
      grouped.set(groupId, previous ? { ...previous, credentialIds: [...previous.credentialIds, ...row.credentialIds], identity: digest([previous.identity, row.identity]) } : row)
    }
    return [...grouped.values()]
  }

  private quotaSource(config: ApiProviderConfig, key: Key, now: number) {
    const base = { provider: 'openai', id: `openai:key:${key.id}`, credentialIds: [key.id], name: key.name, source: 'openai_costs' as const, billingUrl: OPENAI_BILLING_URL, refreshIntervalMs: 10 * 60_000 }
    const identity = keyIdentity(config, key)
    const failed = (error: ProviderQuotaError) => ({ ...base, identity: digest([identity, error.reason]), query: async (): Promise<ProviderQuotaReading> => { throw error } })
    if (!isOfficialOpenAIBillingEndpoint(resolveProviderRouteBaseUrl('openai', config.baseUrl) ?? '')) return failed(new ProviderQuotaError('unsupported_endpoint', 'not_integrated'))
    let saved: BillingCredential | undefined
    try {
      const rows = entries(readOwnerOnlySecretStoreDocument().openaiBilling)
      saved = credential(Object.hasOwn(rows, key.id) ? rows[key.id] : undefined)
    } catch { return failed(new ProviderQuotaError('credential_store_unavailable')) }
    if (!saved) return failed(new ProviderQuotaError('openai_billing_not_connected', 'connection_required'))
    if (saved.keyIdentity !== identity) return failed(new ProviderQuotaError('openai_billing_binding_changed', 'connection_required'))
    const settings = saved, date = new Date(now)
    const sharingKey = digest([settings.adminKey, settings.projectId, settings.apiKeyId, date.getUTCFullYear(), date.getUTCMonth()])
    return { ...base, id: `openai:billing:${sharingKey}`, sharingKey, rateLimitKey: digest(settings.adminKey), identity: digest([identity, settings, date.getUTCFullYear(), date.getUTCMonth()]),
      query: (signal?: AbortSignal) => readOpenAICosts(net.fetch.bind(net) as typeof fetch, settings, now, signal),
    }
  }
}
