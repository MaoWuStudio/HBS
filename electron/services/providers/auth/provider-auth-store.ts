// SPDX-License-Identifier: MPL-2.0
import {
  hardenOwnerOnlySecretFile,
  ownerOnlySecretStoreTestHooks,
  readOwnerOnlySecretStoreDocument,
  updateOwnerOnlySecretStoreDocument,
} from '../../persistence/owner-only-secret-store'
import {
  isProviderOAuthId,
  normalizeProviderOAuthCredentials,
  providerOAuthPrincipalIdentity,
  type ProviderOAuthCredentials,
  type ProviderOAuthId,
} from './provider-oauth'

const AUTH_STORE_SCHEMA = '2026-10-05.provider-auth.v4'
const LEGACY_AUTH_STORE_SCHEMAS = new Set([
  'legacy',
  '2026-08-09.provider-auth.v1',
  '2026-08-31.provider-auth.v3',
])
const OWNER_SECRET_STORE_EMPTY_SCHEMA = '2026-08-31.owner-secret-store.v1'
export const PROVIDER_AUTH_STORE_UNSUPPORTED_VERSION_ERROR =
  'provider_auth_store_unsupported_version'
const MAX_API_KEY_PROVIDER_ID_CHARS = 512
const MAX_API_KEY_ID_CHARS = 512
const MAX_API_KEY_SECRET_CHARS = 131_072
const credentialOwnerListeners = new Set<(provider: string) => void>()

export function registerProviderCredentialOwnerListener(listener: (provider: string) => void): () => void {
  credentialOwnerListeners.add(listener)
  return () => { credentialOwnerListeners.delete(listener) }
}

function credentialOwnerChanged(provider: string): void {
  for (const listener of credentialOwnerListeners) {
    try { listener(provider) } catch { console.warn('[ProviderAuth] Credential owner observer failed.') }
  }
}

export class ProviderAuthStoreUnsupportedVersionError extends Error {
  readonly code = PROVIDER_AUTH_STORE_UNSUPPORTED_VERSION_ERROR

  constructor() {
    super(PROVIDER_AUTH_STORE_UNSUPPORTED_VERSION_ERROR)
    this.name = 'ProviderAuthStoreUnsupportedVersionError'
  }
}

export type ProviderApiKeySecretStoreSnapshot = Readonly<Record<
  string,
  Readonly<Record<string, string>>
>>

type StoredRecord = Readonly<Record<string, unknown>>
function record(value: unknown): StoredRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as StoredRecord : undefined
}

class ProviderCredentialRecordUnavailable extends Error {
  constructor() { super('provider_credential_record_unavailable') }
}

function normalizeSecretIdentifier(value: unknown, maxChars: number, reasonCode: string): string {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (
    !normalized
    || normalized.length > maxChars
    || /[\u0000-\u001f\u007f]/u.test(normalized)
    || normalized === '__proto__' || normalized === 'constructor' || normalized === 'prototype'
  ) {
    throw new SyntaxError(reasonCode)
  }
  return normalized
}

interface SecretEntries<T> {
  values: Readonly<Record<string, T>>
  storageKeys: ReadonlyMap<string, string>
  blocked: ReadonlySet<string>
  retained: StoredRecord
}

/** Invalid values keep their original keys and reserve their claimed identities. */
function readSecretEntries<T>(raw: StoredRecord, maxIdChars: number, decode: (value: unknown) => T | undefined): SecretEntries<T> {
  const claims = new Map<string, string[]>()
  const retained: Record<string, unknown> = Object.assign(Object.create(null), raw)
  const values: Record<string, T> = Object.create(null)
  const storageKeys = new Map<string, string>(), blocked = new Set<string>()
  for (const key of Object.keys(raw)) {
    try {
      const id = normalizeSecretIdentifier(key, maxIdChars, 'provider_credential_id_invalid')
      const keys = claims.get(id) ?? []
      keys.push(key)
      claims.set(id, keys)
    } catch { /* An invalid identifier cannot authorize a lookup. */ }
  }
  for (const [id, keys] of claims) {
    const value = keys.length === 1 ? decode(raw[keys[0]]) : undefined
    if (value === undefined) { blocked.add(id); continue }
    values[id] = value
    storageKeys.set(id, keys[0])
    delete retained[keys[0]]
  }
  return { values, storageKeys, blocked, retained }
}

function decodeApiKey(value: unknown): string | undefined {
  const secret = typeof value === 'string' ? value.trim() : ''
  return secret && secret.length <= MAX_API_KEY_SECRET_CHARS && !secret.includes('\0') ? secret : undefined
}

function readApiKeyNamespace(value: unknown) {
  const raw = value === undefined ? {} : record(value)
  return raw && readSecretEntries(raw, MAX_API_KEY_PROVIDER_ID_CHARS, rawKeys => {
    const keys = record(rawKeys)
    return keys && readSecretEntries(keys, MAX_API_KEY_ID_CHARS, decodeApiKey)
  })
}

function readApiKeySnapshot(namespace: ReturnType<typeof readApiKeyNamespace>): ProviderApiKeySecretStoreSnapshot {
  return freezeApiKeySecretStore(Object.fromEntries(Object.entries(namespace?.values ?? {}).flatMap(([id, keys]) =>
    Object.keys(keys.values).length ? [[id, keys.values]] : [])))
}

function normalizeApiKeySecretMap(raw: unknown): ProviderApiKeySecretStoreSnapshot {
  const namespace = readApiKeyNamespace(raw)
  if (!namespace || Object.keys(namespace.retained).length
    || Object.values(namespace.values).some(keys => Object.keys(keys.retained).length)) throw new SyntaxError('provider_api_key_record_invalid')
  return readApiKeySnapshot(namespace)
}

function replaceApiKeyNamespace(current: ReturnType<typeof readApiKeyNamespace>, next: ProviderApiKeySecretStoreSnapshot): StoredRecord {
  if (!current) throw new ProviderCredentialRecordUnavailable()
  const stored: Record<string, unknown> = Object.assign(Object.create(null), current.retained)
  for (const id of new Set([...Object.keys(current.values), ...Object.keys(next)])) {
    if (current.blocked.has(id)) throw new ProviderCredentialRecordUnavailable()
    const pool = current.values[id]
    const keys: Record<string, unknown> = Object.assign(Object.create(null), pool?.retained)
    for (const [key, secret] of Object.entries(next[id] ?? {})) {
      if (pool?.blocked.has(key)) throw new ProviderCredentialRecordUnavailable()
      keys[pool?.storageKeys.get(key) ?? key] = secret
    }
    if (Object.keys(keys).length) stored[current.storageKeys.get(id) ?? id] = keys
  }
  return stored
}

function isEmptyRecord(value: unknown): boolean {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === 0
}

function classifyAuthStoreSchema(
  record: Readonly<Record<string, unknown>>,
): 'current' | 'legacy' | 'owner-empty' {
  const schemaVersion = record.schemaVersion
  if (schemaVersion === AUTH_STORE_SCHEMA) return 'current'
  if (
    schemaVersion === undefined
    || (typeof schemaVersion === 'string' && LEGACY_AUTH_STORE_SCHEMAS.has(schemaVersion))
  ) {
    return 'legacy'
  }
  if (
    schemaVersion === OWNER_SECRET_STORE_EMPTY_SCHEMA
    && isEmptyRecord(record.providers)
    && (record.apiKeys === undefined || isEmptyRecord(record.apiKeys))
  ) return 'owner-empty'
  throw new ProviderAuthStoreUnsupportedVersionError()
}

function decodeLegacyOAuth(provider: ProviderOAuthId, raw: unknown): ProviderOAuthCredentials | null {
  const value = record(raw)
  if (!value || value.provider !== undefined && value.provider !== provider) return null
  return normalizeProviderOAuthCredentials(provider, value)
}

function readAuthFile(): StoredRecord {
  const current = readOwnerOnlySecretStoreDocument()
  if (classifyAuthStoreSchema(current) !== 'legacy') return current
  const storedProviders = record(current.providers)
  if (!storedProviders) return writeAuthFields({})
  const providers = Object.fromEntries(Object.entries(storedProviders).map(([provider, raw]) => {
    if (!isProviderOAuthId(provider)) return [provider, raw]
    const credentials = decodeLegacyOAuth(provider, raw)
    // Preserve invalid legacy rows in an inert form: adopting their shape as
    // a current account pool after migration could grant an unknown identity.
    return [provider, credentials
      ? { activeCredentialId: credentials.credentialId, accounts: { [credentials.credentialId]: credentials } }
      : { legacyUnreadable: raw }]
  }))
  // Persist generated legacy IDs before any caller can bind a session to one.
  return writeAuthFields({ providers })
}

function writeAuthFields(fields: StoredRecord): StoredRecord {
  return updateOwnerOnlySecretStoreDocument(current => {
    classifyAuthStoreSchema(current)
    return { ...current, ...fields, schemaVersion: AUTH_STORE_SCHEMA }
  })
}

function readOAuthPool(value: unknown, provider: ProviderOAuthId) {
  const raw = record(value), storedAccounts = record(raw?.accounts)
  if (!raw || !storedAccounts) return
  const claims = new Map<string, number>()
  for (const [id, rawAccount] of Object.entries(storedAccounts)) {
    const declared = record(rawAccount)?.credentialId
    for (const claim of new Set([id.trim(), typeof declared === 'string' ? declared.trim() : ''])) {
      if (claim) claims.set(claim, (claims.get(claim) ?? 0) + 1)
    }
  }
  const accounts: Record<string, ProviderOAuthCredentials> = Object.create(null)
  for (const [id, rawAccount] of Object.entries(storedAccounts)) {
    const fields = record(rawAccount)
    if (!fields || fields.credentialId !== id || id !== id.trim() || claims.get(id) !== 1
      || fields.provider !== undefined && fields.provider !== provider) continue
    const credentials = normalizeProviderOAuthCredentials(provider, fields)
    if (credentials?.credentialId === id) accounts[id] = credentials
  }
  return { raw, storedAccounts, claims, accounts, activeCredentialId: typeof raw.activeCredentialId === 'string' ? raw.activeCredentialId : undefined }
}

export function loadProviderOAuthCredentials(
  provider: ProviderOAuthId,
  credentialId?: string,
): ProviderOAuthCredentials | null {
  const pool = readOAuthPool(record(readAuthFile().providers)?.[provider], provider)
  if (!pool) return null
  const id = credentialId ?? pool.activeCredentialId
  return id !== undefined && Object.hasOwn(pool.accounts, id) ? pool.accounts[id] : null
}

export function listProviderOAuthCredentials(provider: ProviderOAuthId): ProviderOAuthCredentials[] {
  return Object.values(readOAuthPool(record(readAuthFile().providers)?.[provider], provider)?.accounts ?? {})
}

export function saveProviderOAuthCredentials(credentials: ProviderOAuthCredentials): void {
  const normalized = normalizeProviderOAuthCredentials(credentials.provider, credentials)
  if (!normalized) throw new Error(`Invalid ${credentials.provider} OAuth credentials.`)
  const current = readAuthFile()
  const providers = current.providers === undefined ? {} : record(current.providers)
  if (!providers) throw new ProviderCredentialRecordUnavailable()
  const raw = providers[credentials.provider], existing = readOAuthPool(raw, credentials.provider)
  if (raw !== undefined && !existing || existing?.claims.has(normalized.credentialId)
    && !Object.hasOwn(existing.accounts, normalized.credentialId)) throw new ProviderCredentialRecordUnavailable()
  writeAuthFields({ providers: { ...providers, [credentials.provider]: {
    ...(existing?.raw ?? { activeCredentialId: normalized.credentialId }),
    accounts: { ...existing?.storedAccounts, [normalized.credentialId]: { ...existing?.accounts[normalized.credentialId], ...normalized } },
  } } })
  // Token refresh for the same account does not change its authority owner.
  const previous = existing?.accounts[normalized.credentialId]
  if (!previous || providerOAuthPrincipalIdentity(previous) !== providerOAuthPrincipalIdentity(normalized)) credentialOwnerChanged(credentials.provider)
}

export function removeProviderOAuthCredentials(provider: ProviderOAuthId, credentialId?: string): void {
  const current = readAuthFile()
  const storedProviders = current.providers === undefined ? {} : record(current.providers)
  if (!storedProviders) throw new ProviderCredentialRecordUnavailable()
  const raw = storedProviders[provider], pool = readOAuthPool(raw, provider)
  if (raw !== undefined && !pool) throw new ProviderCredentialRecordUnavailable()
  if (!pool) return
  if (credentialId !== undefined && pool.claims.has(credentialId) && !Object.hasOwn(pool.accounts, credentialId)) throw new ProviderCredentialRecordUnavailable()
  const removed = credentialId === undefined ? Object.keys(pool.accounts)
    : Object.hasOwn(pool.accounts, credentialId) ? [credentialId] : []
  if (!removed.length) return
  const accounts = { ...pool.storedAccounts }, providers = { ...storedProviders }
  for (const id of removed) delete accounts[id]
  if (Object.keys(accounts).length === 0) delete providers[provider]
  else {
    const active = pool.activeCredentialId
    providers[provider] = { ...pool.raw, accounts, ...(active && removed.includes(active)
      ? { activeCredentialId: Object.keys(pool.accounts).find(id => !removed.includes(id)) } : {}) }
  }
  writeAuthFields({ providers })
  credentialOwnerChanged(provider)
}

export function hardenProviderAuthOwnedFile(targetPath: string): void {
  hardenOwnerOnlySecretFile(targetPath)
}

export function loadProviderApiKeySecrets(providerId: string): Readonly<Record<string, string>> {
  const normalizedProviderId = normalizeSecretIdentifier(
    providerId,
    MAX_API_KEY_PROVIDER_ID_CHARS,
    'Provider API key provider id is invalid.',
  )
  return Object.freeze({ ...readApiKeyNamespace(readAuthFile().apiKeys)?.values[normalizedProviderId]?.values })
}

export function loadProviderApiKeySecretStore(): ProviderApiKeySecretStoreSnapshot {
  const namespace = readApiKeyNamespace(readAuthFile().apiKeys)
  if (!namespace) throw new ProviderCredentialRecordUnavailable()
  return readApiKeySnapshot(namespace)
}

export function replaceProviderApiKeySecretStore(
  secrets: ProviderApiKeySecretStoreSnapshot,
): void {
  const normalized = normalizeApiKeySecretMap(secrets)
  const current = readApiKeyNamespace(readAuthFile().apiKeys)
  const previous = readApiKeySnapshot(current)
  writeAuthFields({ apiKeys: replaceApiKeyNamespace(current, normalized) })
  for (const provider of new Set([...Object.keys(previous), ...Object.keys(normalized)])) {
    if (JSON.stringify(previous[provider]) !== JSON.stringify(normalized[provider])) credentialOwnerChanged(provider)
  }
}

function freezeApiKeySecretStore(
  secrets: Readonly<Record<string, Readonly<Record<string, string>>>>,
): ProviderApiKeySecretStoreSnapshot {
  return Object.freeze(Object.fromEntries(
    Object.entries(secrets).map(([providerId, providerSecrets]) => [
      providerId,
      Object.freeze({ ...providerSecrets }),
    ]),
  ))
}

export function saveProviderApiKeySecrets(
  providerId: string,
  secrets: Readonly<Record<string, string>>,
): void {
  const normalizedProviderId = normalizeSecretIdentifier(
    providerId,
    MAX_API_KEY_PROVIDER_ID_CHARS,
    'Provider API key provider id is invalid.',
  )
  const normalizedSecrets = normalizeApiKeySecretMap({ [normalizedProviderId]: secrets })[
    normalizedProviderId
  ] ?? {}
  const current = readApiKeyNamespace(readAuthFile().apiKeys)
  const previous = readApiKeySnapshot(current)
  const apiKeys = { ...previous }
  if (!current || current.blocked.has(normalizedProviderId)) throw new ProviderCredentialRecordUnavailable()
  if (Object.keys(normalizedSecrets).length > 0) apiKeys[normalizedProviderId] = normalizedSecrets
  else delete apiKeys[normalizedProviderId]
  writeAuthFields({ apiKeys: replaceApiKeyNamespace(current, apiKeys) })
  if (JSON.stringify(previous[normalizedProviderId]) !== JSON.stringify(apiKeys[normalizedProviderId])) credentialOwnerChanged(normalizedProviderId)
}

export function migrateLegacyProviderApiKeySecrets(
  providerId: string,
  legacySecrets: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const normalizedProviderId = normalizeSecretIdentifier(
    providerId,
    MAX_API_KEY_PROVIDER_ID_CHARS,
    'Provider API key provider id is invalid.',
  )
  return migrateLegacyProviderApiKeySecretStore({ [normalizedProviderId]: legacySecrets })[normalizedProviderId] ?? Object.freeze({})
}

function legacyRecoveryFields(current: StoredRecord, additions: readonly StoredRecord[]): StoredRecord {
  if (!additions.length) return {}
  const value = current.providerCredentialRecovery
  const retained = Array.isArray(value) ? [...value] : value === undefined ? [] : [value]
  const seen = new Set(retained.map(entry => JSON.stringify(entry)))
  const previousCount = retained.length
  for (const addition of additions) {
    const identity = JSON.stringify(addition)
    if (!seen.has(identity)) { retained.push(addition); seen.add(identity) }
  }
  return retained.length === previousCount ? {} : { providerCredentialRecovery: retained }
}

/** Legacy settings are sanitized after this returns. Retain a conflicting value
 * inside the protected store without admitting it under an unreadable ID. */
export function migrateLegacyProviderApiKeySecretStore(
  legacy: ProviderApiKeySecretStoreSnapshot,
  invalidRecords: readonly StoredRecord[] = [],
): ProviderApiKeySecretStoreSnapshot {
  const normalized = normalizeApiKeySecretMap(legacy)
  const raw = readAuthFile(), current = readApiKeyNamespace(raw.apiKeys)
  const previous = readApiKeySnapshot(current), next = { ...previous }
  const retained: StoredRecord[] = [...invalidRecords]
  const changed: string[] = []
  for (const [providerId, keys] of Object.entries(normalized)) {
    const pool = current?.values[providerId]
    const existing = { ...previous[providerId] }
    let added = false
    for (const [id, secret] of Object.entries(keys)) {
      if (!current || current.blocked.has(providerId) || pool?.blocked.has(id)) {
        retained.push({ kind: 'api_key', providerId, id, secret })
      } else if (!Object.hasOwn(existing, id)) {
        existing[id] = secret
        added = true
      }
    }
    if (added) { next[providerId] = existing; changed.push(providerId) }
  }
  const recovery = legacyRecoveryFields(raw, retained)
  if (changed.length || Object.keys(recovery).length) {
    writeAuthFields({ ...recovery, ...(changed.length ? { apiKeys: replaceApiKeyNamespace(current, next) } : {}) })
    for (const provider of changed) credentialOwnerChanged(provider)
  }
  return freezeApiKeySecretStore(next)
}

export function migrateLegacyProviderOAuthCredentials(
  provider: ProviderOAuthId,
  legacyValue: unknown,
  selectedCredentialId?: string,
): ProviderOAuthCredentials | null {
  const stored = loadProviderOAuthCredentials(provider)
  if (legacyValue === undefined) return stored
  const migrated = decodeLegacyOAuth(provider, legacyValue)
  if (stored && migrated && JSON.stringify(migrated) === JSON.stringify(stored)) return stored
  if (stored) {
    const recovery = legacyRecoveryFields(readAuthFile(), [{ kind: 'oauth', provider, value: legacyValue }])
    if (Object.keys(recovery).length) writeAuthFields(recovery)
    return stored
  }
  if (migrated && (selectedCredentialId === undefined || migrated.credentialId === selectedCredentialId)) {
    try { saveProviderOAuthCredentials(migrated); return migrated }
    catch (error) { if (!(error instanceof ProviderCredentialRecordUnavailable)) throw error }
  }
  const recovery = legacyRecoveryFields(readAuthFile(), [{ kind: 'oauth', provider, value: legacyValue }])
  if (Object.keys(recovery).length) writeAuthFields(recovery)
  return null
}

export const providerAuthStoreTestHooks = {
  authStorePath: ownerOnlySecretStoreTestHooks.secretStorePath,
  backupCorruptAuthFile: ownerOnlySecretStoreTestHooks.backupCorruptSecretStore,
  setAuthStorePath(pathOverride?: string) {
    ownerOnlySecretStoreTestHooks.setSecretStorePath(pathOverride)
  },
  setWindowsAclHardener(hardener?: (targetPath: string) => void) {
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(hardener)
  },
  setWriteFailure(failure?: () => void) {
    ownerOnlySecretStoreTestHooks.setWriteFailure(failure)
  },
}
