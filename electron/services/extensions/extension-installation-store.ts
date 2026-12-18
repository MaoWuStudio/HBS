// SPDX-License-Identifier: MPL-2.0
import { lstatSync, promises as fs, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { parsePluginPackageOrigin, type PluginPackageOrigin } from '@shared/contracts/pluginManagement'
import { parseSkillPackageOrigin, type SkillPackageOrigin } from '@shared/contracts/skillManagement'
import type { ExtensionDiagnostic, ExtensionUpdatePolicy, InstalledExtension } from '@shared/extensions/extensionContracts'
import { ExtensionOperationError, isExtensionRecord, parseStoredExtensionManifest as parseExtensionManifest } from './extension-manifest'
import {
  isMissingExtensionFile, readExtensionJson, readExtensionJsonSync, requireExtensionStorageDocument, writeExtensionJson,
} from './extension-files'

export const INSTALLATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export interface StoredInstallation extends Record<string, unknown> {
  id: string
  installed: boolean
  enabled: boolean
  installedAt: string
  /** Recovery detail for an interrupted uninstall; not a second user setting. */
  enabledBeforeUninstall?: boolean
  manifest: unknown
  bundledCapabilities: InstalledExtension['bundledCapabilities']
  manifestFormat?: 'agent-plugin' | 'hbs-v1'
  /** Version of retained package contribution projections. */
  surfaceProjectionVersion?: number
  /** Host-issued command grants, independent of the package manifest and plugin settings/state. */
  trustedCommandHooks?: unknown
  sourceDirectory?: string
  skillOrigin?: SkillPackageOrigin
  pluginOrigin?: PluginPackageOrigin
  sourceManifest?: unknown
  sourceManifestDigest?: string
  contentDigest?: string
  lineage?: string
  executionDigest?: string
  compatiblePredecessor?: { generation: number; contentDigest: string }
  generation?: number
  /** Set only when an existing Host-runtime installation is migrated, never from package metadata. */
  legacyBrowserProfile?: boolean
  /** Set only when installed/updated through Host-owned bundled workbench reconciliation. */
  bundledPackageId?: string
  /** User-controlled local source directory watch mode (non-bundled local plugins only). */
  devAutoReload?: boolean
  /** User-controlled update strategy (default 'manual'). */
  updatePolicy?: ExtensionUpdatePolicy
  diagnostics?: ExtensionDiagnostic[]
  mcp?: unknown
}

const quarantinedInstallations = Symbol('quarantinedInstallations')
type QuarantinedInstallation = { index: number; raw: unknown; id?: string; packageId?: string }
export interface InstallationRegistry extends Record<string, unknown> {
  schemaVersion: 1
  installations: StoredInstallation[]
  /** Uninstall intent is independent of retained settings/content and prevents bundled resurrection. */
  uninstalledPackageIds?: unknown
  /** Confirmed choices made while the legacy choice collection is unreadable. */
  confirmedUninstalledPackageIds?: unknown
  [quarantinedInstallations]?: readonly QuarantinedInstallation[]
}

const INSTALLATION_FIELDS = new Set(['id', 'installed', 'enabled', 'installedAt', 'enabledBeforeUninstall', 'manifest', 'bundledCapabilities',
  'manifestFormat', 'surfaceProjectionVersion', 'sourceDirectory', 'skillOrigin', 'pluginOrigin', 'sourceManifest', 'sourceManifestDigest', 'contentDigest', 'generation',
  'legacyBrowserProfile', 'bundledPackageId', 'devAutoReload', 'updatePolicy', 'diagnostics', 'mcp', 'trustedCommandHooks',
  'lineage', 'executionDigest', 'compatiblePredecessor'])

function parseRegistry(value: unknown): InstallationRegistry {
  const document = requireExtensionStorageDocument(value, 'Extension installation registry')
  if (!Array.isArray(document.installations)) throw new ExtensionOperationError('storage_invalid', 'Extension installation records are invalid.')
  const idClaims = new Map<string, number>(), packageClaims = new Map<string, number>()
  const claims = document.installations.map((raw: unknown, index: number): QuarantinedInstallation => {
    const entry = isExtensionRecord(raw) ? raw : {}
    const candidate = typeof entry.id === 'string' ? entry.id.toLowerCase() : ''
    const id = INSTALLATION_ID.test(candidate) ? candidate : undefined
    const packageId = isExtensionRecord(entry.manifest) && typeof entry.manifest.id === 'string' && entry.manifest.id.trim() ? entry.manifest.id : undefined
    if (id) idClaims.set(id, (idClaims.get(id) ?? 0) + 1)
    if (packageId) packageClaims.set(packageId, (packageClaims.get(packageId) ?? 0) + 1)
    return { index, raw, id, packageId }
  })
  const installations: StoredInstallation[] = [], quarantined: QuarantinedInstallation[] = []
  for (const claim of claims) {
    if (claim.id && idClaims.get(claim.id) === 1 && claim.packageId && packageClaims.get(claim.packageId) === 1) {
      try { installations.push(readInstallation(claim.raw)); continue } catch { /* Preserve the unverified record. */ }
    }
    quarantined.push(claim)
  }
  return { ...document, schemaVersion: 1, installations, [quarantinedInstallations]: quarantined }
}

export function readUninstallChoices(registry: InstallationRegistry) {
  const sources = [registry.uninstalledPackageIds, registry.confirmedUninstalledPackageIds]
  const packageIds = new Set<string>()
  for (const source of sources) {
    if (!Array.isArray(source)) continue
    for (const row of source) {
      // A damaged row claiming a package still prevents automatic reinstallation
      // of that exact package. Rows with no identifiable owner stay in storage.
      for (const id of isExtensionRecord(row) ? [row.packageId, row.id] : [row]) {
        if (typeof id === 'string' && id.trim()) packageIds.add(id)
      }
    }
  }
  for (const entry of registry.installations) {
    const packageId = parseExtensionManifest(entry.manifest).id
    if (entry.installed && entry.enabledBeforeUninstall === undefined) packageIds.delete(packageId)
    else packageIds.add(packageId)
  }
  return { packageIds, complete: sources.every(source => source === undefined || Array.isArray(source)) }
}

export function recordUninstallChoice(registry: InstallationRegistry, packageId: string): InstallationRegistry {
  const field = registry.uninstalledPackageIds === undefined || Array.isArray(registry.uninstalledPackageIds)
    ? 'uninstalledPackageIds' : 'confirmedUninstalledPackageIds'
  const existing = registry[field]
  const rows = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing]
  return rows.includes(packageId) ? registry : { ...registry, [field]: [...rows, packageId] }
}

function readInstallation(entry: unknown): StoredInstallation {
  if (
    !isExtensionRecord(entry)
    || typeof entry.id !== 'string' || !INSTALLATION_ID.test(entry.id)
    || typeof entry.installed !== 'boolean' || typeof entry.enabled !== 'boolean'
    || typeof entry.installedAt !== 'string'
    || entry.enabledBeforeUninstall !== undefined && typeof entry.enabledBeforeUninstall !== 'boolean'
    || entry.manifestFormat !== undefined && entry.manifestFormat !== 'agent-plugin' && entry.manifestFormat !== 'hbs-v1'
    || entry.sourceDirectory !== undefined && typeof entry.sourceDirectory !== 'string'
    || entry.devAutoReload !== undefined && typeof entry.devAutoReload !== 'boolean'
    || entry.updatePolicy !== undefined && !['manual', 'auto-compatible', 'pinned'].includes(String(entry.updatePolicy))
    || entry.contentDigest !== undefined && typeof entry.contentDigest !== 'string'
    || entry.lineage !== undefined && (typeof entry.lineage !== 'string' || !entry.lineage)
    || entry.executionDigest !== undefined && (typeof entry.executionDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.executionDigest))
    || entry.compatiblePredecessor !== undefined && (!isExtensionRecord(entry.compatiblePredecessor)
      || !Number.isSafeInteger(entry.compatiblePredecessor.generation) || typeof entry.compatiblePredecessor.contentDigest !== 'string')
    || entry.generation !== undefined && (!Number.isSafeInteger(entry.generation) || Number(entry.generation) < 1)
    || entry.diagnostics !== undefined && (!Array.isArray(entry.diagnostics) || entry.diagnostics.some(item => !isExtensionRecord(item)
      || !['warning', 'error'].includes(String(item.severity)) || !['component', 'code', 'message'].every(key => typeof item[key] === 'string')))
    || !isExtensionRecord(entry.bundledCapabilities)
    || typeof entry.bundledCapabilities.skills !== 'boolean'
    || typeof entry.bundledCapabilities.mcp !== 'boolean'
  ) throw new ExtensionOperationError('storage_invalid', 'Extension installation record is invalid. Existing data has been retained.')
  if (entry.skillOrigin !== undefined) parseSkillPackageOrigin(entry.skillOrigin)
  if (entry.pluginOrigin !== undefined) parsePluginPackageOrigin(entry.pluginOrigin)
  parseExtensionManifest(entry.manifest)
  return entry as StoredInstallation
}

function registryDocument(registry: InstallationRegistry) {
  const installations: unknown[] = [...registry.installations]
  const { [quarantinedInstallations]: quarantined = [], ...stored } = registry
  for (const { index, raw } of quarantined) installations.splice(index, 0, raw)
  return { ...stored, installations }
}

export function recoveryOwnerUnverified(registry: InstallationRegistry, id: string): boolean {
  const quarantined = registry[quarantinedInstallations] ?? []
  // An orphaned journal is not proof of uninstall when a retained record has no readable identity.
  return quarantined.some(row => row.id === id)
    || !registry.installations.some(row => row.id === id) && quarantined.some(row => row.id === undefined)
}

export function hasUnknownInstallationData(record: StoredInstallation): boolean {
  return Object.keys(record).some(key => !INSTALLATION_FIELDS.has(key))
}

export function quarantinedInstallationCount(registry: InstallationRegistry): number {
  return registry[quarantinedInstallations]?.length ?? 0
}

export function assertInstallationIdentityAvailable(registry: InstallationRegistry, packageId: string, updateId?: string): void {
  if (registry[quarantinedInstallations]?.some(row => row.packageId === packageId || updateId !== undefined && row.id === updateId)) {
    throw new ExtensionOperationError('storage_invalid', 'A retained installation claims this package identity. Its content and data have been retained.')
  }
}

const filename = 'registry.json'

/** Sync runtime lookups and async lifecycle operations share a single disk snapshot. */
export class ExtensionInstallationStore {
  private readonly filePath: string
  private cached?: { stats: BigIntStats; registry: InstallationRegistry }

  constructor(private readonly root: string) {
    this.filePath = path.join(root, filename)
  }

  private lookup(stats: BigIntStats): InstallationRegistry | undefined {
    const previous = this.cached?.stats
    if (previous && previous.dev === stats.dev && previous.ino === stats.ino && previous.size === stats.size
      && previous.mtimeNs === stats.mtimeNs && previous.ctimeNs === stats.ctimeNs) return this.cached?.registry
    return undefined
  }

  private remember(stats: BigIntStats, document: unknown): InstallationRegistry {
    const registry = parseRegistry(document)
    this.cached = { stats, registry }
    return registry
  }

  private readFailure(error: unknown): InstallationRegistry {
    this.cached = undefined
    if (isMissingExtensionFile(error)) return { schemaVersion: 1, installations: [] }
    throw error
  }

  async read(): Promise<InstallationRegistry> {
    try {
      const stats = await fs.lstat(this.filePath, { bigint: true })
      return this.lookup(stats) ?? this.remember(stats, await readExtensionJson(this.root, filename))
    } catch (error) {
      return this.readFailure(error)
    }
  }

  readSync(): InstallationRegistry {
    try {
      const stats = lstatSync(this.filePath, { bigint: true })
      return this.lookup(stats) ?? this.remember(stats, readExtensionJsonSync(this.root, filename))
    } catch (error) {
      return this.readFailure(error)
    }
  }

  async write(registry: InstallationRegistry, assertCurrent?: () => void): Promise<void> {
    await writeExtensionJson(this.root, filename, registryDocument(registry), assertCurrent)
    // A later stat might already refer to another writer's replacement.
    this.cached = undefined
  }
}
