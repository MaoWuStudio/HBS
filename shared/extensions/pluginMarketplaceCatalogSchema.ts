// SPDX-License-Identifier: MPL-2.0

import { isControlledExternalMcpCommand } from '../assets/mcpStdioLaunch'
import { parseMcpRemoteAuthentication } from '../contracts/serviceConnections'
import {
  PLUGIN_MARKETPLACE_SHELF_IDS,
  type PluginMarketplaceAuthMode,
  type MarketplaceContractSummary,
} from './pluginMarketplaceFilters'
import type {
  PluginMarketplaceCapabilityTag,
  PluginMarketplaceCatalogEntry,
  PluginMarketplaceCategoryId,
  PluginMarketplaceCredentialSetup,
  PluginMarketplaceIncludedItem,
  PluginMarketplaceMcpHttpDeclaration,
  PluginMarketplaceMcpOverride,
  PluginMarketplaceSource,
  PluginMarketplaceToolHighlight,
} from './pluginMarketplaceCatalog'

export const PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION = 1 as const

export const DEFAULT_PLUGIN_MARKETPLACE_CATALOG_URL =
  'https://raw.githubusercontent.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace/catalog-dist/catalog.v1.json'

export interface PluginMarketplaceCatalogDocument {
  readonly schemaVersion: typeof PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION
  readonly generatedAt?: string
  readonly entries: readonly PluginMarketplaceCatalogEntry[]
}

export type PluginMarketplaceCatalogOrigin = 'bundled' | 'cache' | 'remote'

export interface PluginMarketplaceCatalogSnapshot {
  readonly sourceUrl: string
  readonly origin: PluginMarketplaceCatalogOrigin
  readonly updatedAt: number | null
  readonly lastCheckedAt: number | null
  readonly etag?: string
  readonly digest: string
  readonly entries: readonly PluginMarketplaceCatalogEntry[]
  readonly lastError?: string
}

export interface ParsedPluginMarketplaceCatalogDocument {
  readonly document: PluginMarketplaceCatalogDocument
  readonly skippedCount: number
  readonly warnings: readonly string[]
}

const VALID_CATEGORIES = new Set<string>(
  PLUGIN_MARKETPLACE_SHELF_IDS.filter(id => id !== 'featured'),
)
const VALID_CAPABILITIES = new Set<string>(['MCP', 'Skill', '工具', '应用', '主题', '皮肤', '语言包', '提示词', '渠道适配', '钩子'])
const VALID_AUTH_MODES = new Set<string>(['none', 'oauth', 'local-app', 'api-key'])
const PROTECTED_HTTP_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'host',
  'mcp-session-id',
  'proxy-authorization',
  'transfer-encoding',
])
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+$/iu
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u
const SAFE_COLOR_RE = /^(?:#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([^;{}\r\n]+\)|var\(--[a-z0-9-]+\))$/iu
const DISALLOWED_CATALOG_STDIO_SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wsl',
  'wsl.exe',
])
const MAX_CATALOG_ENTRIES = 2_000

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown, maxLength = 4_000): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || /\0/u.test(trimmed)) return undefined
  return trimmed
}

function safeHttpsUrl(value: unknown, options?: Readonly<{ allowHash?: boolean }>): string | undefined {
  const raw = nonEmptyString(value, 2_048)
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return undefined
    }
    if (!options?.allowHash && parsed.hash) {
      return undefined
    }
    return raw
  } catch {
    return undefined
  }
}

function safeRelativeSubdirectory(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/\/+$/u, '')
  if (!trimmed || trimmed.length > 512 || /[\0\\:?#]/u.test(trimmed)) return null
  const segments = trimmed.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null
  return trimmed
}

function safeGitRef(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256 || /[\0\s\\:?#~^[\]*]/u.test(trimmed)) return null
  const segments = trimmed.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null
  return trimmed
}

function parseHttpHeaders(
  raw: unknown,
): readonly { readonly key: string; readonly value: string }[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) return null
  const result: { readonly key: string; readonly value: string }[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) return null
    const key = nonEmptyString(item.key, 128)
    if (!key || !HEADER_NAME_RE.test(key) || PROTECTED_HTTP_HEADERS.has(key.toLowerCase())) {
      return null
    }
    if (typeof item.value !== 'string' || item.value.length > 2_048 || /[\r\n\0]/u.test(item.value)) {
      return null
    }
    result.push({ key, value: item.value })
  }
  return result
}

function parseMcpHttpDeclaration(raw: unknown): PluginMarketplaceMcpHttpDeclaration | null {
  if (!isPlainRecord(raw) || raw.kind !== 'mcp-http') return null
  const serverKey = nonEmptyString(raw.serverKey, 128)
  const name = nonEmptyString(raw.name, 256)
  const url = safeHttpsUrl(raw.url)
  if (!serverKey || !name || !url) return null
  const httpHeaders = parseHttpHeaders(raw.httpHeaders)
  if (httpHeaders === null) return null
  let authentication: PluginMarketplaceMcpHttpDeclaration['authentication']
  if (raw.authentication !== undefined) {
    try {
      authentication = parseMcpRemoteAuthentication(raw.authentication)
    } catch {
      return null
    }
  }
  return {
    kind: 'mcp-http',
    serverKey,
    name,
    url,
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(authentication ? { authentication } : {}),
  }
}

export function parseMarketplaceSource(raw: unknown): PluginMarketplaceSource | null {
  if (!isPlainRecord(raw)) return null
  if (raw.kind === 'github') {
    const repository = nonEmptyString(raw.repository, 256)
    if (!repository || !GITHUB_REPO_RE.test(repository)) return null
    const ref = safeGitRef(raw.ref)
    if (ref === null) return null
    const subdirectory = safeRelativeSubdirectory(raw.subdirectory)
    if (subdirectory === null) return null
    return {
      kind: 'github',
      repository,
      ...(ref ? { ref } : {}),
      ...(subdirectory ? { subdirectory } : {}),
    }
  }
  if (raw.kind === 'https' || raw.kind === 'zip') {
    if (raw.sha256 !== undefined && (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.sha256))) return null
    const url = safeHttpsUrl(raw.url)
    if (!url) return null
    const subdirectory = safeRelativeSubdirectory(raw.subdirectory)
    if (subdirectory === null) return null
    return {
      kind: 'https',
      url,
      ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
      ...(subdirectory ? { subdirectory } : {}),
    }
  }
  if (raw.kind === 'mcp-http') {
    return parseMcpHttpDeclaration(raw)
  }
  if (raw.kind === 'mcp-stdio') {
    const serverKey = nonEmptyString(raw.serverKey, 128)
    const name = nonEmptyString(raw.name, 256)
    const command = nonEmptyString(raw.command, 128)
    if (
      !serverKey
      || !name
      || !command
      || !/^[A-Za-z0-9._+-]+$/u.test(command)
      || !isControlledExternalMcpCommand(command)
      || DISALLOWED_CATALOG_STDIO_SHELLS.has(command.toLowerCase())
    ) {
      return null
    }
    if (!Array.isArray(raw.args) || raw.args.length > 64) return null
    const args: string[] = []
    for (const arg of raw.args) {
      if (typeof arg !== 'string' || arg.length > 1_024 || /[\0\r\n]/u.test(arg)) return null
      args.push(arg)
    }
    let env: Record<string, string> | undefined
    if (raw.env !== undefined) {
      if (!isPlainRecord(raw.env)) return null
      const entries = Object.entries(raw.env)
      if (entries.length > 32) return null
      env = {}
      for (const [k, v] of entries) {
        if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 2_048 || /[\0\r\n]/u.test(v)) {
          return null
        }
        env[k] = v
      }
    }
    return {
      kind: 'mcp-stdio',
      serverKey,
      name,
      command,
      args,
      ...(env ? { env } : {}),
    }
  }
  return null
}

function parseOptionalStringList(raw: unknown, maxItems: number, maxItemLen: number): readonly string[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) return null
  const out: string[] = []
  for (const item of raw) {
    const s = nonEmptyString(item, maxItemLen)
    if (!s) return null
    out.push(s)
  }
  return out
}

function parseIncludedItems(raw: unknown): readonly PluginMarketplaceIncludedItem[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) return null
  const out: PluginMarketplaceIncludedItem[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) return null
    const label = nonEmptyString(item.label, 256)
    const detail = nonEmptyString(item.detail, 2_000)
    if (!label || !detail) return null
    out.push({ label, detail })
  }
  return out
}

function parseHighlightedTools(raw: unknown): readonly PluginMarketplaceToolHighlight[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) return null
  const out: PluginMarketplaceToolHighlight[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) return null
    const name = nonEmptyString(item.name, 256)
    const summary = nonEmptyString(item.summary, 2_000)
    if (!name || !summary) return null
    const example = item.example === undefined ? undefined : nonEmptyString(item.example, 4_000)
    if (item.example !== undefined && !example) return null
    out.push({ name, summary, ...(example ? { example } : {}) })
  }
  return out
}

function parseCredentialSetup(raw: unknown): PluginMarketplaceCredentialSetup | undefined | null {
  if (raw === undefined) return undefined
  if (!isPlainRecord(raw)) return null
  const label = nonEmptyString(raw.label, 256)
  const url = safeHttpsUrl(raw.url, { allowHash: true })
  if (!label || !url) return null
  const hint = raw.hint === undefined ? undefined : nonEmptyString(raw.hint, 1_000)
  if (raw.hint !== undefined && !hint) return null
  return { label, url, ...(hint ? { hint } : {}) }
}

function parseMcpOverrides(raw: unknown): readonly PluginMarketplaceMcpOverride[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 16) return null
  const out: PluginMarketplaceMcpOverride[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) return null
    const url = safeHttpsUrl(item.url)
    if (!url) return null
    const serverKey = item.serverKey === undefined ? undefined : nonEmptyString(item.serverKey, 128)
    if (item.serverKey !== undefined && !serverKey) return null
    out.push({ ...(serverKey ? { serverKey } : {}), url })
  }
  return out
}

function parseCompanionMcp(raw: unknown): readonly PluginMarketplaceMcpHttpDeclaration[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 16) return null
  const out: PluginMarketplaceMcpHttpDeclaration[] = []
  for (const item of raw) {
    const parsed = parseMcpHttpDeclaration(item)
    if (!parsed) return null
    out.push(parsed)
  }
  return out
}

function discoveryWords(value: unknown) {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim() && !item.includes('\0'))
    ? [...new Set<string>(value.map(item => item.trim()))] : undefined
}

function contractHints(value: unknown): MarketplaceContractSummary[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: MarketplaceContractSummary[] = []
  for (const item of value as unknown[]) {
    if (!isPlainRecord(item)) continue
    const id = nonEmptyString(item.id), version = nonEmptyString(item.version)
    if (!id || !version) continue
    const fields = ['aliases', 'inputs', 'outputs', 'features', 'platforms', 'execution', 'authentication', 'dependencies']
    const lists = fields.filter(key => item[key] !== undefined).map(key => [key, discoveryWords(item[key])] as const)
    if (lists.every(([, words]) => words)) result.push({ id, version, ...Object.fromEntries(lists) })
  }
  return result.length ? result : undefined
}

function parseOptionalUpdatedAt(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = nonEmptyString(value, 64)
    if (!trimmed) return undefined
    const ms = Date.parse(trimmed)
    return Number.isFinite(ms) && ms > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const parsed = new Date(value)
    const ms = parsed.getTime()
    return Number.isFinite(ms) && ms > 0 ? parsed.toISOString() : undefined
  }
  return undefined
}

export function parsePluginMarketplaceCatalogEntry(raw: unknown): PluginMarketplaceCatalogEntry | null {
  if (!isPlainRecord(raw)) return null
  const id = nonEmptyString(raw.id, 128)
  const name = nonEmptyString(raw.name, 256)
  const summary = nonEmptyString(raw.summary, 2_000)
  const description = nonEmptyString(raw.description, 8_000)
  const category = typeof raw.category === 'string' && VALID_CATEGORIES.has(raw.category)
    ? (raw.category as PluginMarketplaceCategoryId)
    : undefined
  const authMode = typeof raw.authMode === 'string' && VALID_AUTH_MODES.has(raw.authMode)
    ? (raw.authMode as PluginMarketplaceAuthMode)
    : undefined
  const authBadge = nonEmptyString(raw.authBadge, 128)
  const author = nonEmptyString(raw.author, 256)
  const previewUrl = safeHttpsUrl(raw.previewUrl)
  if (raw.previewUrl !== undefined && !previewUrl) return null
  const homepageUrl = safeHttpsUrl(raw.homepageUrl, { allowHash: true })
  const repositoryUrl = safeHttpsUrl(raw.repositoryUrl, { allowHash: true })
  const source = parseMarketplaceSource(raw.source)
  if (!id || !name || !summary || !description || !category || !authMode || !authBadge || !author || !homepageUrl || !repositoryUrl || !source) {
    return null
  }
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || raw.capabilities.length > 8) {
    return null
  }
  const capabilities: PluginMarketplaceCapabilityTag[] = []
  for (const cap of raw.capabilities) {
    if (typeof cap !== 'string' || !VALID_CAPABILITIES.has(cap)) return null
    if (!capabilities.includes(cap as PluginMarketplaceCapabilityTag)) {
      capabilities.push(cap as PluginMarketplaceCapabilityTag)
    }
  }
  const packageIds = parseOptionalStringList(raw.packageIds, 16, 128)
  if (!packageIds || packageIds.length === 0) return null

  const iconGlyph = nonEmptyString(raw.iconGlyph, 64) ?? 'extension'
  const rawAccent = nonEmptyString(raw.iconAccent, 64)
  const iconAccent = rawAccent && SAFE_COLOR_RE.test(rawAccent) ? rawAccent : '#6366f1'
  const iconUrl = raw.iconUrl === undefined ? undefined : safeHttpsUrl(raw.iconUrl)
  if (raw.iconUrl !== undefined && !iconUrl) return null
  const iconDarkUrl = raw.iconDarkUrl === undefined ? undefined : safeHttpsUrl(raw.iconDarkUrl)
  if (raw.iconDarkUrl !== undefined && !iconDarkUrl) return null

  const featured = raw.featured === undefined ? undefined : typeof raw.featured === 'boolean' ? raw.featured : null
  if (featured === null) return null
  const prerequisiteNote = raw.prerequisiteNote === undefined ? undefined : nonEmptyString(raw.prerequisiteNote, 2_000)
  if (raw.prerequisiteNote !== undefined && !prerequisiteNote) return null
  const pluginName = raw.pluginName === undefined ? undefined : nonEmptyString(raw.pluginName, 128)
  if (raw.pluginName !== undefined && !pluginName) return null
  const credentialSetup = parseCredentialSetup(raw.credentialSetup)
  if (credentialSetup === null) return null
  const examplePrompts = parseOptionalStringList(raw.examplePrompts, 16, 512)
  if (examplePrompts === null) return null
  const includedItems = parseIncludedItems(raw.includedItems)
  if (includedItems === null) return null
  const highlightedTools = parseHighlightedTools(raw.highlightedTools)
  if (highlightedTools === null) return null
  const mcpOverrides = parseMcpOverrides(raw.mcpOverrides)
  if (mcpOverrides === null) return null
  const companionMcp = parseCompanionMcp(raw.companionMcp)
  if (companionMcp === null) return null
  const aliases = discoveryWords(raw.aliases)
  const contracts = contractHints(raw.contracts)
  const updatedAt = parseOptionalUpdatedAt(raw.updatedAt)

  return {
    id,
    name,
    summary,
    description,
    category,
    ...(featured !== undefined ? { featured } : {}),
    ...(typeof raw.hotRank === 'number' && Number.isSafeInteger(raw.hotRank) && raw.hotRank > 0 ? { hotRank: raw.hotRank } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(aliases?.length ? { aliases } : {}),
    ...(contracts ? { contracts } : {}),
    capabilities,
    authMode,
    authBadge,
    ...(prerequisiteNote ? { prerequisiteNote } : {}),
    ...(credentialSetup ? { credentialSetup } : {}),
    ...(examplePrompts ? { examplePrompts } : {}),
    ...(includedItems ? { includedItems } : {}),
    ...(highlightedTools ? { highlightedTools } : {}),
    author,
    homepageUrl,
    ...(previewUrl ? { previewUrl } : {}),
    repositoryUrl,
    source,
    ...(pluginName ? { pluginName } : {}),
    packageIds,
    ...(mcpOverrides ? { mcpOverrides } : {}),
    ...(companionMcp ? { companionMcp } : {}),
    iconGlyph,
    iconAccent,
    ...(iconUrl ? { iconUrl } : {}),
    ...(iconDarkUrl ? { iconDarkUrl } : {}),
  }
}

export function parsePluginMarketplaceCatalogDocument(
  raw: unknown,
): ParsedPluginMarketplaceCatalogDocument {
  if (!isPlainRecord(raw)) {
    throw new Error('Marketplace catalog payload must be a JSON object.')
  }
  if (raw.schemaVersion !== PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION) {
    throw new Error(`Unsupported marketplace catalog schemaVersion: ${String(raw.schemaVersion)}`)
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0 || raw.entries.length > MAX_CATALOG_ENTRIES) {
    throw new Error('Marketplace catalog entries must be a non-empty array.')
  }
  const generatedAt = raw.generatedAt === undefined ? undefined : nonEmptyString(raw.generatedAt, 64)
  const entries: PluginMarketplaceCatalogEntry[] = []
  const seenIds = new Set<string>()
  const warnings: string[] = []
  let skippedCount = 0

  for (let index = 0; index < raw.entries.length; index++) {
    const parsed = parsePluginMarketplaceCatalogEntry(raw.entries[index])
    if (!parsed) {
      skippedCount++
      warnings.push(`Skipped invalid marketplace catalog entry at index ${index}.`)
      continue
    }
    const key = parsed.id.toLowerCase()
    if (seenIds.has(key)) {
      skippedCount++
      warnings.push(`Skipped duplicate marketplace catalog entry "${parsed.id}".`)
      continue
    }
    seenIds.add(key)
    entries.push(parsed)
  }

  if (entries.length === 0) {
    throw new Error('Marketplace catalog contains no valid entries.')
  }

  return {
    document: {
      schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
      ...(generatedAt ? { generatedAt } : {}),
      entries,
    },
    skippedCount,
    warnings,
  }
}
