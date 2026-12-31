// SPDX-License-Identifier: MPL-2.0
import { oauthOwner } from '@shared/providers/providerOAuth'
import type { LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import { storedLocalRuntime } from '../providers/local/runtime-options'
import { parseModelPolicy, type ProviderModelPolicy } from '@shared/providers/modelDirectory'
import {
  normalizeModelProtocolOverrides,
  type ExplicitModelProtocol,
  type OpenAIProtocolPreference,
} from '@shared/providers/openaiProtocol'
import { projectPromptCacheSettings, promptCacheFields } from './provider-prompt-cache'
import {
  normalizeEndpointScopedProviderVisionOverrides,
  type EndpointScopedProviderVisionOverrides,
} from '@shared/providers/providerVisionOverrides'
import {
  hasProviderOAuthCredentials,
} from '../providers/auth/provider-oauth-service'
import {
  loadProviderApiKeySecretStore,
  loadProviderOAuthCredentials,
  migrateLegacyProviderApiKeySecretStore,
  migrateLegacyProviderOAuthCredentials,
  replaceProviderApiKeySecretStore,
  type ProviderApiKeySecretStoreSnapshot,
} from '../providers/auth/provider-auth-store'
import { isProviderOAuthId } from '../providers/auth/provider-oauth'
import { isProviderIconDataUrl, type ProviderCredentialPoolSettings, type ProviderOAuthAccountMetadata, type ProviderPromptCacheSettings } from '@shared/contracts/providerConfig'
import { normalizeCredentialPoolSettings } from '@shared/providers/providerCredentialPool'
import type { EndpointScopedContextWindowOverrides } from '@shared/providers/contextWindowOverrides'
import { projectStoredProviderRequestModes, type EndpointProviderRequestModes, type ProviderRequestModeIssues } from '@shared/providers/providerRequestMode'
import { normalizeProviderRouteEndpoint, UNREADABLE_PROVIDER_ROUTE_ENDPOINT, type ProviderRouteEndpoint } from '@shared/providers/providerDefaults'

const MAX_PROVIDER_ID_CHARS = 512
const MAX_KEY_ID_CHARS = 512
const MAX_KEY_SECRET_CHARS = 131_072

export type ApiKeyRotationMode = 'manual' | 'failover' | 'round_robin'

export interface ProviderApiKeyEntry {
  id: string
  name: string
  quotaGroup?: string
  /** Host-only secret; Vertex stores service-account JSON in this historical slot. Never persisted in settings. */
  apiKey?: string
  /** Optional credential-scoped route override; damaged explicit values are isolated per entry. */
  baseUrl?: ProviderRouteEndpoint
  enabled?: boolean
  createdAt?: string
  updatedAt?: string
  lastTestedAt?: string
  lastStatus?: 'unknown' | 'ok' | 'error'
  note?: string
}

export interface ResolvedProviderApiKeyEntry extends ProviderApiKeyEntry {
  apiKey: string
}

export interface ApiProviderConfig extends ProviderPromptCacheSettings {
  anthropicThinkingTitles?: boolean
  anthropicResumptionTokens?: number
  localRuntime?: LocalRuntimeSettings
  localRuntimeUnavailable?: true
  protocolAdapterId?: string | null
  openaiProtocol?: OpenAIProtocolPreference
  modelProtocols?: Record<string, ExplicitModelProtocol>
  requestModesByEndpoint?: EndpointProviderRequestModes
  /** Read-only projection of persisted request-mode damage. */
  requestModeIssues?: ProviderRequestModeIssues
  displayName?: string
  customIcon?: string
  authType?: 'api_key' | 'oauth'
  /** Non-secret OAuth status projection. Tokens live in .config/auth.json. */
  oauthAccountId?: string
  oauthExpires?: number
  oauthAccounts?: ProviderOAuthAccountMetadata[]
  activeOAuthCredentialId?: string
  credentialPool?: ProviderCredentialPoolSettings
  /** @deprecated Legacy plaintext input, accepted only for one-way migration. */
  apiKey?: string
  /** A damaged explicit endpoint is represented separately from a missing route. */
  baseUrl?: ProviderRouteEndpoint
  defaultModel?: string
  temperature?: number
  maxTokens?: number
  apiKeys?: ProviderApiKeyEntry[]
  activeApiKeyId?: string
  keyRotationMode?: ApiKeyRotationMode
  modelPolicy?: ProviderModelPolicy
  modelPolicyUnavailable?: true
  /** Host-only marker. Never re-add recommendations after a subsequent manual edit. */
  catalogRecommendationsApplied?: true
  openaiChatPromptCacheTtlUnavailable?: true
  modelAllowlist?: string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  /** Read projection only. Preserve the stored preference until explicitly repaired. */
  modelAllowlistUnavailable?: true
  /** Only validated fields are projected by the model capability owner. Retain unknown stored entries. */
  capabilityOverridesByEndpoint?: Record<string, Record<string, unknown>>
  visionOverridesByEndpoint?: EndpointScopedProviderVisionOverrides
  /** @deprecated Unscoped legacy values are retained for migration UI only. */
  contextWindowOverrides?: Record<string, number>
  contextWindowOverridesByEndpoint?: EndpointScopedContextWindowOverrides
}

export interface NormalizedProviderConfigs {
  providers: Record<string, ApiProviderConfig>
}

export interface ProviderApiKeySecretPersistence {
  readonly changed: boolean
  rollback(): void
}

export function normalizeModelAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim()) ids.add(entry.trim())
  }
  return [...ids]
}

/** Preserve valid selections independently; unreadable data stays in storage until explicitly repaired. */
function storedModelPolicy(raw: unknown): Pick<ApiProviderConfig, 'modelPolicy' | 'modelPolicyUnavailable'> {
  if (raw === undefined) return {}
  try { return { modelPolicy: parseModelPolicy(raw) } }
  catch { return { modelPolicy: { disabled: true }, modelPolicyUnavailable: true } }
}

export function projectStoredModelAllowlist(modelAllowlist: unknown, modelAllowlistMode: unknown): Pick<ApiProviderConfig, 'modelAllowlist' | 'modelAllowlistMode' | 'modelAllowlistUnavailable'> {
  if ((modelAllowlist !== undefined && !Array.isArray(modelAllowlist))
    || (modelAllowlistMode !== undefined && modelAllowlistMode !== 'implicit' && modelAllowlistMode !== 'explicit')) {
    return { modelAllowlist: [], modelAllowlistMode: 'explicit', modelAllowlistUnavailable: true }
  }
  const unreadableEntries = Array.isArray(modelAllowlist) && modelAllowlist.some(entry => typeof entry !== 'string' || !entry.trim())
  // A damaged nonempty legacy list is an explicit selection, even when none of
  // its entries can be recovered. Do not turn it into automatic model opt-in.
  const mode = modelAllowlistMode ?? (unreadableEntries ? 'explicit' : undefined)
  return {
    ...(modelAllowlist === undefined ? {} : { modelAllowlist: normalizeModelAllowlist(modelAllowlist) }),
    ...(mode === undefined ? {} : { modelAllowlistMode: mode }),
    ...(unreadableEntries ? { modelAllowlistUnavailable: true } : {}),
  }
}

function projectStoredBaseUrl(value: unknown): ProviderRouteEndpoint | undefined {
  try { return normalizeProviderRouteEndpoint(value) } catch { return UNREADABLE_PROVIDER_ROUTE_ENDPOINT }
}

function normalizeOAuthAccountMetadata(value: unknown): ProviderOAuthAccountMetadata[] {
  if (!Array.isArray(value)) return []
  const claims = new Map<string, ProviderOAuthAccountMetadata>()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const account = raw as Record<string, unknown>
    const id = optionalIdentifier(account.id, MAX_KEY_ID_CHARS)
    if (!id) continue
    const { name, enabled } = account
    claims.set(id, !claims.has(id) && typeof name === 'string' && typeof enabled === 'boolean'
      ? { ...account, id, name, enabled } : { id, name: id, enabled: false })
  }
  return [...claims.values()]
}

function normalizedIdentifier(
  value: unknown,
  maxChars: number,
  reasonCode: string,
): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (
    !normalized
    || normalized.length > maxChars
    || /[\u0000-\u001f\u007f]/u.test(normalized)
    || normalized === '__proto__' || normalized === 'constructor' || normalized === 'prototype'
  ) throw new Error(reasonCode)
  return normalized
}

function optionalIdentifier(value: unknown, maxChars: number): string | undefined {
  try { return normalizedIdentifier(value, maxChars, 'config_provider_credential_id_invalid') }
  catch { return undefined }
}

function explicitKeySelection(value: unknown): string | undefined {
  return value === undefined ? undefined : optionalIdentifier(value, MAX_KEY_ID_CHARS) ?? ''
}

function normalizedSecret(value: unknown): string | undefined {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized) return undefined
  if (normalized.length > MAX_KEY_SECRET_CHARS || normalized.includes('\0')) {
    throw new Error('config_provider_api_key_secret_invalid')
  }
  return normalized
}

function normalizeProviderApiKeyMetadata(
  raw: unknown,
  index: number,
): ProviderApiKeyEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, unknown>
  const id = candidate.id === undefined
    ? `key-${index + 1}`
    : normalizedIdentifier(candidate.id, MAX_KEY_ID_CHARS, 'config_provider_api_key_id_invalid')
  const name = typeof candidate.name === 'string' && candidate.name.trim()
    ? candidate.name.trim()
    : `API Key ${index + 1}`
  const apiKey = normalizedSecret(candidate.apiKey)
  const baseUrl = candidate.baseUrl === undefined ? undefined : projectStoredBaseUrl(candidate.baseUrl)
  return {
    id,
    name,
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    enabled: candidate.enabled !== false,
    createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : undefined,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : undefined,
    lastTestedAt: typeof candidate.lastTestedAt === 'string' ? candidate.lastTestedAt : undefined,
    lastStatus: candidate.lastStatus === 'ok' || candidate.lastStatus === 'error'
      ? candidate.lastStatus
      : 'unknown',
    note: typeof candidate.note === 'string' ? candidate.note : undefined,
    ...(typeof candidate.quotaGroup === 'string' && candidate.quotaGroup.trim() ? { quotaGroup: candidate.quotaGroup.trim() } : {}),
  }
}

function providerApiKeyMetadata(raw: unknown): ProviderApiKeyEntry[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error('config_provider_api_key_entries_invalid')
  }
  const entries = raw
    .map(normalizeProviderApiKeyMetadata)
    .filter((entry): entry is ProviderApiKeyEntry => Boolean(entry))
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('config_provider_api_key_id_duplicate')
  }
  return entries
}

function inspectLegacyApiKeyRows(raw: unknown) {
  const blocked = new Set<string>(), invalid: unknown[] = []
  const claims = new Map<string, number>()
  const entries: ProviderApiKeyEntry[] = []
  if (!Array.isArray(raw)) return { entries, blocked, invalid: raw === undefined ? [] : [raw] }
  const rows = raw.map((value: unknown, index) => {
    const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    const id = row?.id === undefined ? `key-${index + 1}` : optionalIdentifier(row.id, MAX_KEY_ID_CHARS)
    if (row && id) claims.set(id, (claims.get(id) ?? 0) + 1)
    try {
      if (row?.apiKey === undefined || typeof row.apiKey === 'string') {
        return { value, id, entry: normalizeProviderApiKeyMetadata(value, index) }
      }
    } catch { /* Preserve malformed entries without admitting their identity. */ }
    return { value, id, entry: null }
  })
  for (const { value, id, entry } of rows) {
    if (entry && id && claims.get(id) === 1) entries.push(entry)
    else {
      if (id && claims.has(id)) blocked.add(id)
      invalid.push(value)
    }
  }
  return { entries, blocked, invalid }
}

function inspectRawProviderRows(raw: unknown) {
  const rows = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : []
  const claims = new Map<string, number>()
  const candidates = rows.map(([rawId, value]) => {
    const id = optionalIdentifier(rawId, MAX_PROVIDER_ID_CHARS)
    if (id) claims.set(id, (claims.get(id) ?? 0) + 1)
    return { rawId, id, value }
  })
  return {
    entries: candidates.flatMap(({ id, value }) => id && claims.get(id) === 1 && value && typeof value === 'object' && !Array.isArray(value)
      ? [[id, value as Record<string, unknown>] as const] : []),
    invalid: candidates.filter(({ id, value }) => !id || claims.get(id) !== 1 || !value || typeof value !== 'object' || Array.isArray(value)),
  }
}

function collectLegacyProviderApiKeySecrets(
  ...rawProviderSources: readonly unknown[]
) {
  const result: Record<string, Record<string, string>> = {}
  const invalid: Record<string, unknown>[] = []
  for (const rawProviders of rawProviderSources) {
    const rows = inspectRawProviderRows(rawProviders)
    for (const row of rows.invalid) {
      if (row.value && typeof row.value === 'object' && !Array.isArray(row.value)
        && ['apiKeys', 'apiKey', 'oauth'].some(field => Object.hasOwn(row.value as object, field))) {
        invalid.push({ kind: 'settings_provider', providerId: row.rawId, value: row.value })
      }
    }
    for (const [providerId, candidate] of rows.entries) {
      const secrets = { ...(result[providerId] ?? {}) }
      const inspected = inspectLegacyApiKeyRows(candidate.apiKeys)
      for (const value of inspected.invalid) {
        if (!Array.isArray(candidate.apiKeys) || value && typeof value === 'object' && Object.hasOwn(value, 'apiKey')) {
          invalid.push({ kind: 'settings_api_key', providerId, value })
        }
      }
      if (candidate.oauth !== undefined && !isProviderOAuthId(providerId)) {
        invalid.push({ kind: 'settings_legacy_oauth', providerId, value: candidate.oauth })
      }
      for (const id of inspected.blocked) delete secrets[id]
      for (const entry of inspected.entries) {
        if (entry.apiKey) secrets[entry.id] = entry.apiKey
      }
      if (candidate.apiKey !== undefined) {
        const legacyId = explicitKeySelection(candidate.activeApiKeyId) ?? 'legacy'
        try {
          if (!legacyId || inspected.blocked.has(legacyId) || typeof candidate.apiKey !== 'string') throw new Error('config_provider_api_key_legacy_invalid')
          const legacySecret = normalizedSecret(candidate.apiKey)
          if (legacySecret && secrets[legacyId] === undefined) secrets[legacyId] = legacySecret
        } catch {
          invalid.push({ kind: 'settings_legacy_api_key', providerId, id: candidate.activeApiKeyId, value: candidate.apiKey })
        }
      }
      if (Object.keys(secrets).length > 0) result[providerId] = secrets
      else delete result[providerId]
    }
  }
  return { secrets: freezeSecretStore(result), invalid }
}

export function loadAndMigrateProviderApiKeySecrets(
  ...rawProviderSources: readonly unknown[]
): ProviderApiKeySecretStoreSnapshot {
  const legacy = collectLegacyProviderApiKeySecrets(...rawProviderSources)
  if (Object.keys(legacy.secrets).length || legacy.invalid.length) migrateLegacyProviderApiKeySecretStore(legacy.secrets, legacy.invalid)
  return loadProviderApiKeySecretStore()
}

/** Migrate the live document's OAuth account first, and preserve each failed source. */
export function migrateConfigLegacyProviderOAuth(...rawProviderSources: readonly unknown[]) {
  const migrated = new Set<string>(), unavailable = new Set<string>()
  for (const raw of rawProviderSources) {
    for (const [providerId, candidate] of inspectRawProviderRows(raw).entries) {
      if (candidate.oauth === undefined || !isProviderOAuthId(providerId)) continue
      try { migrateLegacyProviderOAuthCredentials(providerId, candidate.oauth, explicitKeySelection(candidate.activeOAuthCredentialId)); migrated.add(providerId) }
      catch { unavailable.add(providerId) }
    }
  }
  for (const id of unavailable) migrated.delete(id)
  return { migrated, pending: unavailable.size > 0 }
}

export function normalizeAndHydrateProviderConfigs(
  raw: unknown,
  secrets: ProviderApiKeySecretStoreSnapshot,
): NormalizedProviderConfigs {
  const providers: Record<string, ApiProviderConfig> = {}
  for (const [providerId, candidate] of inspectRawProviderRows(raw).entries) {
    let oauthAccountId = typeof candidate.oauthAccountId === 'string'
      ? candidate.oauthAccountId
      : undefined
    let oauthExpires = typeof candidate.oauthExpires === 'number'
      ? candidate.oauthExpires
      : undefined
    const activeOAuthCredentialId = explicitKeySelection(candidate.activeOAuthCredentialId)
    const owner = oauthOwner(providerId)
    if (owner && candidate.authType !== 'api_key' && activeOAuthCredentialId !== '') try {
      const credentials = loadProviderOAuthCredentials(owner, activeOAuthCredentialId)
      oauthAccountId = credentials?.accountId ?? oauthAccountId
      oauthExpires = credentials?.expires ?? oauthExpires
    } catch { /* A denied or unreadable OAuth owner does not invalidate configuration. */ }

    const { entries: metadata, blocked } = inspectLegacyApiKeyRows(candidate.apiKeys)

    const stored = secrets[providerId] ?? {}
    const metadataById = new Map(metadata.map((entry) => [entry.id, entry]))
    const apiKeys: ResolvedProviderApiKeyEntry[] = []
    for (const entry of metadata) {
      const apiKey = stored[entry.id]
      if (apiKey) apiKeys.push({ ...entry, apiKey })
    }
    for (const keyId of Object.keys(stored).sort()) {
      if (metadataById.has(keyId) || blocked.has(keyId)) continue
      apiKeys.push({
        id: keyId,
        name: keyId === 'legacy' ? 'Default API Key' : keyId,
        apiKey: stored[keyId]!,
        enabled: true,
        lastStatus: 'unknown',
      })
    }

    const {
      oauth: _legacyOAuth,
      apiKey: _legacyApiKey,
      apiKeys: _legacyApiKeys,
      modelPolicy, modelPolicyUnavailable: _policyUnavailable, localRuntime, localRuntimeUnavailable: _localUnavailable,
      openaiChatPromptCacheTtlUnavailable: _chatCacheUnavailable,
      modelAllowlist,
      modelAllowlistMode,
      modelAllowlistUnavailable: _rawAllowlistProjection,
      requestModesByEndpoint,
      requestModesByEndpointRecovery,
      requestModeIssues: _rawRequestModeProjection,
      anthropicThinkingTitles,
      anthropicResumptionTokens,
      modelProtocols: rawModelProtocols,
      // Retired gateway overrides are preserved only in the source document.
      compatibility: _retiredCompatibility, compatibilityUnavailable: _retiredIssue,
      cacheMaintenanceEnabled: _retiredMaintenance,
      customIcon: rawCustomIcon,
      baseUrl,
      ...safeConfig
    } = candidate
    for (const key of promptCacheFields) delete safeConfig[key]
    const modelProtocols = normalizeModelProtocolOverrides(rawModelProtocols, providerId)
    const visionOverridesByEndpoint = normalizeEndpointScopedProviderVisionOverrides(
      candidate.visionOverridesByEndpoint,
    )
    const activeApiKeyId = explicitKeySelection(candidate.activeApiKeyId)
      ?? apiKeys.find((entry) => entry.enabled !== false)?.id
    const cache = projectPromptCacheSettings(providerId, candidate, candidate.authType)
    providers[providerId] = {
      ...safeConfig as ApiProviderConfig,
      ...(providerId === 'anthropic' && anthropicThinkingTitles === true ? { anthropicThinkingTitles: true } : {}),
      ...(providerId === 'anthropic' && typeof anthropicResumptionTokens === 'number'
        && Number.isSafeInteger(anthropicResumptionTokens) && anthropicResumptionTokens > 0 ? { anthropicResumptionTokens } : {}),
      ...(isProviderIconDataUrl(rawCustomIcon) ? { customIcon: rawCustomIcon } : {}),
      ...cache,
      ...(providerId === 'openai' && candidate.openaiChatPromptCacheTtl !== undefined && cache.openaiChatPromptCacheTtl === undefined
        ? { openaiChatPromptCacheTtlUnavailable: true as const } : {}),
      ...(Object.keys(modelProtocols).length > 0 ? { modelProtocols } : {}),
      ...storedModelPolicy(modelPolicy),
      ...storedLocalRuntime(localRuntime, baseUrl),
      ...projectStoredModelAllowlist(modelAllowlist, modelAllowlistMode),
      ...projectStoredProviderRequestModes(requestModesByEndpoint, requestModesByEndpointRecovery !== undefined),
      baseUrl: projectStoredBaseUrl(baseUrl),
      ...(candidate.oauthAccounts !== undefined ? { oauthAccounts: normalizeOAuthAccountMetadata(candidate.oauthAccounts) } : {}),
      ...(activeOAuthCredentialId === undefined ? {} : { activeOAuthCredentialId }),
      ...(candidate.credentialPool !== undefined ? { credentialPool: { ...candidate.credentialPool as ProviderCredentialPoolSettings, ...normalizeCredentialPoolSettings(candidate.credentialPool) } } : {}),
      ...(apiKeys.length > 0 ? { apiKeys } : { apiKeys: [] }),
      activeApiKeyId,
      ...(candidate.visionOverridesByEndpoint !== undefined
        ? { visionOverridesByEndpoint }
        : {}),
      ...(oauthAccountId ? { oauthAccountId } : {}),
      ...(typeof oauthExpires === 'number' ? { oauthExpires } : {}),
    }
  }
  return { providers }
}

export function stripProviderApiKeySecretsFromRawDocument(
  document: Readonly<Record<string, unknown>>,
  apiKeysMigrated: boolean,
  oauthMigrated: ReadonlySet<string>,
): Readonly<{ document: Record<string, unknown>; changed: boolean }> {
  const rawProviders = document.providers
  if (!rawProviders || typeof rawProviders !== 'object' || Array.isArray(rawProviders)) {
    return Object.freeze({ document: { ...document }, changed: false })
  }
  let changed = false
  const admittedProviders = new Set(inspectRawProviderRows(rawProviders).entries.map(([id]) => id))
  const providers = Object.fromEntries(Object.entries(rawProviders).map(([providerId, raw]) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [providerId, raw]
    const candidate = raw as Record<string, unknown>
    const safeProvider = { ...candidate }
    const rawApiKeys = candidate.apiKeys
    const id = providerId.trim()
    if ((oauthMigrated.has(id) || apiKeysMigrated && (!admittedProviders.has(id) || !isProviderOAuthId(id)))
      && Object.hasOwn(candidate, 'oauth')) { delete safeProvider.oauth; changed = true }
    if (!apiKeysMigrated) return [providerId, safeProvider]
    if (Object.hasOwn(candidate, 'apiKey')) { delete safeProvider.apiKey; changed = true }
    if (rawApiKeys !== undefined && !Array.isArray(rawApiKeys)) { delete safeProvider.apiKeys; changed = true }
    const apiKeys = Array.isArray(rawApiKeys)
      ? rawApiKeys.map((rawEntry) => {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return rawEntry
          const entry = rawEntry as Record<string, unknown>
          const { apiKey: _entryApiKey, ...safeEntry } = entry
          if (Object.prototype.hasOwnProperty.call(entry, 'apiKey')) changed = true
          return safeEntry
        })
      : rawApiKeys
    return [providerId, {
      ...safeProvider,
      ...(Array.isArray(rawApiKeys) ? { apiKeys } : {}),
    }]
  }))
  return Object.freeze({ document: { ...document, providers }, changed })
}

export function projectProviderConfigsForPersistence(
  providers: Readonly<Record<string, ApiProviderConfig>>,
): Record<string, ApiProviderConfig> {
  return Object.fromEntries(Object.entries(providers).map(([providerId, provider]) => {
    const { apiKey: _legacyApiKey, apiKeys, modelAllowlistUnavailable: _allowlistProjection, modelPolicyUnavailable: _policyProjection, requestModeIssues: _requestModeProjection,
      localRuntimeUnavailable: _localUnavailable,
      openaiChatPromptCacheTtlUnavailable: _chatCacheProjection, ...safeProvider } = provider
    const safeApiKeys = (apiKeys ?? []).map((entry) => {
      const { apiKey: _secret, baseUrl, ...safeEntry } = entry
      return {
        ...safeEntry,
        ...(typeof baseUrl === 'string' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      }
    })
    return [providerId, { ...safeProvider, apiKeys: safeApiKeys }]
  }))
}

export function prepareProviderApiKeySecretPersistence(
  providers: Readonly<Record<string, ApiProviderConfig>>,
): ProviderApiKeySecretPersistence {
  const previous = loadProviderApiKeySecretStore()
  const next = cloneSecretStore(previous)
  for (const [providerId, provider] of Object.entries(providers)) {
    const providerSecrets = Object.fromEntries(
      getProviderApiKeyEntries(provider).map((entry) => [entry.id, entry.apiKey]),
    )
    if (Object.keys(providerSecrets).length > 0) next[providerId] = providerSecrets
    else delete next[providerId]
  }
  const frozenNext = freezeSecretStore(next)
  const changed = !sameSecretStore(previous, frozenNext)
  if (changed) replaceProviderApiKeySecretStore(frozenNext)
  return Object.freeze({
    changed,
    rollback: () => {
      if (changed) replaceProviderApiKeySecretStore(previous)
    },
  })
}

export function getProviderApiKeyEntries(
  providerConf?: ApiProviderConfig | null,
): ResolvedProviderApiKeyEntry[] {
  if (!providerConf) return []
  const entries = providerApiKeyMetadata(providerConf.apiKeys)
    .flatMap((entry) => entry.apiKey ? [{ ...entry, apiKey: entry.apiKey }] : [])
  if (entries.length > 0) return entries
  const legacyKey = normalizedSecret(providerConf.apiKey)
  if (!legacyKey) return []
  return [{
    id: providerConf.activeApiKeyId || 'legacy',
    name: 'Default API Key',
    apiKey: legacyKey,
    enabled: true,
    lastStatus: 'unknown',
  }]
}

export function getActiveProviderApiKeyEntry(
  providerConf?: ApiProviderConfig | null,
): ResolvedProviderApiKeyEntry | null {
  const entries = getProviderApiKeyEntries(providerConf)
  const enabledEntries = entries.filter((entry) => entry.enabled !== false)
  if (enabledEntries.length === 0) return null
  const activeId = providerConf?.activeApiKeyId
  return (activeId === undefined ? enabledEntries[0] : enabledEntries.find((entry) => entry.id === activeId)) ?? null
}

export function providerHasApiKey(
  providerConf?: ApiProviderConfig | null,
  providerId?: string,
): boolean {
  const owner = oauthOwner(providerId)
  if (providerConf?.authType === 'oauth' && owner) {
    return hasProviderOAuthCredentials(owner)
  }
  return Boolean(getActiveProviderApiKeyEntry(providerConf)?.apiKey)
}

function cloneSecretStore(
  value: ProviderApiKeySecretStoreSnapshot,
): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(value).map(([providerId, secrets]) => [
    providerId,
    { ...secrets },
  ]))
}

function freezeSecretStore(
  value: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ProviderApiKeySecretStoreSnapshot {
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([providerId, secrets]) => [
    providerId,
    Object.freeze({ ...secrets }),
  ])))
}

function sameSecretStore(
  left: ProviderApiKeySecretStoreSnapshot,
  right: ProviderApiKeySecretStoreSnapshot,
): boolean {
  const leftProviders = Object.keys(left).sort()
  const rightProviders = Object.keys(right).sort()
  if (leftProviders.length !== rightProviders.length
    || leftProviders.some((providerId, index) => providerId !== rightProviders[index])) return false
  return leftProviders.every((providerId) => {
    const leftEntries = Object.entries(left[providerId] ?? {}).sort(([a], [b]) => a.localeCompare(b))
    const rightEntries = Object.entries(right[providerId] ?? {}).sort(([a], [b]) => a.localeCompare(b))
    return leftEntries.length === rightEntries.length
      && leftEntries.every(([keyId, secret], index) => (
        rightEntries[index]?.[0] === keyId && rightEntries[index]?.[1] === secret
      ))
  })
}
