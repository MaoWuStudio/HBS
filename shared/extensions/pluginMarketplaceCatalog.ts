// SPDX-License-Identifier: MPL-2.0

import type { PluginPackageSource } from '../contracts/pluginManagement'
import { createLocalSearch, normalizeDiscoveryText } from '../tools/localDiscovery'
import type { DiscoveryRule } from './pluginDiscovery'
import type { McpRemoteAuthentication, ServiceConnectionSummary } from '../contracts/serviceConnections'
import type { InstalledExtension } from './extensionContracts'
import bundledCatalogDocument from './plugin-marketplace-catalog.json'
import { parsePluginMarketplaceCatalogDocument } from './pluginMarketplaceCatalogSchema'
import {
  PLUGIN_MARKETPLACE_SHELF_IDS,
  type PluginMarketplaceAuthMode,
  type MarketplaceContractSummary,
  type PluginMarketplaceCapabilityFilter,
  type PluginMarketplaceShelfId,
} from './pluginMarketplaceFilters'

export type { PluginMarketplaceShelfId } from './pluginMarketplaceFilters'
export type PluginMarketplaceCategoryId = Exclude<PluginMarketplaceShelfId, 'featured'>

export type PluginMarketplaceCapabilityTag = 'MCP' | 'Skill' | '工具' | '应用' | '主题' | '皮肤' | '语言包' | '提示词' | '渠道适配' | '钩子'

export interface PluginMarketplaceMcpOverride {
  /** Optional server key suffix match; when omitted, applies to HTTP MCP servers in the package. */
  readonly serverKey?: string
  readonly url: string
}

export interface PluginMarketplaceMcpHttpDeclaration {
  readonly kind: 'mcp-http'
  readonly serverKey: string
  readonly name: string
  readonly url: string
  readonly httpHeaders?: readonly { readonly key: string; readonly value: string }[]
  readonly authentication?: McpRemoteAuthentication
}

export interface PluginMarketplaceMcpStdioDeclaration {
  readonly kind: 'mcp-stdio'
  readonly serverKey: string
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export type PluginMarketplaceSource =
  | Exclude<PluginPackageSource, { kind: 'local' }>
  | PluginMarketplaceMcpHttpDeclaration
  | PluginMarketplaceMcpStdioDeclaration

export interface PluginMarketplaceIncludedItem {
  readonly label: string
  readonly detail: string
}

export interface PluginMarketplaceToolHighlight {
  readonly name: string
  readonly summary: string
  readonly example?: string
}

export interface PluginMarketplaceCredentialSetup {
  readonly label: string
  readonly url: string
  readonly hint?: string
}

export type PluginMarketplaceBrandGlyph =
  | 'context7'
  | 'deepwiki'
  | 'exa'
  | 'firecrawl'
  | 'figma'
  | 'github'
  | 'gitlab'
  | 'canva'
  | 'miro'
  | 'excalidraw'
  | 'webflow'
  | 'devtools'
  | 'playwright'
  | 'codegraph'
  | 'superpowers'
  | 'gemini'
  | 'openai'
  | 'microsoft'
  | 'huggingface'
  | 'modern-web'
  | 'android'
  | 'anthropic'
  | 'posthog'
  | 'vercel'
  | 'cloudflare'
  | 'supabase'
  | 'firebase'
  | 'netlify'
  | 'neon'
  | 'render'
  | 'stripe'
  | 'paypal'
  | 'sentry'
  | 'atlassian'
  | 'linear'
  | 'notion'
  | 'airtable'
  | 'zapier'
  | 'clickup'


export interface PluginMarketplaceCatalogEntry {
  readonly hotRank?: number
  readonly updatedAt?: string
  readonly aliases?: readonly string[]
  readonly contracts?: readonly MarketplaceContractSummary[]
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly description: string
  readonly category: PluginMarketplaceCategoryId
  readonly featured?: boolean
  readonly capabilities: readonly PluginMarketplaceCapabilityTag[]
  readonly authMode: PluginMarketplaceAuthMode
  readonly authBadge: string
  readonly prerequisiteNote?: string
  readonly credentialSetup?: PluginMarketplaceCredentialSetup
  readonly examplePrompts?: readonly string[]
  readonly includedItems?: readonly PluginMarketplaceIncludedItem[]
  readonly highlightedTools?: readonly PluginMarketplaceToolHighlight[]
  readonly author: string
  readonly previewUrl?: string
  readonly homepageUrl: string
  readonly repositoryUrl: string
  readonly source: PluginMarketplaceSource
  readonly pluginName?: string
  readonly packageIds: readonly string[]
  readonly mcpOverrides?: readonly PluginMarketplaceMcpOverride[]
  readonly companionMcp?: readonly PluginMarketplaceMcpHttpDeclaration[]
  readonly iconGlyph: PluginMarketplaceBrandGlyph | (string & {})
  readonly iconAccent: string
  readonly iconUrl?: string
  readonly iconDarkUrl?: string
}

const SHELF_LABELS = {
  'appearance-themes': { title: '外观与主题皮肤', titleEn: 'Themes & Appearance' },
  'workbench-apps': { title: '工作面与应用', titleEn: 'Workbench & Apps' },
  'prompts-personas': { title: '角色与提示词', titleEn: 'Personas & Prompts' },
  'channels-automation': { title: '渠道与自动化', titleEn: 'Providers & Automation' },
  featured: { title: '精选推荐', titleEn: 'Featured' },
  'coding-dev-tools': { title: '编程与开发者工具', titleEn: 'Coding & Developer Tools' },
  creative: { title: '创意', titleEn: 'Creative' },
  'cloud-hosting': { title: '云托管与部署', titleEn: 'Cloud Hosting & Deployment' },
  'productivity-collab': { title: '效率与协作', titleEn: 'Productivity & Collaboration' },
} satisfies Record<PluginMarketplaceShelfId, { title: string; titleEn: string }>

export const PLUGIN_MARKETPLACE_SHELVES: readonly Readonly<{
  id: PluginMarketplaceShelfId; title: string; titleEn: string
}>[] = PLUGIN_MARKETPLACE_SHELF_IDS.map(id => ({ id, ...SHELF_LABELS[id] }))

export function getCatalogEntriesForShelf(
  shelfId: PluginMarketplaceShelfId,
  catalog: readonly PluginMarketplaceCatalogEntry[] = PLUGIN_MARKETPLACE_CATALOG,
): readonly PluginMarketplaceCatalogEntry[] {
  if (shelfId === 'featured') {
    return catalog.filter(entry => entry.featured)
  }
  return catalog.filter(entry => entry.category === shelfId)
}

/**
 * Bundled offline fallback index of verified upstream plugins and standard MCP declarations.
 * Loaded from `plugin-marketplace-catalog.json` (the same schema fetched by the remote catalog
 * auto-sync service) so bundled offline data and remote updates share a single source of truth.
 */
export const PLUGIN_MARKETPLACE_CATALOG: readonly PluginMarketplaceCatalogEntry[] =
  parsePluginMarketplaceCatalogDocument(bundledCatalogDocument).document.entries

function normalizeRepo(repo: string): string {
  return repo.trim().replace(/^https?:\/\/github\.com\//iu, '').replace(/\.git$/iu, '').replace(/\/+$/u, '').toLowerCase()
}

function normalizeSubdir(sub?: string): string {
  return (sub ?? '').trim().replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+|\/+$/gu, '').toLowerCase()
}

export function normalizeMarketplaceEndpoint(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/u, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`
  } catch {
    return trimmed.replace(/\/+$/u, '').toLowerCase()
  }
}

export function findCatalogEntryById(
  catalogId: string,
  catalog: readonly PluginMarketplaceCatalogEntry[] = PLUGIN_MARKETPLACE_CATALOG,
): PluginMarketplaceCatalogEntry | undefined {
  return catalog.find(entry => entry.id === catalogId)
}

export function findInstalledForCatalogEntry(
  entry: PluginMarketplaceCatalogEntry,
  installed: readonly InstalledExtension[],
): InstalledExtension | undefined {
  const targetPkgIds = new Set(entry.packageIds.map(id => id.toLowerCase()))
  const targetRepo = entry.source.kind === 'github' ? normalizeRepo(entry.source.repository) : undefined
  const targetSub = entry.source.kind === 'github' ? normalizeSubdir(entry.source.subdirectory) : ''

  return installed.find(ext => {
    if (targetPkgIds.has(ext.packageId.toLowerCase())) return true
    const src = (ext.pluginOrigin ?? ext.skillOrigin)?.source
    if (src?.kind === 'github' && targetRepo && normalizeRepo(src.repository) === targetRepo) {
      const extSub = normalizeSubdir(src.subdirectory)
      if (!targetSub || !extSub || extSub === targetSub) return true
    }
    return false
  })
}

export function findCatalogEntryForInstalled(
  ext: InstalledExtension,
  catalog: readonly PluginMarketplaceCatalogEntry[] = PLUGIN_MARKETPLACE_CATALOG,
): PluginMarketplaceCatalogEntry | undefined {
  return catalog.find(entry => findInstalledForCatalogEntry(entry, [ext])?.id === ext.id)
}

function matchStandaloneHttpConnection<T extends Pick<ServiceConnectionSummary, 'source' | 'transport' | 'url' | 'installationId'>>(
  targetUrl: string,
  connections: readonly T[],
): T | undefined {
  const normalizedTarget = normalizeMarketplaceEndpoint(targetUrl)
  if (!normalizedTarget) return undefined
  return connections.find(
    conn =>
      conn.source === 'profile' && !conn.installationId
      && (conn.transport === 'http' || (!conn.transport && Boolean(conn.url)))
      && normalizeMarketplaceEndpoint(conn.url) === normalizedTarget,
  )
}

export function findConnectionForCatalogEntry<T extends Pick<ServiceConnectionSummary, 'source' | 'transport' | 'url' | 'installationId'>>(
  entry: Pick<PluginMarketplaceCatalogEntry, 'source'>,
  connections: readonly T[],
): T | undefined {
  if (entry.source.kind !== 'mcp-http') return undefined
  return matchStandaloneHttpConnection(entry.source.url, connections)
}

export function findCompanionConnectionsForCatalogEntry<T extends Pick<ServiceConnectionSummary, 'source' | 'transport' | 'url' | 'installationId'>>(
  entry: PluginMarketplaceCatalogEntry | undefined,
  connections: readonly T[],
): T[] {
  if (!entry?.companionMcp?.length) return []
  const matched: T[] = []
  for (const decl of entry.companionMcp) {
    const conn = matchStandaloneHttpConnection(decl.url, connections)
    if (conn && !matched.includes(conn)) matched.push(conn)
  }
  return matched
}

export function findCatalogEntryForConnection(
  connection: Pick<ServiceConnectionSummary, 'source' | 'transport' | 'url' | 'installationId'>,
  catalog: readonly PluginMarketplaceCatalogEntry[] = PLUGIN_MARKETPLACE_CATALOG,
): PluginMarketplaceCatalogEntry | undefined {
  if (connection.installationId) return undefined
  return catalog.find(
    entry =>
      findConnectionForCatalogEntry(entry, [connection]) !== undefined
      || findCompanionConnectionsForCatalogEntry(entry, [connection]).length > 0,
  )
}

const CAPABILITY_TAG_BY_FILTER: Readonly<Record<PluginMarketplaceCapabilityFilter, PluginMarketplaceCapabilityTag>> = {
  mcp: 'MCP',
  skill: 'Skill',
  tool: '工具',
  app: '应用',
  theme: '主题',
  language: '语言包',
  prompt: '提示词',
  provider: '渠道适配',
  hook: '钩子',
}

export function catalogEntryHasMcp(
  entry: Pick<PluginMarketplaceCatalogEntry, 'capabilities' | 'source' | 'companionMcp'>,
): boolean {
  return (
    entry.capabilities.includes('MCP')
    || entry.source.kind === 'mcp-http'
    || entry.source.kind === 'mcp-stdio'
    || Boolean(entry.companionMcp?.length)
  )
}

export function catalogEntryMatchesCapability(
  entry: Pick<PluginMarketplaceCatalogEntry, 'capabilities'>,
  filter: PluginMarketplaceCapabilityFilter,
): boolean {
  const capabilityTag = CAPABILITY_TAG_BY_FILTER[filter]
  return entry.capabilities.includes(capabilityTag) || (capabilityTag === '主题' && entry.capabilities.includes('皮肤'))
}

export function parseCatalogEntryUpdatedAtMs(updatedAt: string | undefined): number | undefined {
  if (typeof updatedAt !== 'string') return undefined
  const trimmed = updatedAt.trim()
  if (!trimmed) return undefined
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

const rankCatalogEntries = createLocalSearch<PluginMarketplaceCatalogEntry>(entry => {
  const sourceText =
    entry.source.kind === 'github'
      ? `${entry.source.repository} ${entry.source.subdirectory ?? ''} ${entry.pluginName ?? ''}`
      : entry.source.kind === 'mcp-http'
        ? `${entry.source.name} ${entry.source.url}`
        : entry.source.kind === 'mcp-stdio'
          ? `${entry.source.name} ${entry.source.command} ${entry.source.args.join(' ')}`
          : entry.source.url
  const shelf = PLUGIN_MARKETPLACE_SHELVES.find(item => item.id === entry.category)
  const extras = [
    entry.description,
    entry.author,
    entry.category,
    shelf?.title ?? '',
    shelf?.titleEn ?? '',
    entry.capabilities.join(' '),
    entry.authMode,
    entry.authBadge,
    entry.prerequisiteNote ?? '',
    sourceText,
    ...(entry.includedItems ?? []).map(item => `${item.label} ${item.detail}`),
    ...(entry.highlightedTools ?? []).map(item => `${item.name} ${item.summary} ${item.example ?? ''}`),
    ...(entry.examplePrompts ?? []),
  ]
  const repoOwner = entry.source.kind === 'github' ? entry.source.repository.split('/')[0]?.trim() : undefined
  const hints = entry.contracts ?? []
  return {
    id: entry.id, name: entry.name, summary: entry.summary,
    aliases: [
      ...entry.aliases ?? [],
      entry.author,
      ...(repoOwner ? [repoOwner] : []),
      ...hints.flatMap(contract => [contract.id, ...contract.aliases ?? []]),
    ],
    body: [...extras, ...hints.flatMap(contract => Object.values(contract).flat())].join(' '),
  }
}, { rejectWeakMatches: true })

export interface SearchPluginMarketplaceOptions {
  readonly queries?: readonly string[]
  readonly rules?: readonly DiscoveryRule[]
  readonly shelf?: PluginMarketplaceShelfId
  readonly capability?: PluginMarketplaceCapabilityFilter
  readonly limit?: number
  readonly catalog?: readonly PluginMarketplaceCatalogEntry[]
}

export function searchPluginMarketplaceCatalog(
  options: SearchPluginMarketplaceOptions = {},
): {
  readonly total: number
  readonly matched: number
  readonly entries: readonly PluginMarketplaceCatalogEntry[]
} {
  const catalog = options.catalog ?? PLUGIN_MARKETPLACE_CATALOG
  const filtered = catalog.filter(entry => {
    if (options.shelf) {
      const inShelf = options.shelf === 'featured' ? Boolean(entry.featured) : entry.category === options.shelf
      if (!inShelf) return false
    }
    if (options.capability && !catalogEntryMatchesCapability(entry, options.capability)) return false
    return true
  })

  const queries = (options.queries ?? [])
    .map(q => q.trim())
    .filter(Boolean)

  let ranked = queries.length ? rankCatalogEntries(filtered, queries) : filtered
  if (queries.length && options.rules?.length) {
    const normalized = queries.map(normalizeDiscoveryText)
    const named = ranked.filter(entry => [entry.id, entry.name].some(value => normalized.includes(normalizeDiscoveryText(value))))
    const aliases = new Set(options.rules.filter(rule => rule.aliases.some(alias => normalized.some(query => query.includes(normalizeDiscoveryText(alias)))))
      .map(rule => rule.id))
    ranked = [...new Set([...named, ...filtered.filter(entry => aliases.has(entry.id)), ...ranked])]
  }

  const defaultLimit = queries.length === 0 ? ranked.length : 12
  const rawLimit = options.limit ?? defaultLimit
  const effectiveLimit = Math.max(1, Math.min(ranked.length || 1, Math.trunc(rawLimit)))
  return {
    total: catalog.length,
    matched: ranked.length,
    entries: ranked.slice(0, effectiveLimit),
  }
}
