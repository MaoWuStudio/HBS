// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { PluginPackageOrigin } from '@shared/contracts/pluginManagement'
import type { PluginMarketplaceCatalogEntry, PluginMarketplaceSource } from '@shared/extensions/pluginMarketplaceCatalog'
import { parseMarketplaceSource } from '@shared/extensions/pluginMarketplaceCatalogSchema'

interface Rule {
  id: string
  target: string
  action: 'HOLD' | 'SUSPEND' | 'REVOKE' | 'BLOCK'
  revoked: boolean
  source: PluginMarketplaceSource
  packageIds: string[]
}
interface Ledger { serial: number; rules: Rule[]; digest: string }
interface PackageIdentity {
  packageId: string
  origin?: PluginPackageOrigin
  sourceDirectory?: string
  mcp?: unknown
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!record(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function parseLedger(value: unknown): Ledger {
  if (!record(value) || value.schemaVersion !== 1 || typeof value.serial !== 'number'
    || !Number.isSafeInteger(value.serial) || !Array.isArray(value.rules) || !Array.isArray(value.processed)
    || value.serial !== value.processed.length || new Set(value.processed).size !== value.serial
    || value.processed.some(item => typeof item !== 'string' || !/^(issue|manual)-[1-9]\d*$/u.test(item))) {
    throw new Error('Invalid marketplace moderation history')
  }
  const seen = new Set<string>()
  const rules: Rule[] = []
  for (const raw of value.rules) {
    if (!record(raw)) throw new Error('Invalid moderation item')
    const { id, target, packageIds, revoked, action } = raw
    const source = parseMarketplaceSource(raw.source)
    if (!source || (source.kind === 'github' && !/^[a-f0-9]{40}$/iu.test(source.ref ?? ''))
      || (source.kind === 'https' && !source.sha256) || typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}$/u.test(id)
      || seen.has(id) || !Array.isArray(packageIds) || !packageIds.length || packageIds.some(key => typeof key !== 'string' || !key)
      || (action !== 'REVOKE' && action !== 'BLOCK' && action !== 'SUSPEND' && action !== 'HOLD')
      || typeof revoked !== 'boolean' || (action === 'REVOKE' && !revoked) || (action === 'HOLD' && revoked)
      || !value.processed.includes(raw.receipt) || typeof target !== 'string' || target !== digest([id, packageIds, raw.source])) {
      throw new Error('Invalid marketplace moderation target')
    }
    seen.add(id)
    rules.push({ id, target, packageIds, action, revoked, source })
  }
  return { serial: value.serial, rules, digest: digest(value) }
}

function sameOrigin(source: PluginMarketplaceSource, origin: PluginPackageOrigin, exact: boolean): boolean {
  const installed = origin.source
  if (source.kind === 'github' && installed.kind === 'github') {
    return source.repository.toLowerCase() === installed.repository.toLowerCase()
      && (source.subdirectory ?? '') === (installed.subdirectory ?? '')
      && (!exact || source.ref?.toLowerCase() === (origin.resolvedRevision ?? installed.ref)?.toLowerCase())
  }
  if (source.kind === 'https' && installed.kind === 'https') {
    return source.url === installed.url && (source.subdirectory ?? '') === (installed.subdirectory ?? '')
      && (!exact || source.sha256 === installed.sha256 || origin.resolvedRevision === 'sha256:' + source.sha256)
  }
  return false
}

// The trusted source is fixed by the Host. No marketplace entry, Issue or alternate
// catalog may provide a moderation URL or request deletion of a local package.
export class MarketplaceModeration {
  private ledger?: Ledger
  private cachePath?: string
  private storage?: string
  private read?: () => Promise<unknown>
  private changed?: () => Promise<void>
  private persisted?: string
  private pending?: Promise<void>
  private timer?: ReturnType<typeof setInterval>

  configure(storage: string, read: () => Promise<unknown>, changed: () => Promise<void>): void {
    if (storage !== this.storage) {
      this.ledger = undefined
      this.persisted = undefined
    }
    this.storage = storage
    this.cachePath = path.join(storage, '.config', 'marketplace-revocations.v1.json')
    this.read = read
    this.changed = changed
    if (existsSync(this.cachePath)) {
      try {
        const stored = parseLedger(JSON.parse(readFileSync(this.cachePath, 'utf8')))
        if (!this.ledger || stored.serial > this.ledger.serial) this.ledger = stored
        this.persisted = stored.digest
      } catch { console.warn('[marketplace] Cannot read cached moderation history') }
    }
  }

  get active(): boolean { return Boolean(this.ledger?.rules.length) }

  visible(entries: readonly PluginMarketplaceCatalogEntry[]): readonly PluginMarketplaceCatalogEntry[] {
    if (!this.ledger?.rules.length) return entries
    return entries.filter(entry => !this.ledger?.rules.some(rule => {
      if (entry.id === rule.id) return rule.action !== 'HOLD'
      if (rule.action !== 'BLOCK') return false
      const { source } = entry
      if (source.kind === 'github' && rule.source.kind === 'github') return source.repository.toLowerCase() === rule.source.repository.toLowerCase()
      if (source.kind === 'mcp-stdio' && rule.source.kind === 'mcp-stdio') return source.serverKey === rule.source.serverKey
      return 'url' in source && 'url' in rule.source && source.kind === rule.source.kind && source.url === rule.source.url
    }))
  }

  http(url: string, installed: boolean): boolean {
    return Boolean(this.ledger?.rules.some(rule => (installed ? rule.revoked : rule.action !== 'HOLD')
      && rule.source.kind === 'mcp-http' && new URL(rule.source.url).href === new URL(url).href))
  }

  get hasRevokedHttp(): boolean {
    return Boolean(this.ledger?.rules.some(rule => rule.revoked && rule.source.kind === 'mcp-http'))
  }

  blocked(pkg: PackageIdentity, installed: boolean): boolean {
    return Boolean(this.ledger?.rules.some(rule => {
      if (installed && !rule.revoked) return false
      if (!rule.packageIds.some(key => key.toLowerCase() === pkg.packageId.toLowerCase())) return false
      const source = rule.source
      if (source.kind === 'mcp-stdio') {
        if (!this.storage || !pkg.sourceDirectory
          || path.resolve(pkg.sourceDirectory) !== path.join(this.storage, 'catalog-mcp', rule.id)) return false
        const declarations = record(pkg.mcp) ? pkg.mcp.declarations : undefined
        const declaration = record(declarations) ? declarations[source.serverKey] : undefined
        const args = record(declaration) && Array.isArray(declaration.args) ? declaration.args : []
        const actual = rule.id === 'chrome-devtools-mcp' ? args.slice(0, source.args.length) : args
        const same = record(declaration) && declaration.command === source.command
          && digest(actual) === digest(source.args) && digest(declaration.env ?? {}) === digest(source.env ?? {})
        return installed ? same : rule.action === 'HOLD' ? !same : true
      }
      if (pkg.origin?.catalogId === rule.id && pkg.origin.source.kind === 'github' && source.kind === 'github'
        && source.repository.toLowerCase() === pkg.origin.source.repository.toLowerCase()) {
        const same = source.ref?.toLowerCase() === (pkg.origin.resolvedRevision ?? pkg.origin.source.ref)?.toLowerCase()
        return installed ? same : rule.action === 'HOLD' ? !same : true
      }
      if (!pkg.origin || !sameOrigin(source, pkg.origin, false)) return false
      const same = sameOrigin(source, pkg.origin, true)
      return installed ? same : rule.action === 'HOLD' ? !same : true
    }))
  }

  start(): void {
    if (this.timer || !this.read) return
    void this.refresh()
    this.timer = setInterval(() => { void this.refresh() }, 20 * 60 * 1000)
    this.timer.unref?.()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  async wake(): Promise<void> {
    if (this.timer) await this.refresh()
  }

  async refresh(): Promise<void> {
    if (this.pending) return this.pending
    if (!this.read || !this.cachePath) return
    const read = this.read, cache = this.cachePath
    this.pending = (async () => {
      let updated = false
      try {
        const raw = await read()
        if (cache !== this.cachePath) return
        const next = parseLedger(raw)
        if (!this.ledger || next.serial > this.ledger.serial) {
          this.ledger = next
          updated = true
        }
        if (next.digest === this.ledger.digest && (next.digest !== this.persisted || !existsSync(cache))) {
          mkdirSync(path.dirname(cache), { recursive: true })
          const temporary = cache + '.' + randomUUID()
          try {
            writeFileSync(temporary, JSON.stringify(raw), { flag: 'wx', mode: 0o600, flush: true })
            renameSync(temporary, cache)
            this.persisted = next.digest
          } finally { rmSync(temporary, { force: true }) }
        }
      } catch {
        // Offline, private before launch, incomplete or invalid: never clear the last good decisions.
        console.warn('[marketplace] Moderation refresh unavailable. Retaining the local decisions.')
      }
      if (updated || this.active) {
        try { await this.changed?.() } catch { console.warn('[marketplace] Pending moderation changes will be retried') }
      }
    })().finally(() => { this.pending = undefined })
    return this.pending
  }
}

export const marketplaceModeration = new MarketplaceModeration()
