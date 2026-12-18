// SPDX-License-Identifier: MPL-2.0
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  type BigIntStats,
} from 'fs'
import { createHash } from 'node:crypto'
import path from 'path'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import {
  hardenOwnerOnlySecretFile,
} from '../persistence/owner-only-secret-store'
import {
  loadOwnerWebSearchSecretStore,
  migrateOwnerWebSearchSecretStore,
  replaceOwnerWebSearchSecretStore,
  type OwnerWebSearchSecretRecord,
  type OwnerWebSearchSecretStoreSnapshot,
} from '../persistence/web-search-secret-store'
import {
  normalizeRuntimeWebSearchSecretValue,
  parseRuntimeWebSearchSecretRef,
} from '../tools/web-search/runtime-web-search-secret-store'
import type { RuntimeWebSearchKnownProviderId } from '../tools/web-search/runtime-web-search-provider-config'

export const WEB_SEARCH_MAIN_SECRET_ID = 'main-key'

const CONFIG_WEB_SEARCH_SECRET_SCOPE_ID = 'settings'
const LEGACY_WEB_SEARCH_SECRET_FILE_VERSION = '2026-06-15.web-search-secrets.v1'

type WebSearchProviderId = Exclude<RuntimeWebSearchKnownProviderId, 'disabled'>

interface LegacyWebSearchSecretEntry {
  providerId: WebSearchProviderId
  secretId: string
  apiKey: string
  updatedAt: string
}

export interface ConfigWebSearchSecretMutation {
  providerId: WebSearchProviderId
  action: 'set' | 'clear'
  apiKey?: string
}

export interface ConfigWebSearchSecretPersistence {
  readonly changed: boolean
  rollback(): void
}

export function configWebSearchApiKeyRef(providerId: WebSearchProviderId): string {
  return `secret:web-search:${providerId}:${WEB_SEARCH_MAIN_SECRET_ID}`
}

export function loadAndMigrateConfigWebSearchSecrets(
  ...rawSettingsSources: readonly unknown[]
): OwnerWebSearchSecretStoreSnapshot {
  const legacyFile = readLegacyWebSearchSecretFile()
  const inline = collectLegacyConfigWebSearchSecrets(...rawSettingsSources)
  if (!legacyFile && !inline.entries.length && !inline.invalid.length) return loadOwnerWebSearchSecretStore()
  const persisted = migrateOwnerWebSearchSecretStore({ inline: inline.entries, invalidInline: inline.invalid,
    ...(legacyFile ? { legacyFile } : {}),
  })
  if (legacyFile) {
    try {
      if (legacyFile.identity === legacyFileIdentity(lstatSync(legacyFile.path, { bigint: true }))) rmSync(legacyFile.path)
    } catch { /* The protected digest prevents a retired file from resurrecting a cleared key. */ }
  }
  return persisted
}

export function findConfigWebSearchSecret(
  providerId: WebSearchProviderId,
  secretId = WEB_SEARCH_MAIN_SECRET_ID,
): Readonly<OwnerWebSearchSecretRecord> | null {
  const parsed = parseRuntimeWebSearchSecretRef(
    `secret:web-search:${providerId}:${secretId}`,
    providerId,
  )
  if (!parsed) return null
  return readConfigWebSearchSecrets().find((entry) => (
    entry.scopeId === CONFIG_WEB_SEARCH_SECRET_SCOPE_ID
    && entry.providerId === parsed.providerId
    && entry.secretId === parsed.secretId
  )) ?? null
}

function readConfigWebSearchSecrets(): OwnerWebSearchSecretStoreSnapshot {
  try { return loadAndMigrateConfigWebSearchSecrets() }
  catch { return loadOwnerWebSearchSecretStore() }
}

/** Observe settings status once without making settings availability depend on secrets. */
export function readConfigWebSearchCredentialPresence(): ReadonlySet<string> | null {
  try {
    return new Set(readConfigWebSearchSecrets()
      .filter(entry => entry.scopeId === CONFIG_WEB_SEARCH_SECRET_SCOPE_ID && entry.secretId === WEB_SEARCH_MAIN_SECRET_ID)
      .map(entry => entry.providerId))
  } catch { return null }
}

export function prepareConfigWebSearchSecretPersistence(
  mutations: readonly ConfigWebSearchSecretMutation[],
): ConfigWebSearchSecretPersistence {
  if (!mutations.length) return { changed: false, rollback() {} }
  const previous = loadAndMigrateConfigWebSearchSecrets()
  const next = new Map(previous.map((entry) => [secretCoordinate(entry), { ...entry }]))
  const now = Date.now()
  for (const mutation of mutations) {
    const parsed = parseRuntimeWebSearchSecretRef(
      configWebSearchApiKeyRef(mutation.providerId),
      mutation.providerId,
    )
    if (!parsed) throw new Error('web_search_secret_ref_blocked')
    const coordinate = secretCoordinate({
      scopeId: CONFIG_WEB_SEARCH_SECRET_SCOPE_ID,
      providerId: parsed.providerId,
      secretId: parsed.secretId,
    })
    if (mutation.action === 'clear') {
      next.delete(coordinate)
      continue
    }
    const apiKey = normalizeRuntimeWebSearchSecretValue(mutation.apiKey)
    if (!apiKey) throw new Error('web_search_secret_value_blocked')
    next.set(coordinate, {
      scopeId: CONFIG_WEB_SEARCH_SECRET_SCOPE_ID,
      providerId: parsed.providerId,
      secretId: parsed.secretId,
      apiKey,
      updatedAtMs: now,
    })
  }
  const nextSecrets = [...next.values()]
  const changed = !sameSecretStore(previous, nextSecrets)
  if (changed) replaceOwnerWebSearchSecretStore(nextSecrets)
  return Object.freeze({
    changed,
    rollback: () => {
      if (changed) replaceOwnerWebSearchSecretStore(previous)
    },
  })
}

export function stripWebSearchSecretsFromRawDocument(
  document: Readonly<Record<string, unknown>>,
): Readonly<{ document: Record<string, unknown>; changed: boolean }> {
  const rawSettings = document.webSearchSettings
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    return Object.freeze({ document: { ...document }, changed: false })
  }
  let changed = false
  const settings = { ...rawSettings as Record<string, unknown> }
  for (const field of ['providerConfigs', 'providers'] as const) {
    const rawEntries = settings[field]
    if (!Array.isArray(rawEntries)) continue
    settings[field] = rawEntries.map((rawEntry) => {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return rawEntry
      const entry = rawEntry as Record<string, unknown>
      const { apiKey: _apiKey, ...safeEntry } = entry
      if (Object.prototype.hasOwnProperty.call(entry, 'apiKey')) changed = true
      return safeEntry
    })
  }
  return Object.freeze({
    document: { ...document, webSearchSettings: settings },
    changed,
  })
}

function collectLegacyConfigWebSearchSecrets(
  ...sources: readonly unknown[]
) {
  const result = new Map<string, OwnerWebSearchSecretRecord>()
  const invalid: unknown[] = []
  for (const source of sources) {
    const entries = Array.isArray(source)
      ? source
      : source && typeof source === 'object'
        ? legacySettingsEntries(source as Record<string, unknown>)
        : []
    const claims = new Map<string, number>()
    const candidates = entries.map(raw => {
      const identity = legacyEntryIdentity(raw)
      if (identity) {
        const id = `${identity.providerId}:${identity.secretId}`
        claims.set(id, (claims.get(id) ?? 0) + 1)
      }
      return { raw, identity, entry: normalizeLegacyEntry(raw) }
    })
    for (const { raw, identity, entry } of candidates) {
      if (!entry || !identity || claims.get(`${identity.providerId}:${identity.secretId}`) !== 1) {
        if (identity) result.delete(secretCoordinate({ scopeId: CONFIG_WEB_SEARCH_SECRET_SCOPE_ID, ...identity }))
        invalid.push({ kind: 'legacy_search_key', value: raw })
        continue
      }
      const persisted: OwnerWebSearchSecretRecord = {
        scopeId: CONFIG_WEB_SEARCH_SECRET_SCOPE_ID,
        providerId: entry.providerId,
        secretId: entry.secretId,
        apiKey: entry.apiKey,
        updatedAtMs: normalizedUpdatedAtMs(entry.updatedAt),
      }
      result.set(secretCoordinate(persisted), persisted)
    }
  }
  return { entries: [...result.values()], invalid }
}

function legacySettingsEntries(settings: Record<string, unknown>): unknown[] {
  const entries = [settings.providerConfigs, settings.providers].flatMap(value => Array.isArray(value) ? value : [])
  return entries.flatMap((rawEntry) => {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return []
    const candidate = rawEntry as Record<string, unknown>
    if (!Object.hasOwn(candidate, 'apiKey')) return []
    return [{
      ...candidate,
      providerId: candidate.providerId,
      secretId: candidate.secretId === undefined ? WEB_SEARCH_MAIN_SECRET_ID : candidate.secretId,
      apiKey: candidate.apiKey,
      updatedAt: candidate.updatedAt,
    }]
  })
}

function legacyEntryIdentity(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.providerId !== 'string' || typeof candidate.secretId !== 'string') return null
  return parseRuntimeWebSearchSecretRef(
    `secret:web-search:${candidate.providerId}:${candidate.secretId}`,
    candidate.providerId as RuntimeWebSearchKnownProviderId,
  )
}

function normalizeLegacyEntry(raw: unknown): LegacyWebSearchSecretEntry | null {
  const parsed = legacyEntryIdentity(raw)
  if (!parsed) return null
  const candidate = raw as Record<string, unknown>
  const apiKey = normalizeRuntimeWebSearchSecretValue(candidate.apiKey)
  if (!parsed || !apiKey) return null
  return {
    providerId: parsed.providerId,
    secretId: parsed.secretId,
    apiKey,
    updatedAt: typeof candidate.updatedAt === 'string'
      ? candidate.updatedAt
      : new Date(0).toISOString(),
  }
}

function legacyFileIdentity(stats: BigIntStats) {
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) throw new Error('web_search_legacy_secret_store_not_regular')
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.birthtimeNs}:${stats.mtimeNs}`
}

function readLegacyWebSearchSecretFile() {
  const legacyPath = path.join(resolveAppStorageBaseDir(), '.config', 'web-search-secrets.json')
  try {
    const identity = legacyFileIdentity(lstatSync(legacyPath, { bigint: true }))
    hardenOwnerOnlySecretFile(legacyPath)
    const fd = openSync(legacyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      if (identity !== legacyFileIdentity(fstatSync(fd, { bigint: true }))
        || identity !== legacyFileIdentity(lstatSync(legacyPath, { bigint: true }))) return
      const bytes = readFileSync(fd)
      if (identity !== legacyFileIdentity(fstatSync(fd, { bigint: true }))) return
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const record = parsed as Record<string, unknown>
      if (record.schemaVersion !== LEGACY_WEB_SEARCH_SECRET_FILE_VERSION || !Array.isArray(record.secrets)) return
      return { path: legacyPath, identity, digest: createHash('sha256').update(bytes).digest('hex'), ...collectLegacyConfigWebSearchSecrets(record.secrets) }
    } finally { closeSync(fd) }
  } catch {
    // Preserve unreadable, untrusted and unknown-version legacy files. They
    // must not block already protected keys or other settings owners.
    return undefined
  }
}

function normalizedUpdatedAtMs(value: string): number {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && timestamp >= 0 ? Math.trunc(timestamp) : 0
}

function secretCoordinate(
  entry: Pick<OwnerWebSearchSecretRecord, 'scopeId' | 'providerId' | 'secretId'>,
): string {
  return [entry.scopeId, entry.providerId, entry.secretId].join('\u001f')
}

function sameSecretStore(
  left: OwnerWebSearchSecretStoreSnapshot,
  right: OwnerWebSearchSecretStoreSnapshot,
): boolean {
  if (left.length !== right.length) return false
  const rightByCoordinate = new Map(right.map((entry) => [secretCoordinate(entry), entry]))
  return left.every((entry) => {
    const matched = rightByCoordinate.get(secretCoordinate(entry))
    return matched?.apiKey === entry.apiKey && matched.updatedAtMs === entry.updatedAtMs
  })
}
