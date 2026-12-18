// SPDX-License-Identifier: MPL-2.0
import type { HbsCapabilityProvider as Provider } from '@hongbaoshu/frontend-api/plugin'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { getDb, onDatabaseClosing, resolveDatabasePath } from '../persistence/database/app-database'
import { parseCapabilityProvider } from './capability-contract'

export interface Grant {
  caller: string
  option: string
  revision: string
  nonce: string
  automatic: boolean
  local: boolean
  suspended?: boolean
}
export interface Draft {
  provider?: Provider
  previous?: Provider
  source?: string
  base?: Provider
  rollbackBase?: Provider
}
export interface Evidence {
  revision: string
  target: string
  tool: string
  checked: number
  shape?: { core: string; fields: string[] }
  previousTool?: string
  verified?: number
  observed?: number
  reason?: string
}
export interface Delivery {
  owner: string
  installationId: string
  providerId?: string
  targetId: string
  attempt: string
  submittedWrite?: boolean
  status: 'running' | 'ready' | 'cancelled' | 'failed' | 'unknown' | 'delivered'
  binding: string
  fingerprint: string
  value?: unknown
  reason?: string
}
interface Rows {
  grant: Grant
  draft: Draft
  evidence: Evidence
  delivery: Delivery
}

class CapabilityStore {
  revision = 0
  private readonly operations = new Map<string, Set<AbortController>>()
  closing = false
  constructor(readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS plugin_capability_state (
      kind TEXT NOT NULL, id TEXT NOT NULL, document TEXT NOT NULL, PRIMARY KEY(kind,id)
    )`)
    // A previous process cannot confirm whether an external command was accepted.
    for (const [id, d] of this.all('delivery'))
      if (d.status === 'running')
        this.put('delivery', id, { ...d, status: 'unknown', reason: 'completion_unknown', value: undefined })
    onDatabaseClosing(db, () => {
      this.closing = true
      for (const operations of this.operations.values()) for (const controller of operations) controller.abort()
      this.operations.clear()
    })
  }
  track(binding: string, controller: AbortController) {
    const active = this.operations.get(binding) ?? new Set<AbortController>()
    active.add(controller)
    this.operations.set(binding, active)
    return () => {
      active.delete(controller)
      if (!active.size && this.operations.get(binding) === active) this.operations.delete(binding)
    }
  }
  claim(id: string, delivery: Delivery) {
    // Do not overwrite unknown or malformed receipts: they may represent an accepted write.
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO plugin_capability_state VALUES ('delivery',?,?)")
        .run(id, JSON.stringify(delivery)).changes === 1
    )
  }
  private withdraw(grant: Grant, erase: boolean) {
    for (const controller of this.operations.get(grant.nonce) ?? []) controller.abort()
    for (const [id, row] of this.all('delivery')) if (row.binding === grant.nonce) this.put('delivery', id, undefined)
    if (!erase || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='background_runs'").get()) return
    // Explicit revocation releases the grant's private inputs and results, even
    // when a disabled consumer cannot be queried through the live registry.
    const identity = grantIdentity(grant)
    const match = "CASE WHEN json_valid(state) THEN json_extract(state,'$.publicGrant') END = ?"
    this.db
      .prepare('DELETE FROM background_media WHERE run IN (SELECT id FROM background_runs WHERE ' + match + ')')
      .run(identity)
    this.db.prepare('DELETE FROM background_runs WHERE ' + match).run(identity)
    this.db.prepare('DELETE FROM background_sources WHERE ' + match).run(identity)
  }
  private read<K extends keyof Rows>(kind: K, json: unknown): Rows[K] | undefined {
    if (typeof json !== 'string') return
    try {
      const value: unknown = JSON.parse(json)
      if (!isJsonObject(value)) return
      if (
        kind === 'delivery' &&
        (!['owner', 'installationId', 'targetId', 'attempt', 'binding', 'fingerprint'].every(
          (k) => typeof value[k] === 'string' && !!value[k],
        ) ||
          typeof value.status !== 'string' ||
          !['running', 'ready', 'delivered', 'cancelled', 'failed', 'unknown'].includes(value.status) ||
          (value.status === 'ready' && !Object.hasOwn(value, 'value')) ||
          (value.status !== 'ready' && value.value !== undefined) ||
          (value.reason !== undefined && typeof value.reason !== 'string'))
      )
        return
      if (kind === 'draft')
        for (const p of [value.provider, value.previous, value.base, value.rollbackBase]) if (p) parseCapabilityProvider(p)
      if (
        kind === 'grant' &&
        (!['caller', 'option', 'revision', 'nonce'].every((k) => typeof value[k] === 'string') ||
          typeof value.local !== 'boolean' ||
          typeof value.automatic !== 'boolean')
      )
        return
      return value as unknown as Rows[K]
    } catch {
      return
    }
  }
  all<K extends keyof Rows>(kind: K): [string, Rows[K]][] {
    const rows = this.db.prepare('SELECT id,document FROM plugin_capability_state WHERE kind=?').all(kind) as {
      id: string
      document: string
    }[]
    return rows.flatMap(({ id, document }) => {
      const v = this.read(kind, document)
      return v ? [[id, v] as [string, Rows[K]]] : []
    })
  }
  get<K extends keyof Rows>(kind: K, id: string) {
    return this.read(
      kind,
      this.db.prepare('SELECT document FROM plugin_capability_state WHERE kind=? AND id=?').pluck().get(kind, id),
    )
  }
  put<K extends keyof Rows>(kind: K, id: string, value: Rows[K] | undefined) {
    if (kind !== 'delivery') this.revision++
    if (kind === 'grant') {
      const old = this.get('grant', id)
      const next = value as Grant | undefined
      if (old && (!next || old.nonce !== next.nonce || (!old.suspended && next.suspended))) {
        this.db.transaction(() => {
          this.write(kind, id, value)
          this.withdraw(old, !next || (!!next.suspended && next.nonce !== old.nonce))
        })()
        return
      }
    }
    this.write(kind, id, value)
  }
  private write<K extends keyof Rows>(kind: K, id: string, value: Rows[K] | undefined) {
    if (!value) this.db.prepare('DELETE FROM plugin_capability_state WHERE kind=? AND id=?').run(kind, id)
    else
      this.db.prepare('INSERT OR REPLACE INTO plugin_capability_state VALUES (?,?,?)').run(kind, id, JSON.stringify(value))
  }
}
export function grantIdentity(grant: Grant) {
  return createHash('sha256')
    .update(JSON.stringify([grant.nonce, grant.caller, grant.revision]))
    .digest('hex')
}

function capabilityData(installationId: string, clear: boolean) {
  if (
    !existsSync(resolveDatabasePath()) ||
    !getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='plugin_capability_state'").get()
  )
    return false
  const store = capabilityStore()
  const ownerPrefix = JSON.stringify([installationId]).slice(0, -1) + ','
  const providerPrefix = installationId + '/'
  const grants = store.all('grant').filter(([id]) => id.startsWith(ownerPrefix))
  const evidence = store.all('evidence').filter(([id]) => id.startsWith(providerPrefix))
  const deliveries = store
    .all('delivery')
    .filter(
      ([, r]) => r.installationId === installationId || r.providerId === installationId || r.targetId === installationId,
    )
  if (clear)
    store.db.transaction(() => {
      for (const [key] of grants) store.put('grant', key, undefined)
      for (const [key] of evidence) store.put('evidence', key, undefined)
      for (const [key] of deliveries) store.put('delivery', key, undefined)
    })()
  return !!(grants.length || evidence.length || deliveries.length)
}

export const capabilityStorage = {
  hasData: (id: string) => capabilityData(id, false),
  clear: (id: string) => capabilityData(id, true),
}
let current: CapabilityStore | undefined
export function capabilityStore() {
  const db = getDb()
  if (current?.db !== db) current = new CapabilityStore(db)
  return current
}

/** Resolve edits against their base, including nested projections. Lists other than aliases are atomic. */
export function mergeProvider(base: Provider, local: Provider, next: Provider) {
  const conflicts: string[] = []
  function merge(a: unknown, b: unknown, c: unknown, path: string): unknown {
    if (isDeepStrictEqual(b, a)) return c
    if (isDeepStrictEqual(c, a) || isDeepStrictEqual(b, c)) return b
    if (path === 'aliases') {
      const before = base.aliases ?? [],
        user = local.aliases ?? []
      return [
        ...new Set([
          ...(next.aliases ?? []).filter((v) => !before.includes(v) || user.includes(v)),
          ...user.filter((v) => !before.includes(v)),
        ]),
      ]
    }
    if (isJsonObject(a) && isJsonObject(b) && isJsonObject(c)) {
      return Object.fromEntries(
        [...new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(c)])].flatMap((k) => {
          const val = merge(a[k], b[k], c[k], path ? path + '.' + k : k)
          return val === undefined ? [] : [[k, val]]
        }),
      )
    }
    conflicts.push(path)
    return b
  }
  const result = merge(base, local, next, '')
  try {
    return { provider: parseCapabilityProvider(result), conflicts }
  } catch {
    return { provider: local, conflicts: [...conflicts, 'contract'] }
  }
}
