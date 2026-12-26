// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderApiKeyMutation,
  RendererApiProviderConfig,
} from '@shared/contracts/providerConfig'

export type KeyRotationMode = 'manual' | 'failover' | 'round_robin'

export interface ApiKeyDraft {
  id: string
  name: string
  apiKey: string
  configured: boolean
  maskedKey?: string
  baseUrl?: string
  hadBaseUrl?: boolean
  baseUrlUnavailable?: boolean
  serviceAccountProjectId?: string
  enabled: boolean
  createdAt?: string
  updatedAt?: string
  lastStatus?: 'unknown' | 'ok' | 'error'
  note?: string
  quotaGroup?: string
}

export function createApiKeyDraft(
  providerId: string,
  providerName: string,
  index: number,
  unique = false,
): ApiKeyDraft {
  const now = new Date().toISOString()
  const suffix = unique
    ? `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
    : `default-${index}`
  return {
    id: `local-${providerId}-${suffix}`,
    name: `${providerName} Key ${index}`,
    apiKey: '',
    configured: false,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    lastStatus: 'unknown',
  }
}

export function normalizeApiKeyDrafts(
  providerConfig: RendererApiProviderConfig,
  providerId: string,
  providerName: string,
): ApiKeyDraft[] {
  if (!Array.isArray(providerConfig.apiKeys)) return []
  return providerConfig.apiKeys
    .map((key, index): ApiKeyDraft | null => {
      if (!key || typeof key !== 'object' || key.configured !== true) return null
      return {
        id: typeof key.id === 'string' && key.id.trim()
          ? key.id.trim()
          : `local-${providerId}-imported-${index + 1}`,
        name: typeof key.name === 'string' && key.name.trim()
          ? key.name.trim()
          : `${providerName} Key ${index + 1}`,
        apiKey: '',
        configured: true,
        ...(key.maskedKey !== undefined ? { maskedKey: key.maskedKey } : {}),
        ...(typeof key.baseUrl === 'string' && key.baseUrl.trim()
          ? { baseUrl: key.baseUrl.trim(), hadBaseUrl: true }
          : {}),
        ...(key.baseUrlUnavailable ? { baseUrlUnavailable: true, hadBaseUrl: true } : {}),
        ...(typeof key.serviceAccountProjectId === 'string' && key.serviceAccountProjectId.trim()
          ? { serviceAccountProjectId: key.serviceAccountProjectId.trim() }
          : {}),
        enabled: key.enabled !== false,
        createdAt: typeof key.createdAt === 'string' ? key.createdAt : undefined,
        updatedAt: typeof key.updatedAt === 'string' ? key.updatedAt : undefined,
        lastStatus: key.lastStatus === 'ok' || key.lastStatus === 'error'
          ? key.lastStatus
          : 'unknown',
        note: typeof key.note === 'string' ? key.note : undefined,
        ...(key.quotaGroup ? { quotaGroup: key.quotaGroup } : {}),
      }
    })
    .filter((key): key is ApiKeyDraft => Boolean(key))
}

export function ensureApiKeys(
  keys: ApiKeyDraft[],
  providerId: string,
  providerName: string,
): ApiKeyDraft[] {
  return keys.length > 0 ? keys : [createApiKeyDraft(providerId, providerName, 1, true)]
}

export function resolveActiveApiKeyId(keys: ApiKeyDraft[], activeApiKeyId?: string): string {
  const activeKey = keys.find((key) => key.id === activeApiKeyId)
  const usableKey = keys.find(isUsableApiKeyDraft)
  if (activeKey && (isUsableApiKeyDraft(activeKey) || !usableKey)) return activeKey.id
  return usableKey?.id
    ?? keys.find((key) => key.enabled)?.id
    ?? keys[0]?.id
    ?? ''
}

export function getActiveApiKeyDraft(state: Readonly<{
  apiKeys: ApiKeyDraft[]
  activeApiKeyId: string
}>): ApiKeyDraft | null {
  return state.apiKeys.find((key) => key.id === state.activeApiKeyId)
    ?? state.apiKeys.find((key) => key.enabled)
    ?? state.apiKeys[0]
    ?? null
}

export function getPersistableApiKeys(keys: ApiKeyDraft[]): ApiKeyDraft[] {
  return keys
    .map((key) => ({
      ...key,
      name: key.name.trim() || 'API Key',
      apiKey: key.apiKey.trim(),
      ...(key.baseUrl !== undefined ? { baseUrl: key.baseUrl.trim() } : {}),
    }))
    .filter((key) => key.configured || key.apiKey.length > 0)
}

export function buildProviderApiKeyMutations(keys: ApiKeyDraft[]): ProviderApiKeyMutation[] {
  return keys.map((key) => {
    const baseUrl = key.baseUrl?.trim()
      ? key.baseUrl.trim()
      : key.hadBaseUrl && !key.baseUrlUnavailable
        ? null
        : undefined
    const metadata = {
      id: key.id,
      name: key.name,
      enabled: key.enabled,
      ...(key.note?.trim() ? { note: key.note.trim() } : {}),
      ...(key.quotaGroup !== undefined ? { quotaGroup: key.quotaGroup.trim() || null } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    }
    return key.apiKey
      ? { action: 'replace', ...metadata, apiKey: key.apiKey }
      : { action: 'preserve', ...metadata }
  })
}

export function resolvePersistableActiveKey(
  keys: ApiKeyDraft[],
  activeApiKeyId: string,
): ApiKeyDraft | null {
  return keys.find((key) => key.id === activeApiKeyId && key.enabled)
    ?? keys.find((key) => key.enabled)
    ?? null
}

export function isUsableApiKeyDraft(key: ApiKeyDraft): boolean {
  return key.enabled && (key.configured || key.apiKey.trim().length > 0)
}

export function canSaveProviderApiKeyChanges(
  keys: ApiKeyDraft[],
  deletedApiKeyIds: string[],
): boolean {
  return keys.some((key) => key.configured || key.apiKey.trim().length > 0)
    || deletedApiKeyIds.length > 0
}

export function normalizeKeyRotationMode(value: unknown): KeyRotationMode {
  return value === 'failover' || value === 'round_robin' ? value : 'manual'
}
