// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { DiscoveryRule } from '@shared/extensions/pluginDiscovery'
import {
  searchPluginMarketplaceCatalog,
  type PluginMarketplaceCatalogEntry,
} from '@shared/extensions/pluginMarketplaceCatalog'
import type { ProjectedMcpConnection } from './PluginDetailDialog'

export interface ParsedPluginSearchQuery {
  readonly raw: string
  readonly freeText: string
  readonly normalizedFreeText: string
  readonly freeTokens: readonly string[]
  readonly authors: readonly string[]
  readonly repos: readonly string[]
  readonly sources: readonly string[]
  readonly tools: readonly string[]
  readonly highlightTerms: readonly string[]
  readonly hasStructuredFilters: boolean
  readonly hasQuery: boolean
}

export interface TieredMarketplaceResults {
  readonly primary: readonly PluginMarketplaceCatalogEntry[]
  readonly related: readonly PluginMarketplaceCatalogEntry[]
  readonly all: readonly PluginMarketplaceCatalogEntry[]
}

export interface SearchCaptionLabels {
  readonly tool: string
  readonly source: string
  readonly alias: string
}

function norm(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function distinctContributorLabel(name: string, author?: string): string | undefined {
  const trimmedAuthor = author?.trim()
  if (!trimmedAuthor) return undefined
  if (norm(trimmedAuthor) === norm(name)) return undefined
  return trimmedAuthor
}

function catalogRepoInfo(entry: PluginMarketplaceCatalogEntry): { repo?: string; owner?: string } {
  if (entry.source.kind !== 'github') return {}
  const repo = entry.source.repository.trim()
  const owner = repo.split('/')[0]?.trim()
  return { repo, owner }
}

function installedRepoInfo(item: InstalledExtension): { repo?: string; owner?: string } {
  const src = (item.pluginOrigin ?? item.skillOrigin)?.source
  if (src?.kind !== 'github') return {}
  const repo = src.repository.trim()
  const owner = repo.split('/')[0]?.trim()
  return { repo, owner }
}

export function installedDistinctContributor(
  item: InstalledExtension,
  catalogMatch?: PluginMarketplaceCatalogEntry,
): string | undefined {
  const fromCatalog = distinctContributorLabel(item.name, catalogMatch?.author)
  if (fromCatalog) return fromCatalog
  const { owner } = installedRepoInfo(item)
  return distinctContributorLabel(item.name, owner)
}

export function parsePluginSearchQuery(raw: string): ParsedPluginSearchQuery {
  const trimmed = raw.normalize('NFKC').trim()
  if (!trimmed) {
    return {
      raw,
      freeText: '',
      normalizedFreeText: '',
      freeTokens: [],
      authors: [],
      repos: [],
      sources: [],
      tools: [],
      highlightTerms: [],
      hasStructuredFilters: false,
      hasQuery: false,
    }
  }
  const authors: string[] = []
  const repos: string[] = []
  const sources: string[] = []
  const tools: string[] = []
  const freeParts: string[] = []

  for (const part of trimmed.split(/\s+/u)) {
    if (!part) continue
    if (part.startsWith('@') && part.length > 1) {
      authors.push(norm(part.slice(1)))
      continue
    }
    const colon = part.match(/^([a-zA-Z\u4e00-\u9fff-]+)[:：](.+)$/u)
    if (colon) {
      const key = norm(colon[1]!)
      const val = norm(colon[2]!)
      if (!val) continue
      if (key === 'author' || key === 'by' || key === '作者' || key === '开发者') {
        authors.push(val)
        continue
      }
      if (key === 'repo' || key === '仓库') {
        repos.push(val)
        continue
      }
      if (key === 'source' || key === '来源') {
        sources.push(val)
        continue
      }
      if (key === 'tool' || key === '工具') {
        tools.push(val)
        continue
      }
    }
    freeParts.push(part)
  }

  const freeText = freeParts.join(' ').trim()
  const normalizedFreeText = norm(freeText)
  const freeTokens = [...new Set(freeParts.map(norm).filter(Boolean))]
  const rawHighlight = [
    ...(normalizedFreeText ? [normalizedFreeText] : []),
    ...freeTokens,
    ...authors,
    ...repos,
    ...tools,
  ].filter(Boolean)
  const highlightTerms = [...new Set(rawHighlight)].sort((a, b) => b.length - a.length)
  const hasStructuredFilters = authors.length > 0 || repos.length > 0 || sources.length > 0 || tools.length > 0

  return {
    raw,
    freeText,
    normalizedFreeText,
    freeTokens,
    authors,
    repos,
    sources,
    tools,
    highlightTerms,
    hasStructuredFilters,
    hasQuery: Boolean(normalizedFreeText || hasStructuredFilters),
  }
}

function matchesSourceToken(
  token: string,
  kinds: Readonly<{ github?: boolean; mcpHttp?: boolean; mcpStdio?: boolean; https?: boolean; local?: boolean; builtin?: boolean }>,
): boolean {
  if (token === 'github') return Boolean(kinds.github)
  if (token === 'mcp-http' || token === 'remote' || token === 'cloud' || token === 'http' || token === '云端') {
    return Boolean(kinds.mcpHttp)
  }
  if (token === 'mcp-stdio' || token === 'stdio' || token === 'local-mcp') {
    return Boolean(kinds.mcpStdio)
  }
  if (token === 'https') return Boolean(kinds.https)
  if (token === 'local' || token === '本地') return Boolean(kinds.local || kinds.mcpStdio)
  if (token === 'builtin' || token === 'built-in' || token === 'hbs' || token === 'official' || token === '内置' || token === '官方') {
    return Boolean(kinds.builtin)
  }
  return false
}

function catalogMatchesStructured(entry: PluginMarketplaceCatalogEntry, parsed: ParsedPluginSearchQuery): boolean {
  const { repo, owner } = catalogRepoInfo(entry)
  if (parsed.authors.length > 0) {
    const authorHaystack = norm([entry.author, owner ?? ''].join(' '))
    if (!parsed.authors.every(token => authorHaystack.includes(token))) return false
  }
  if (parsed.repos.length > 0) {
    const repoHaystack = norm([repo ?? '', entry.repositoryUrl, entry.homepageUrl].join(' '))
    if (!parsed.repos.every(token => repoHaystack.includes(token))) return false
  }
  if (parsed.sources.length > 0) {
    const kinds = {
      github: entry.source.kind === 'github',
      mcpHttp: entry.source.kind === 'mcp-http' || Boolean(entry.companionMcp?.length),
      mcpStdio: entry.source.kind === 'mcp-stdio',
      https: entry.source.kind === 'https',
    }
    if (!parsed.sources.every(token => matchesSourceToken(token, kinds))) return false
  }
  if (parsed.tools.length > 0) {
    const toolHaystack = norm(
      (entry.highlightedTools ?? []).map(item => `${item.name} ${item.summary}`).join(' '),
    )
    if (!parsed.tools.every(token => toolHaystack.includes(token))) return false
  }
  return true
}

function primaryMatchRank(entry: PluginMarketplaceCatalogEntry, parsed: ParsedPluginSearchQuery): number {
  const query = parsed.normalizedFreeText
  const tokens = parsed.freeTokens
  if (!query || tokens.length === 0) return 1
  const name = norm(entry.name)
  const id = norm(entry.id)
  const author = norm(entry.author)
  const { owner } = catalogRepoInfo(entry)
  const ownerNorm = owner ? norm(owner) : ''
  const aliases = (entry.aliases ?? []).map(norm)

  if (name === query || id === query) return 6
  if (name.startsWith(query) || id.startsWith(query)) return 5
  if (tokens.every(token => name.includes(token) || id.includes(token))) return 4
  if (author === query || (ownerNorm && ownerNorm === query) || aliases.includes(query)) return 3
  if (
    author.startsWith(query)
    || (ownerNorm && ownerNorm.startsWith(query))
    || aliases.some(alias => alias.startsWith(query))
    || tokens.every(token => author.includes(token) || (ownerNorm && ownerNorm.includes(token)))
  ) {
    return 2
  }
  const identityPool = [name, id, author, ownerNorm].filter(Boolean)
  if (tokens.every(token => identityPool.some(field => field.includes(token)))) return 1
  return 0
}

function relatedMatchRank(
  entry: PluginMarketplaceCatalogEntry,
  parsed: ParsedPluginSearchQuery,
  uiText: (key: string) => string,
): number {
  const query = parsed.normalizedFreeText
  const tokens = parsed.freeTokens
  const summary = norm(uiText(entry.summary))
  if (summary.includes(query) || (tokens.length > 0 && tokens.every(token => summary.includes(token)))) return 2
  const toolNames = (entry.highlightedTools ?? []).map(item => norm(item.name))
  if (toolNames.some(name => name.includes(query))) return 1
  return 0
}

export function searchAndTierCatalog(
  entries: readonly PluginMarketplaceCatalogEntry[],
  parsed: ParsedPluginSearchQuery,
  rules: readonly DiscoveryRule[],
  uiText: (key: string) => string,
): TieredMarketplaceResults {
  if (!parsed.hasQuery) {
    return { primary: entries, related: [], all: entries }
  }

  const prefiltered = parsed.hasStructuredFilters
    ? entries.filter(entry => catalogMatchesStructured(entry, parsed))
    : entries

  if (!parsed.normalizedFreeText) {
    return { primary: prefiltered, related: [], all: prefiltered }
  }

  const ranked = searchPluginMarketplaceCatalog({
    queries: [parsed.freeText],
    catalog: prefiltered,
    limit: prefiltered.length || 1,
    rules,
  })
  const seen = new Set(ranked.entries)
  const extra = prefiltered.filter(entry => {
    if (seen.has(entry)) return false
    const { repo } = catalogRepoInfo(entry)
    return [
      entry.author,
      repo ?? '',
      entry.summary,
      entry.description,
      ...entry.capabilities,
      ...(entry.highlightedTools ?? []).map(item => `${item.name} ${item.summary}`),
    ].some(part => norm(uiText(part)).includes(parsed.normalizedFreeText))
  })
  const combined = [...ranked.entries, ...extra]

  const primaryScored: { entry: PluginMarketplaceCatalogEntry; rank: number; order: number }[] = []
  const relatedScored: { entry: PluginMarketplaceCatalogEntry; rank: number; order: number }[] = []
  combined.forEach((entry, order) => {
    const pRank = primaryMatchRank(entry, parsed)
    if (pRank > 0) {
      primaryScored.push({ entry, rank: pRank, order })
    } else {
      relatedScored.push({ entry, rank: relatedMatchRank(entry, parsed, uiText), order })
    }
  })

  primaryScored.sort((a, b) => b.rank - a.rank || a.order - b.order)
  relatedScored.sort((a, b) => b.rank - a.rank || a.order - b.order)

  const primary = primaryScored.map(item => item.entry)
  const related = relatedScored.map(item => item.entry)
  return { primary, related, all: [...primary, ...related] }
}

export function matchesInstalledExtensionQuery(
  item: InstalledExtension,
  catalogMatch: PluginMarketplaceCatalogEntry | undefined,
  parsed: ParsedPluginSearchQuery,
): boolean {
  if (!parsed.hasQuery) return true
  const isBuiltin = Boolean(item.bundledPackage || item.packageId.toLowerCase().startsWith('hbs.'))
  const { repo, owner } = installedRepoInfo(item)
  const catalogRepo = catalogMatch ? catalogRepoInfo(catalogMatch) : {}
  const effectiveRepo = repo ?? catalogRepo.repo ?? ''
  const effectiveOwner = owner ?? catalogRepo.owner ?? ''
  const effectiveAuthor = catalogMatch?.author ?? ''

  if (parsed.authors.length > 0) {
    const authorHaystack = norm([
      effectiveAuthor,
      effectiveOwner,
      isBuiltin ? 'hbs hongbaoshu official builtin built-in 内置 官方' : '',
    ].join(' '))
    if (!parsed.authors.every(token => authorHaystack.includes(token))) return false
  }
  if (parsed.repos.length > 0) {
    const repoHaystack = norm([effectiveRepo, catalogMatch?.repositoryUrl ?? '', item.packageId].join(' '))
    if (!parsed.repos.every(token => repoHaystack.includes(token))) return false
  }
  if (parsed.sources.length > 0) {
    const kinds = {
      github: item.source === 'github' || Boolean(effectiveRepo),
      https: item.source === 'https',
      local: item.source === 'local',
      builtin: isBuiltin,
      mcpHttp: Boolean(catalogMatch && (catalogMatch.source.kind === 'mcp-http' || catalogMatch.companionMcp?.length)),
      mcpStdio: Boolean(catalogMatch && catalogMatch.source.kind === 'mcp-stdio'),
    }
    if (!parsed.sources.every(token => matchesSourceToken(token, kinds))) return false
  }
  if (parsed.tools.length > 0) {
    const toolHaystack = norm([
      ...(item.contributes.tools ?? []).map(tool => `${tool.id} ${tool.capability ?? ''}`),
      ...(catalogMatch?.highlightedTools ?? []).map(tool => `${tool.name} ${tool.summary}`),
    ].join(' '))
    if (!parsed.tools.every(token => toolHaystack.includes(token))) return false
  }

  if (!parsed.normalizedFreeText) return true

  const i18nExtra = item.i18n
    ? Object.values(item.i18n)
        .flatMap(bundle => [bundle.displayName ?? '', bundle.description ?? ''])
        .join(' ')
    : ''
  const haystack = norm([
    item.name,
    item.packageId,
    item.description ?? '',
    i18nExtra,
    effectiveAuthor,
    effectiveRepo,
    ...(catalogMatch?.aliases ?? []),
    ...(item.contributes.tools ?? []).map(tool => tool.id),
    isBuiltin ? 'hbs 内置 官方' : '',
  ].join(' '))
  return parsed.freeTokens.every(token => haystack.includes(token))
}

export function matchesStandaloneMcpQuery(
  conn: ProjectedMcpConnection,
  catalogMatch: PluginMarketplaceCatalogEntry | undefined,
  parsed: ParsedPluginSearchQuery,
): boolean {
  if (!parsed.hasQuery) return true
  const catalogRepo = catalogMatch ? catalogRepoInfo(catalogMatch) : {}
  if (parsed.authors.length > 0) {
    const authorHaystack = norm([catalogMatch?.author ?? '', catalogRepo.owner ?? ''].join(' '))
    if (!parsed.authors.every(token => authorHaystack.includes(token))) return false
  }
  if (parsed.repos.length > 0) {
    const repoHaystack = norm([catalogRepo.repo ?? '', catalogMatch?.repositoryUrl ?? '', conn.url].join(' '))
    if (!parsed.repos.every(token => repoHaystack.includes(token))) return false
  }
  if (parsed.sources.length > 0) {
    const kinds = {
      mcpHttp: conn.transport !== 'stdio',
      mcpStdio: conn.transport === 'stdio',
      local: conn.transport === 'stdio',
    }
    if (!parsed.sources.every(token => matchesSourceToken(token, kinds))) return false
  }
  if (parsed.tools.length > 0) {
    const toolHaystack = norm((catalogMatch?.highlightedTools ?? []).map(t => `${t.name} ${t.summary}`).join(' '))
    if (!parsed.tools.every(token => toolHaystack.includes(token))) return false
  }
  if (!parsed.normalizedFreeText) return true

  const haystack = norm([
    conn.name,
    conn.url,
    catalogMatch?.author ?? '',
    catalogMatch?.summary ?? '',
    ...(catalogMatch?.aliases ?? []),
  ].join(' '))
  return parsed.freeTokens.every(token => haystack.includes(token))
}

function findFirstMatchIndex(content: string, terms: readonly string[]): number {
  if (!content || terms.length === 0) return -1
  const lower = content.normalize('NFKC').toLowerCase()
  let best = -1
  for (const term of terms) {
    if (!term) continue
    const idx = lower.indexOf(term)
    if (idx !== -1 && (best === -1 || idx < best)) best = idx
  }
  return best
}

export function excerptAroundMatch(
  content: string,
  terms: readonly string[],
  leadThreshold = 34,
  leadContext = 18,
): string {
  const idx = findFirstMatchIndex(content, terms)
  if (idx <= leadThreshold) return content
  let start = Math.max(0, idx - leadContext)
  if (start > 0) {
    const boundary = content.slice(start, idx).search(/[\s,，。.;；/·|-]/u)
    if (boundary > 0 && boundary < leadContext - 4) {
      start += boundary + 1
    }
  }
  const sliced = content.slice(start).trimStart()
  return start > 0 ? `…${sliced}` : sliced
}

export function renderHighlightedText(content: string, terms: readonly string[]): ReactNode {
  if (!content || terms.length === 0) return content
  const valid = terms.filter(Boolean)
  if (valid.length === 0) return content
  const pattern = new RegExp(`(${valid.map(escapeRegExp).join('|')})`, 'giu')
  const parts = content.split(pattern)
  if (parts.length <= 1) return content
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="hbs-plugins-highlight">{part}</mark>
    ) : (
      part
    ),
  )
}

export function resolveCatalogCardDescription(
  entry: PluginMarketplaceCatalogEntry,
  highlightTerms: readonly string[],
  uiText: (key: string) => string,
  labels: SearchCaptionLabels,
): ReactNode {
  const summaryText = uiText(entry.summary)
  if (highlightTerms.length === 0) return summaryText

  const summaryHit = findFirstMatchIndex(summaryText, highlightTerms) !== -1
  if (summaryHit) {
    return renderHighlightedText(excerptAroundMatch(summaryText, highlightTerms), highlightTerms)
  }

  const distinctAuthor = distinctContributorLabel(entry.name, entry.author)
  const visibleHeaderHit =
    findFirstMatchIndex(entry.name, highlightTerms) !== -1
    || (distinctAuthor ? findFirstMatchIndex(distinctAuthor, highlightTerms) !== -1 : false)
  if (visibleHeaderHit) {
    return summaryText
  }

  // Hidden-field match reason回显 so the user always sees why a card matched.
  for (const tool of entry.highlightedTools ?? []) {
    if (findFirstMatchIndex(tool.name, highlightTerms) !== -1) {
      return (
        <>
          <span className="hbs-plugins-match-tag">{labels.tool}</span>
          {renderHighlightedText(tool.name, highlightTerms)}
        </>
      )
    }
    const toolSummary = uiText(tool.summary)
    if (findFirstMatchIndex(toolSummary, highlightTerms) !== -1) {
      return (
        <>
          <span className="hbs-plugins-match-tag">{labels.tool}</span>
          {tool.name} · {renderHighlightedText(excerptAroundMatch(toolSummary, highlightTerms), highlightTerms)}
        </>
      )
    }
  }

  const { repo } = catalogRepoInfo(entry)
  const sourceCandidates = [
    repo,
    entry.author,
    ...entry.packageIds,
    entry.source.kind === 'mcp-http' ? entry.source.url : undefined,
  ].filter((item): item is string => Boolean(item))
  for (const candidate of sourceCandidates) {
    if (findFirstMatchIndex(candidate, highlightTerms) !== -1) {
      return (
        <>
          <span className="hbs-plugins-match-tag">{labels.source}</span>
          {renderHighlightedText(excerptAroundMatch(candidate, highlightTerms), highlightTerms)}
        </>
      )
    }
  }

  for (const alias of entry.aliases ?? []) {
    if (findFirstMatchIndex(alias, highlightTerms) !== -1) {
      return (
        <>
          <span className="hbs-plugins-match-tag">{labels.alias}</span>
          {renderHighlightedText(alias, highlightTerms)}
        </>
      )
    }
  }

  for (const item of entry.includedItems ?? []) {
    const detail = uiText(item.detail)
    const itemLabel = uiText(item.label)
    if (findFirstMatchIndex(detail, highlightTerms) !== -1 || findFirstMatchIndex(itemLabel, highlightTerms) !== -1) {
      return (
        <>
          <span className="hbs-plugins-match-tag">{renderHighlightedText(itemLabel, highlightTerms)}</span>
          {renderHighlightedText(excerptAroundMatch(detail, highlightTerms), highlightTerms)}
        </>
      )
    }
  }

  const descText = uiText(entry.description)
  if (findFirstMatchIndex(descText, highlightTerms) !== -1) {
    return renderHighlightedText(excerptAroundMatch(descText, highlightTerms), highlightTerms)
  }

  for (const prompt of entry.examplePrompts ?? []) {
    const localized = uiText(prompt)
    if (findFirstMatchIndex(localized, highlightTerms) !== -1) {
      return renderHighlightedText(excerptAroundMatch(localized, highlightTerms), highlightTerms)
    }
  }

  return summaryText
}
