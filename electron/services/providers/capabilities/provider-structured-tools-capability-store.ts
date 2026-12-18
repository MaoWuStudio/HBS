// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import {
  isProviderStructuredToolsEvidence,
  type ProviderStructuredToolsEvidence,
} from '@shared/providers/providerStructuredToolsCapability'
import { getDb } from '../../persistence/database/app-database'

export const PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION = 1
export const PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_CHARS = 256 * 1024
export const PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_ENTRIES = 512

export type ProviderStructuredToolsStoredIdentity = {
  provider: string
  model: string
  endpointFingerprint: string
  protocolProfile: string
  protocolVersion: string
  key: string
}

export type ProviderStructuredToolsCapabilityStoredEntry = {
  schemaVersion: typeof PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION
  identity: ProviderStructuredToolsStoredIdentity
  availability: 'available' | 'suspect' | 'unavailable' | 'probing'
  evidence?: ProviderStructuredToolsEvidence
  observedAt: number
  reprobeAfter?: number
  probeToken?: number
  failureCount?: number
  firstFailureAt?: number
}

export interface ProviderStructuredToolsCapabilityStorageAdapter {
  load(identity: ProviderStructuredToolsStoredIdentity): string | null
  upsert(identity: ProviderStructuredToolsStoredIdentity, serialized: string, updatedAt: number): void
  deleteIdentity(identity: ProviderStructuredToolsStoredIdentity): void
  evictToBudget?(maxTotalChars: number, maxEntries: number): void
  clear(): void
}

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS provider_structured_tools_capabilities (
    provider TEXT NOT NULL,
    endpoint_fingerprint TEXT NOT NULL,
    model TEXT NOT NULL,
    protocol_profile TEXT NOT NULL,
    protocol_version TEXT NOT NULL,
    capability_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider, endpoint_fingerprint, model, protocol_profile, protocol_version)
  );
  CREATE INDEX IF NOT EXISTS idx_provider_structured_tools_capabilities_updated
    ON provider_structured_tools_capabilities(updated_at);
`

type CapabilityRow = { capability_json: string }

function identityArgs(identity: ProviderStructuredToolsStoredIdentity) {
  return [
    identity.provider,
    identity.endpointFingerprint,
    identity.model,
    identity.protocolProfile,
    identity.protocolVersion,
  ] as const
}

export class SqliteProviderStructuredToolsCapabilityStorageAdapter
implements ProviderStructuredToolsCapabilityStorageAdapter {
  private initialized = new WeakSet<object>()

  constructor(private readonly resolveDatabase: () => Database.Database = getDb) {}

  load(identity: ProviderStructuredToolsStoredIdentity) {
    const row = this.database().prepare(`
      SELECT capability_json
      FROM provider_structured_tools_capabilities
      WHERE provider = ? AND endpoint_fingerprint = ? AND model = ?
        AND protocol_profile = ? AND protocol_version = ?
    `).get(...identityArgs(identity)) as CapabilityRow | undefined
    return row?.capability_json ?? null
  }

  upsert(identity: ProviderStructuredToolsStoredIdentity, serialized: string, updatedAt: number) {
    this.database().prepare(`
      INSERT INTO provider_structured_tools_capabilities (
        provider, endpoint_fingerprint, model, protocol_profile, protocol_version,
        capability_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, endpoint_fingerprint, model, protocol_profile, protocol_version)
      DO UPDATE SET capability_json = excluded.capability_json, updated_at = excluded.updated_at
    `).run(...identityArgs(identity), serialized, updatedAt)
  }

  deleteIdentity(identity: ProviderStructuredToolsStoredIdentity) {
    this.database().prepare(`
      DELETE FROM provider_structured_tools_capabilities
      WHERE provider = ? AND endpoint_fingerprint = ? AND model = ?
        AND protocol_profile = ? AND protocol_version = ?
    `).run(...identityArgs(identity))
  }

  evictToBudget(
    maxTotalChars = PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_CHARS,
    maxEntries = PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_ENTRIES,
  ) {
    const db = this.database()
    const rows = db.prepare(`
      SELECT rowid AS rowId, LENGTH(capability_json) AS charLength
      FROM provider_structured_tools_capabilities
      ORDER BY updated_at DESC, rowid DESC
    `).all() as Array<{ rowId: number; charLength: number }>
    let keptChars = 0
    let keptEntries = 0
    const rowIdsToDelete: number[] = []
    for (const row of rows) {
      if (keptEntries < maxEntries && (keptChars + row.charLength <= maxTotalChars || keptEntries === 0)) {
        keptChars += row.charLength
        keptEntries += 1
      } else {
        rowIdsToDelete.push(row.rowId)
      }
    }
    if (rowIdsToDelete.length === 0) return
    const deleteStmt = db.prepare('DELETE FROM provider_structured_tools_capabilities WHERE rowid = ?')
    const tx = db.transaction((ids: readonly number[]) => {
      for (const id of ids) deleteStmt.run(id)
    })
    tx(rowIdsToDelete)
  }

  clear() {
    this.database().prepare('DELETE FROM provider_structured_tools_capabilities').run()
  }

  private database() {
    const database = this.resolveDatabase()
    if (!this.initialized.has(database as object)) {
      database.exec(TABLE_SQL)
      this.initialized.add(database as object)
    }
    return database
  }
}

function boundedInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined
}

function sameIdentity(
  left: ProviderStructuredToolsStoredIdentity,
  right: ProviderStructuredToolsStoredIdentity,
) {
  return left.provider === right.provider
    && left.model === right.model
    && left.endpointFingerprint === right.endpointFingerprint
    && left.protocolProfile === right.protocolProfile
    && left.protocolVersion === right.protocolVersion
    && left.key === right.key
}

function normalizeStoredEntry(
  value: unknown,
  expectedIdentity: ProviderStructuredToolsStoredIdentity,
): ProviderStructuredToolsCapabilityStoredEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION) return undefined
  if (!record.identity || typeof record.identity !== 'object' || Array.isArray(record.identity)) return undefined
  const rawIdentity = record.identity as Record<string, unknown>
  const identity: ProviderStructuredToolsStoredIdentity = {
    provider: typeof rawIdentity.provider === 'string' ? rawIdentity.provider : '',
    model: typeof rawIdentity.model === 'string' ? rawIdentity.model : '',
    endpointFingerprint: typeof rawIdentity.endpointFingerprint === 'string'
      ? rawIdentity.endpointFingerprint
      : '',
    protocolProfile: typeof rawIdentity.protocolProfile === 'string' ? rawIdentity.protocolProfile : '',
    protocolVersion: typeof rawIdentity.protocolVersion === 'string' ? rawIdentity.protocolVersion : '',
    key: typeof rawIdentity.key === 'string' ? rawIdentity.key : '',
  }
  if (!sameIdentity(identity, expectedIdentity)) return undefined
  const availability = record.availability
  if (
    availability !== 'available'
    && availability !== 'suspect'
    && availability !== 'unavailable'
    && availability !== 'probing'
  ) return undefined
  if (record.evidence !== undefined && !isProviderStructuredToolsEvidence(record.evidence)) return undefined
  const observedAt = boundedInteger(record.observedAt)
  if (observedAt === undefined) return undefined
  const optionalNumbers = ['reprobeAfter', 'probeToken', 'failureCount', 'firstFailureAt'] as const
  for (const field of optionalNumbers) {
    if (record[field] !== undefined && boundedInteger(record[field]) === undefined) return undefined
  }
  return {
    schemaVersion: PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_SCHEMA_VERSION,
    identity,
    availability,
    ...(isProviderStructuredToolsEvidence(record.evidence) ? { evidence: record.evidence } : {}),
    observedAt,
    ...(boundedInteger(record.reprobeAfter) !== undefined
      ? { reprobeAfter: boundedInteger(record.reprobeAfter) }
      : {}),
    ...(boundedInteger(record.probeToken) !== undefined
      ? { probeToken: boundedInteger(record.probeToken) }
      : {}),
    ...(boundedInteger(record.failureCount) !== undefined
      ? { failureCount: boundedInteger(record.failureCount) }
      : {}),
    ...(boundedInteger(record.firstFailureAt) !== undefined
      ? { firstFailureAt: boundedInteger(record.firstFailureAt) }
      : {}),
  }
}

export interface ProviderStructuredToolsCapabilityStoreOptions {
  maxTotalChars?: number
  maxEntries?: number
}

export class ProviderStructuredToolsCapabilityStore {
  private readonly trackedEntries = new Map<string, {
    identity: ProviderStructuredToolsStoredIdentity
    charLength: number
    updatedAt: number
  }>()

  private readonly maxTotalChars: number
  private readonly maxEntries: number

  constructor(
    private readonly adapter: ProviderStructuredToolsCapabilityStorageAdapter =
      new SqliteProviderStructuredToolsCapabilityStorageAdapter(),
    options: ProviderStructuredToolsCapabilityStoreOptions = {},
  ) {
    this.maxTotalChars = options.maxTotalChars ?? PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_CHARS
    this.maxEntries = options.maxEntries ?? PROVIDER_STRUCTURED_TOOLS_CAPABILITY_STORE_MAX_ENTRIES
  }

  load(identity: ProviderStructuredToolsStoredIdentity) {
    let serialized: string | null
    try {
      serialized = this.adapter.load(identity)
    } catch {
      return null
    }
    if (!serialized) return null
    if (serialized.length > this.maxTotalChars) {
      this.deleteCorrupt(identity)
      return null
    }
    try {
      const entry = normalizeStoredEntry(JSON.parse(serialized), identity)
      if (!entry) {
        this.deleteCorrupt(identity)
        return null
      }
      this.trackEntry(identity, serialized.length, entry.observedAt)
      return entry
    } catch {
      this.deleteCorrupt(identity)
      return null
    }
  }

  commit(entry: ProviderStructuredToolsCapabilityStoredEntry) {
    let serialized: string
    try {
      serialized = JSON.stringify(entry)
    } catch {
      return
    }
    if (serialized.length > this.maxTotalChars) {
      console.warn(
        '[ProviderStructuredToolsCapabilityStore] Skipping oversized capability cache entry:',
        entry.identity.provider,
        entry.identity.model,
      )
      return
    }
    try {
      this.adapter.upsert(entry.identity, serialized, entry.observedAt)
      this.trackEntry(entry.identity, serialized.length, entry.observedAt)
      this.evictTrackedToBudget()
      this.adapter.evictToBudget?.(this.maxTotalChars, this.maxEntries)
    } catch (error) {
      console.warn('[ProviderStructuredToolsCapabilityStore] Capability cache commit failed:', error)
    }
  }

  remove(identity: ProviderStructuredToolsStoredIdentity) {
    this.adapter.deleteIdentity(identity)
    this.trackedEntries.delete(identity.key)
  }

  clear() {
    this.trackedEntries.clear()
    try {
      this.adapter.clear()
    } catch {
      // Best-effort clear on auxiliary cache.
    }
  }

  private trackEntry(
    identity: ProviderStructuredToolsStoredIdentity,
    charLength: number,
    updatedAt: number,
  ) {
    this.trackedEntries.delete(identity.key)
    this.trackedEntries.set(identity.key, { identity, charLength, updatedAt })
  }

  private evictTrackedToBudget() {
    if (this.trackedEntries.size === 0) return
    const ordered = [...this.trackedEntries.entries()].sort(
      ([, left], [, right]) => right.updatedAt - left.updatedAt,
    )
    let keptChars = 0
    let keptEntries = 0
    for (const [key, item] of ordered) {
      if (keptEntries < this.maxEntries && (keptChars + item.charLength <= this.maxTotalChars || keptEntries === 0)) {
        keptChars += item.charLength
        keptEntries += 1
        continue
      }
      this.trackedEntries.delete(key)
      try {
        this.adapter.deleteIdentity(item.identity)
      } catch {
        // Ignore auxiliary eviction errors.
      }
    }
  }

  private deleteCorrupt(identity: ProviderStructuredToolsStoredIdentity) {
    this.trackedEntries.delete(identity.key)
    try {
      this.adapter.deleteIdentity(identity)
    } catch {
      // Corrupt bytes remain non-authoritative even if cleanup is unavailable.
    }
  }
}

let defaultStore: ProviderStructuredToolsCapabilityStore | undefined

export function getProviderStructuredToolsCapabilityStore() {
  defaultStore ??= new ProviderStructuredToolsCapabilityStore()
  return defaultStore
}

export function resetProviderStructuredToolsCapabilityStoreForTest() {
  defaultStore = undefined
}
