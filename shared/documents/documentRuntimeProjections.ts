// SPDX-License-Identifier: MPL-2.0
import type {
  DocumentIndexGovernanceContextStatus,
  DocumentIndexGovernanceNodeViewModel,
  DocumentIndexGovernanceViewModel,
} from './documentIndexGovernanceViewModel'
import type { DocumentLinkSource } from './documentLinks'
import {
  getMarkdownDocumentFieldString,
  getMarkdownDocumentFieldStringList,
  parseMarkdownDocumentFrontmatter,
  resolveMarkdownDocumentSummary,
  resolveMarkdownDocumentTitle,
} from './markdownDocumentFacts'

export type DocumentRuntimeProjectionKind = 'document-card' | 'children-list'

export interface DocumentRuntimeProjectionSourceRef {
  sourcePath: string
  sourceType: 'markdown' | 'text'
  selector: 'document' | 'children'
  contentHash?: string
  lastModifiedAt?: number | null
  lastRefreshedAt?: string
  renderer: 'runtime'
  materialized: false
}

export interface DocumentRuntimeProjectionCard {
  kind: 'document-card'
  id: string
  path: string
  title: string
  summary: string
  status?: string
  keywords: string[]
  sourceRef: DocumentRuntimeProjectionSourceRef
  projectionPath?: string
  physicalPath: string
  contextStatus: DocumentIndexGovernanceContextStatus
  indexReason?: string
}

export interface DocumentRuntimeChildrenListProjection {
  kind: 'children-list'
  id: string
  sourcePath: string
  title: string
  items: DocumentRuntimeProjectionCard[]
  sourceRef: DocumentRuntimeProjectionSourceRef
  generatedAt?: string
}

export interface DocumentRuntimeChildIndexItem {
  id: string
  path: string
  title: string
  projectionPath: string
  excerpt: string
  childCount: number
}

export interface DocumentRuntimeProjectionBundle {
  cards: DocumentRuntimeProjectionCard[]
  cardsByPath: Record<string, DocumentRuntimeProjectionCard>
  childrenListsBySourcePath: Record<string, DocumentRuntimeChildrenListProjection>
  summary: {
    cardCount: number
    childrenListCount: number
    pinnedCards: number
    excludedCards: number
  }
}

function normalizePath(path: string | null | undefined): string {
  return (typeof path === 'string' ? path : '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .trim()
}

function getEntryName(path: string): string {
  return normalizePath(path).split('/').filter(Boolean).at(-1) ?? ''
}

function getParentPath(path: string): string {
  const parts = normalizePath(path).split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function hashString(value: string | undefined): string | undefined {
  if (!value) {
    return undefined
  }
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function formatIsoTimestamp(value: Date | number | string | undefined): string | undefined {
  if (value === undefined) return undefined
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
}

function sourceTypeForPath(path: string): DocumentRuntimeProjectionSourceRef['sourceType'] {
  return /\.(?:md|markdown|mdx)$/iu.test(path) ? 'markdown' : 'text'
}

function createSourceRef(input: {
  source: DocumentLinkSource
  selector: DocumentRuntimeProjectionSourceRef['selector']
  now?: Date | number | string
}): DocumentRuntimeProjectionSourceRef {
  const contentHash = hashString(input.source.content)
  const lastRefreshedAt = formatIsoTimestamp(input.now)
  return {
    sourcePath: normalizePath(input.source.path),
    sourceType: sourceTypeForPath(input.source.path),
    selector: input.selector,
    ...(contentHash ? { contentHash } : {}),
    ...(input.source.lastModifiedAt !== undefined ? { lastModifiedAt: input.source.lastModifiedAt ?? null } : {}),
    ...(lastRefreshedAt ? { lastRefreshedAt } : {}),
    renderer: 'runtime',
    materialized: false,
  }
}

function sourceMap(sources: readonly DocumentLinkSource[]): Map<string, DocumentLinkSource> {
  const map = new Map<string, DocumentLinkSource>()
  for (const source of sources) {
    const path = normalizePath(source.path)
    if (path) {
      map.set(path, { ...source, path })
    }
  }
  return map
}

interface IndexedDocumentGovernanceNode {
  node: DocumentIndexGovernanceNodeViewModel
  order: number
}

interface DocumentRuntimeProjectionIndex {
  sourcesByPath: Map<string, DocumentLinkSource>
  firstNodeBySourceOrPath: Map<string, DocumentIndexGovernanceNodeViewModel>
  visibleChildrenByParentPath: Map<string, IndexedDocumentGovernanceNode[]>
}

function resolveProjectionPath(
  governanceNode: DocumentIndexGovernanceNodeViewModel | undefined,
): string | undefined {
  return governanceNode?.reasons.find((reason) => reason.key === 'parent')?.value
    ? governanceNode.path
    : undefined
}

export function createDocumentRuntimeProjectionCard(input: {
  source: DocumentLinkSource
  governanceNode?: DocumentIndexGovernanceNodeViewModel
  now?: Date | number | string
  maxSummaryLength?: number
}): DocumentRuntimeProjectionCard {
  const source = {
    ...input.source,
    path: normalizePath(input.source.path),
  }
  const parsed = parseMarkdownDocumentFrontmatter(source.content)
  const status = getMarkdownDocumentFieldString(parsed.fields, 'status')
  return {
    kind: 'document-card',
    id: `document-card:${source.path}`,
    path: source.path,
    title: resolveMarkdownDocumentTitle({
      path: source.path,
      content: source.content,
      parsed,
      providedTitle: source.title,
      providedTitlePriority: 'before-heading',
    }),
    summary: resolveMarkdownDocumentSummary({ parsed, maxLength: input.maxSummaryLength ?? 180 }),
    ...(status ? { status } : {}),
    keywords: getMarkdownDocumentFieldStringList(parsed.fields, 'keywords', 'tags', 'tag'),
    sourceRef: createSourceRef({ source, selector: 'document', now: input.now }),
    ...(resolveProjectionPath(input.governanceNode) ? { projectionPath: resolveProjectionPath(input.governanceNode) } : {}),
    physicalPath: input.governanceNode?.sourcePath ?? source.path,
    contextStatus: input.governanceNode?.contextStatus ?? 'searchable',
    ...(input.governanceNode?.indexReason ? { indexReason: input.governanceNode.indexReason } : {}),
  }
}

function isVisibleDocumentNode(node: DocumentIndexGovernanceNodeViewModel): boolean {
  return node.isIndexed
    && !node.isExcluded
    && node.contextStatus !== 'excluded'
    && /\.(?:md|markdown|mdx|txt)$/iu.test(node.sourcePath)
}

function createDocumentRuntimeProjectionIndex(input: {
  sources: readonly DocumentLinkSource[]
  governance: DocumentIndexGovernanceViewModel
}): DocumentRuntimeProjectionIndex {
  const firstNodeBySourceOrPath = new Map<string, DocumentIndexGovernanceNodeViewModel>()
  const visibleChildrenByParentPath = new Map<string, IndexedDocumentGovernanceNode[]>()

  input.governance.nodes.forEach((node, order) => {
    const sourcePath = normalizePath(node.sourcePath)
    const path = normalizePath(node.path)
    if (!firstNodeBySourceOrPath.has(sourcePath)) {
      firstNodeBySourceOrPath.set(sourcePath, node)
    }
    if (!firstNodeBySourceOrPath.has(path)) {
      firstNodeBySourceOrPath.set(path, node)
    }

    if (!isVisibleDocumentNode(node)) {
      return
    }
    const parentPath = normalizePath(node.parentPath)
    if (!parentPath) {
      return
    }
    const siblings = visibleChildrenByParentPath.get(parentPath) ?? []
    siblings.push({ node, order })
    visibleChildrenByParentPath.set(parentPath, siblings)
  })

  return {
    sourcesByPath: sourceMap(input.sources),
    firstNodeBySourceOrPath,
    visibleChildrenByParentPath,
  }
}

function cardNodePriority(node: DocumentIndexGovernanceNodeViewModel): number {
  if (node.contextStatus === 'pinned') {
    return 100
  }
  if (node.isFolder && normalizePath(node.documentPath) === normalizePath(node.sourcePath)) {
    return 50
  }
  if (normalizePath(node.path) === normalizePath(node.sourcePath)) {
    return 25
  }
  return 0
}

function collectCardNodes(governance: DocumentIndexGovernanceViewModel): DocumentIndexGovernanceNodeViewModel[] {
  const nodesBySourcePath = new Map<string, DocumentIndexGovernanceNodeViewModel>()
  for (const node of governance.nodes.filter(isVisibleDocumentNode)) {
    const sourcePath = normalizePath(node.sourcePath)
    const existing = nodesBySourcePath.get(sourcePath)
    if (!existing || cardNodePriority(node) > cardNodePriority(existing)) {
      nodesBySourcePath.set(sourcePath, node)
    }
  }
  return [...nodesBySourcePath.values()]
}

function isSectionHomeChild(
  node: DocumentIndexGovernanceNodeViewModel,
  parentNode: DocumentIndexGovernanceNodeViewModel,
): boolean {
  const entryName = getEntryName(node.sourcePath).toLowerCase()
  return (entryName === 'readme.md' || entryName === 'index.md')
    && (
      normalizePath(parentNode.documentPath) === normalizePath(node.sourcePath)
      || normalizePath(parentNode.childContainerPath) === getParentPath(node.sourcePath)
    )
}

function directChildNodesForSource(
  index: DocumentRuntimeProjectionIndex,
  sourcePath: string,
): DocumentIndexGovernanceNodeViewModel[] {
  const normalizedSourcePath = normalizePath(sourcePath)
  const parentNode = index.firstNodeBySourceOrPath.get(normalizedSourcePath)
  const parentKeys = new Set([
    normalizedSourcePath,
    parentNode?.path,
    parentNode?.sourcePath,
  ].map(normalizePath).filter(Boolean))

  const children: IndexedDocumentGovernanceNode[] = []
  for (const parentKey of parentKeys) {
    for (const child of index.visibleChildrenByParentPath.get(parentKey) ?? []) {
      if (
        child.node.path !== parentNode?.path
        && (!parentNode || !isSectionHomeChild(child.node, parentNode))
      ) {
        children.push(child)
      }
    }
  }

  return children
    .sort((left, right) => (
      left.node.path.localeCompare(right.node.path)
      || left.order - right.order
    ))
    .map(({ node }) => node)
}

function createDocumentChildrenListProjectionFromIndex(input: {
  sourcePath: string
  index: DocumentRuntimeProjectionIndex
  now?: Date | number | string
  maxItems?: number
  maxSummaryLength?: number
}): DocumentRuntimeChildrenListProjection {
  const normalizedSourcePath = normalizePath(input.sourcePath)
  const source = input.index.sourcesByPath.get(normalizedSourcePath) ?? {
    path: normalizedSourcePath,
  }
  const children = directChildNodesForSource(input.index, normalizedSourcePath)
    .slice(0, Math.max(0, input.maxItems ?? 50))
    .map((node) => {
      const childSource = input.index.sourcesByPath.get(node.sourcePath) ?? {
        path: node.sourcePath,
      }
      return createDocumentRuntimeProjectionCard({
        source: childSource,
        governanceNode: node,
        now: input.now,
        maxSummaryLength: input.maxSummaryLength ?? 140,
      })
    })
  const title = createDocumentRuntimeProjectionCard({
    source,
    governanceNode: input.index.firstNodeBySourceOrPath.get(normalizedSourcePath),
    now: input.now,
  }).title

  return {
    kind: 'children-list',
    id: `children-list:${normalizedSourcePath}`,
    sourcePath: normalizedSourcePath,
    title,
    items: children,
    sourceRef: createSourceRef({ source, selector: 'children', now: input.now }),
    ...(formatIsoTimestamp(input.now) ? { generatedAt: formatIsoTimestamp(input.now) } : {}),
  }
}

export function createDocumentChildrenListProjection(input: {
  sourcePath: string
  sources: readonly DocumentLinkSource[]
  governance: DocumentIndexGovernanceViewModel
  now?: Date | number | string
  maxItems?: number
  maxSummaryLength?: number
}): DocumentRuntimeChildrenListProjection {
  return createDocumentChildrenListProjectionFromIndex({
    sourcePath: input.sourcePath,
    index: createDocumentRuntimeProjectionIndex({
      sources: input.sources,
      governance: input.governance,
    }),
    now: input.now,
    maxItems: input.maxItems,
    maxSummaryLength: input.maxSummaryLength,
  })
}

export function createDocumentRuntimeProjectionBundle(input: {
  sources: readonly DocumentLinkSource[]
  governance: DocumentIndexGovernanceViewModel
  now?: Date | number | string
}): DocumentRuntimeProjectionBundle {
  const index = createDocumentRuntimeProjectionIndex(input)
  const cards = collectCardNodes(input.governance)
    .map((node) => createDocumentRuntimeProjectionCard({
      source: index.sourcesByPath.get(node.sourcePath) ?? { path: node.sourcePath },
      governanceNode: node,
      now: input.now,
    }))
  const cardsByPath = Object.fromEntries(cards.map((card) => [card.path, card]))
  const childrenListsBySourcePath = Object.fromEntries(cards.map((card) => [
    card.path,
    createDocumentChildrenListProjectionFromIndex({
      sourcePath: card.path,
      index,
      now: input.now,
    }),
  ]))

  return {
    cards,
    cardsByPath,
    childrenListsBySourcePath,
    summary: {
      cardCount: cards.length,
      childrenListCount: Object.keys(childrenListsBySourcePath).length,
      pinnedCards: cards.filter((card) => card.contextStatus === 'pinned').length,
      excludedCards: cards.filter((card) => card.contextStatus === 'excluded').length,
    },
  }
}

export function createDocumentChildIndexItemsFromRuntimeProjection(input: {
  list: DocumentRuntimeChildrenListProjection | null | undefined
  bundle?: Pick<DocumentRuntimeProjectionBundle, 'childrenListsBySourcePath'> | null
}): DocumentRuntimeChildIndexItem[] {
  if (!input.list?.items.length) {
    return []
  }

  return input.list.items.map((card) => ({
    id: `${card.path}:${card.sourceRef.contentHash ?? card.sourceRef.sourcePath}`,
    path: card.path,
    title: card.title,
    projectionPath: card.projectionPath ?? card.path,
    excerpt: card.summary,
    childCount: input.bundle?.childrenListsBySourcePath[card.path]?.items.length ?? 0,
  }))
}
