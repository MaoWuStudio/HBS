// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileNode } from '../workspace/workspaceFiles'

export type DocumentIndexRootMode = 'file' | 'direct-children' | 'recursive'

export type DocumentIndexCreateMode = 'file-with-child-folder' | 'section-home'

export type DocumentIndexFolderRole = 'page-folder' | 'child-container' | 'virtual-group'

export const DOCUMENT_INDEX_ROLES = [
  'workspace-root',
  'workspace-home',
  'workspace-manifest',
  'knowledge-root',
  'section-home',
  'document',
  'agent-rule',
  'plan-projection',
  'datasource',
  'attachment',
] as const

export type DocumentIndexRole = typeof DOCUMENT_INDEX_ROLES[number]

export interface DocumentIndexRootRule {
  path: string
  mode?: DocumentIndexRootMode
  domain?: string
  role?: DocumentIndexRole
  label?: string
  visible?: boolean
  attachToRoot?: boolean
  extensions?: string[]
  include?: boolean
}

export interface DocumentIndexManagedRootRule {
  path: string
  default?: boolean
  createMode?: DocumentIndexCreateMode
  domain?: string
  role?: DocumentIndexRole
  label?: string
  visible?: boolean
  attachToRoot?: boolean
  extensions?: string[]
  include?: boolean
}

export interface DocumentIndexLinkedRootRule {
  path: string
  mode?: DocumentIndexRootMode
  domain?: string
  role?: DocumentIndexRole
  label?: string
  visible?: boolean
  attachToRoot?: boolean
  extensions?: string[]
  include?: boolean
}

export interface DocumentIndexOverride {
  role?: DocumentIndexFolderRole
  excluded?: boolean
  label?: string
  documentPath?: string
  childContainerPath?: string
}

export interface DocumentIndexContextPolicies {
  pinned: string[]
  excluded: string[]
}

export interface DocumentIndexManifest {
  version: 1
  home?: string
  managedRoots: DocumentIndexManagedRootRule[]
  linkedRoots: DocumentIndexLinkedRootRule[]
  overrides: Record<string, DocumentIndexOverride>
  contextPolicies: DocumentIndexContextPolicies
  roots: DocumentIndexRootRule[]
  exclude: string[]
  candidates?: string[]
  generatedBy?: string
  updatedAt?: string
}

export type DocumentIndexDiagnosticSeverity = 'info' | 'warning' | 'error'

export type DocumentIndexDiagnosticKind =
  | 'home-missing'
  | 'managed-root-missing'
  | 'linked-root-missing'
  | 'context-policy-missing'
  | 'override-target-missing'
  | 'override-reference-missing'
  | 'page-body-ambiguous'

export interface DocumentIndexDiagnostic {
  id: string
  kind: DocumentIndexDiagnosticKind
  severity: DocumentIndexDiagnosticSeverity
  path: string
  title: string
  detail: string
}

export type DocumentIndexGovernanceRootKind =
  | 'workspace'
  | 'managed'
  | 'linked'
  | 'explicit'

export interface DocumentIndexPathGovernance {
  path: string
  rootKind: DocumentIndexGovernanceRootKind | null
  rootPath?: string
  rule?: DocumentIndexRootRule
  managedRoot?: DocumentIndexManagedRootRule
  linkedRoot?: DocumentIndexLinkedRootRule
  override?: DocumentIndexOverride
  isIndexed: boolean
  isExcluded: boolean
  isPinnedContext: boolean
  isExcludedContext: boolean
}

export const DOCUMENT_INDEX_MANIFEST_PATH = '.hongbaoshu/document-index.json'
export const HONGBAOSHU_WORKSPACE_MANIFEST_PATH = 'AGENTS.md'

const DEFAULT_DOCUMENT_EXTENSIONS = ['.md', '.markdown', '.mdx', '.txt']
const ROOT_MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdx']

const DEFAULT_EXCLUDED_PATTERNS = [
  '.git/**',
  '.hongbaoshu/**',
  '.claude/**',
  '.config/**',
  'dist/**',
  'dist-electron/**',
  'node_modules/**',
  'release/**',
]

const DOCUMENT_INDEX_ROLE_SET = new Set<string>(DOCUMENT_INDEX_ROLES)

function normalizePath(path: string | null | undefined): string {
  const normalized = typeof path === 'string' ? path : ''
  return normalized
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .trim()
}

function getParentPath(path: string): string {
  const parts = normalizePath(path).split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function getExtension(path: string): string {
  const name = normalizePath(path).split('/').filter(Boolean).at(-1)?.toLowerCase() ?? ''
  const dotIndex = name.lastIndexOf('.')
  return dotIndex >= 0 ? name.slice(dotIndex) : ''
}

function getEntryName(path: string): string {
  return normalizePath(path).split('/').filter(Boolean).at(-1) ?? ''
}

function normalizeExtensions(extensions: string[] | undefined): Set<string> {
  const source = extensions && extensions.length > 0 ? extensions : DEFAULT_DOCUMENT_EXTENSIONS
  return new Set(source.map((extension) => extension.trim().toLowerCase()).filter(Boolean))
}

function normalizeRule(rule: DocumentIndexRootRule): DocumentIndexRootRule {
  return {
    ...rule,
    path: normalizePath(rule.path),
    mode: rule.mode ?? 'recursive',
    include: rule.include !== false,
    extensions: rule.extensions?.map((extension) => extension.trim().toLowerCase()).filter(Boolean),
  }
}

function normalizeManagedRoot(rule: DocumentIndexManagedRootRule): DocumentIndexManagedRootRule {
  return {
    ...rule,
    path: normalizePath(rule.path),
    createMode: rule.createMode ?? 'file-with-child-folder',
    role: rule.role ?? 'knowledge-root',
    include: rule.include !== false,
    extensions: rule.extensions?.map((extension) => extension.trim().toLowerCase()).filter(Boolean),
  }
}

function normalizeLinkedRoot(rule: DocumentIndexLinkedRootRule): DocumentIndexLinkedRootRule {
  return {
    ...rule,
    path: normalizePath(rule.path),
    mode: rule.mode ?? 'recursive',
    role: rule.role ?? 'document',
    include: rule.include !== false,
    extensions: rule.extensions?.map((extension) => extension.trim().toLowerCase()).filter(Boolean),
  }
}

function normalizeOverride(override: DocumentIndexOverride): DocumentIndexOverride {
  return {
    ...override,
    documentPath: normalizePath(override.documentPath),
    childContainerPath: normalizePath(override.childContainerPath),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const strings = value.map(readString).filter((item): item is string => Boolean(item))
  return strings.length > 0 ? strings : undefined
}

export function isDocumentIndexRole(value: unknown): value is DocumentIndexRole {
  return typeof value === 'string' && DOCUMENT_INDEX_ROLE_SET.has(value)
}

function readRootRule(value: unknown): DocumentIndexRootRule | null {
  if (!isRecord(value)) {
    return null
  }

  const path = typeof value.path === 'string'
    ? value.path.trim()
    : undefined
  if (path === undefined) {
    return null
  }

  const mode = readString(value.mode)
  const role = readString(value.role)

  return normalizeRule({
    path,
    mode: mode === 'file' || mode === 'direct-children' || mode === 'recursive' ? mode : undefined,
    domain: readString(value.domain),
    role: isDocumentIndexRole(role) ? role : undefined,
    label: readString(value.label),
    visible: typeof value.visible === 'boolean' ? value.visible : undefined,
    attachToRoot: typeof value.attachToRoot === 'boolean' ? value.attachToRoot : undefined,
    extensions: readStringArray(value.extensions),
    include: typeof value.include === 'boolean' ? value.include : undefined,
  })
}

function readManagedRootRule(value: unknown): DocumentIndexManagedRootRule | null {
  if (!isRecord(value)) {
    return null
  }

  const path = readString(value.path)
  if (path === undefined) {
    return null
  }

  const createMode = readString(value.createMode)
  const role = readString(value.role)

  return normalizeManagedRoot({
    path,
    default: typeof value.default === 'boolean' ? value.default : undefined,
    createMode: createMode === 'file-with-child-folder' || createMode === 'section-home' ? createMode : undefined,
    domain: readString(value.domain),
    role: isDocumentIndexRole(role) ? role : undefined,
    label: readString(value.label),
    visible: typeof value.visible === 'boolean' ? value.visible : undefined,
    attachToRoot: typeof value.attachToRoot === 'boolean' ? value.attachToRoot : undefined,
    extensions: readStringArray(value.extensions),
    include: typeof value.include === 'boolean' ? value.include : undefined,
  })
}

function readLinkedRootRule(value: unknown): DocumentIndexLinkedRootRule | null {
  if (!isRecord(value)) {
    return null
  }

  const path = readString(value.path)
  if (path === undefined) {
    return null
  }

  const mode = readString(value.mode)
  const role = readString(value.role)

  return normalizeLinkedRoot({
    path,
    mode: mode === 'file' || mode === 'direct-children' || mode === 'recursive' ? mode : undefined,
    domain: readString(value.domain),
    role: isDocumentIndexRole(role) ? role : undefined,
    label: readString(value.label),
    visible: typeof value.visible === 'boolean' ? value.visible : undefined,
    attachToRoot: typeof value.attachToRoot === 'boolean' ? value.attachToRoot : undefined,
    extensions: readStringArray(value.extensions),
    include: typeof value.include === 'boolean' ? value.include : undefined,
  })
}

function readOverrides(value: unknown): Record<string, DocumentIndexOverride> {
  if (!isRecord(value)) {
    return {}
  }

  return Object.entries(value).reduce<Record<string, DocumentIndexOverride>>((overrides, [path, rawOverride]) => {
    const normalizedPath = normalizePath(path)
    if (!normalizedPath || !isRecord(rawOverride)) {
      return overrides
    }

    const role = readString(rawOverride.role)
    const override = normalizeOverride({
      role: role === 'page-folder' || role === 'child-container' || role === 'virtual-group' ? role : undefined,
      excluded: typeof rawOverride.excluded === 'boolean' ? rawOverride.excluded : undefined,
      label: readString(rawOverride.label),
      documentPath: readString(rawOverride.documentPath),
      childContainerPath: readString(rawOverride.childContainerPath),
    })

    if (Object.values(override).some((item) => item !== undefined && item !== '')) {
      overrides[normalizedPath] = override
    }

    return overrides
  }, {})
}

function uniqueNormalizedPaths(paths: Array<string | undefined>): string[] {
  return [...new Set(paths.map((path) => normalizePath(path)).filter(Boolean))]
}

const ROOT_CONVENTION_DOCUMENT_PATHS = new Set([
  'agents.md',
  'claude.md',
  'hongbaoshu.md',
])

function isRootConventionDocumentPath(value: string | undefined): boolean {
  const normalized = normalizePath(value).toLowerCase()
  return Boolean(normalized) && ROOT_CONVENTION_DOCUMENT_PATHS.has(normalized)
}

function createDefaultContextPolicies(home: string | undefined): DocumentIndexContextPolicies {
  const defaultHome = isRootConventionDocumentPath(home) ? undefined : home
  return {
    pinned: uniqueNormalizedPaths([defaultHome, 'docs/README.md']),
    excluded: [],
  }
}

function readContextPolicies(value: unknown, home: string | undefined): DocumentIndexContextPolicies {
  const fallback = createDefaultContextPolicies(home)
  if (!isRecord(value)) {
    return fallback
  }

  return {
    pinned: readStringArray(value.pinned)?.map(normalizePath).filter(Boolean) ?? fallback.pinned,
    excluded: readStringArray(value.excluded)?.map(normalizePath).filter(Boolean) ?? fallback.excluded,
  }
}

function createWorkspaceRootRule(): DocumentIndexRootRule {
  return normalizeRule({
    path: '',
    mode: 'direct-children',
    domain: 'project',
    role: 'workspace-root',
    extensions: ROOT_MARKDOWN_EXTENSIONS,
  })
}

function managedRootToRootRule(root: DocumentIndexManagedRootRule): DocumentIndexRootRule {
  return normalizeRule({
    path: root.path,
    mode: 'recursive',
    domain: root.domain,
    role: root.role,
    label: root.label,
    visible: root.visible,
    attachToRoot: root.attachToRoot,
    extensions: root.extensions,
    include: root.include,
  })
}

function linkedRootToRootRule(root: DocumentIndexLinkedRootRule): DocumentIndexRootRule {
  return normalizeRule({
    path: root.path,
    mode: root.mode,
    domain: root.domain,
    role: root.role,
    label: root.label,
    visible: root.visible,
    attachToRoot: root.attachToRoot,
    extensions: root.extensions,
    include: root.include,
  })
}

function createRootRulesFromDocumentRoots(
  managedRoots: DocumentIndexManagedRootRule[],
  linkedRoots: DocumentIndexLinkedRootRule[] = [],
): DocumentIndexRootRule[] {
  return [
    createWorkspaceRootRule(),
    ...managedRoots.map(managedRootToRootRule),
    ...linkedRoots.map(linkedRootToRootRule),
  ]
}

function deriveManagedRootsFromRoots(roots: DocumentIndexRootRule[]): DocumentIndexManagedRootRule[] {
  return roots
    .filter((rule) => normalizePath(rule.path) && (rule.mode ?? 'recursive') === 'recursive')
    .map((rule, index) => normalizeManagedRoot({
      path: rule.path,
      default: index === 0,
      createMode: 'file-with-child-folder',
      domain: rule.domain,
      role: rule.role ?? 'knowledge-root',
      label: rule.label,
      visible: rule.visible,
      attachToRoot: rule.attachToRoot,
      extensions: rule.extensions,
      include: rule.include,
    }))
}

function matchesPattern(pattern: string, path: string): boolean {
  const normalizedPattern = normalizePath(pattern)
  const normalizedPath = normalizePath(path)

  if (!normalizedPattern) {
    return false
  }

  if (normalizedPattern.endsWith('/**')) {
    const prefix = normalizedPattern.slice(0, -3)
    return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)
  }

  if (normalizedPattern.endsWith('/*')) {
    const parent = normalizedPattern.slice(0, -2)
    return getParentPath(normalizedPath) === parent
  }

  return normalizedPath === normalizedPattern || normalizedPath.startsWith(`${normalizedPattern}/`)
}

function isExcludedByOverride(path: string, manifest: DocumentIndexManifest): boolean {
  const normalizedPath = normalizePath(path)
  return Object.entries(manifest.overrides).some(([overridePath, override]) => (
    override.excluded === true
    && (normalizedPath === overridePath || normalizedPath.startsWith(`${overridePath}/`))
  ))
}

function isExcluded(path: string, manifest: DocumentIndexManifest): boolean {
  return manifest.exclude.some((pattern) => matchesPattern(pattern, path))
    || isExcludedByOverride(path, manifest)
}

function ruleMatchesPath(rule: DocumentIndexRootRule, node: WorkspaceFileNode): boolean {
  if (rule.include === false) {
    return false
  }

  const normalizedRulePath = normalizePath(rule.path)
  const normalizedNodePath = normalizePath(node.path)
  const mode = rule.mode ?? 'recursive'

  if (mode === 'file') {
    return !node.isFolder && normalizedNodePath === normalizedRulePath
  }

  if (mode === 'direct-children') {
    return getParentPath(normalizedNodePath) === normalizedRulePath
  }

  return normalizedRulePath
    ? normalizedNodePath === normalizedRulePath || normalizedNodePath.startsWith(`${normalizedRulePath}/`)
    : Boolean(normalizedNodePath)
}

function ruleAllowsFile(rule: DocumentIndexRootRule, node: WorkspaceFileNode): boolean {
  if (node.isFolder || !ruleMatchesPath(rule, node)) {
    return false
  }
  return normalizeExtensions(rule.extensions).has(getExtension(node.path))
}

function hasMatchingRootAncestor(path: string, manifest: DocumentIndexManifest): boolean {
  const normalizedPath = normalizePath(path)
  return manifest.roots.some((rule) => {
    const normalizedRulePath = normalizePath(rule.path)
    if ((rule.mode ?? 'recursive') !== 'recursive') {
      return false
    }
    return normalizedRulePath
      ? normalizedPath === normalizedRulePath || normalizedPath.startsWith(`${normalizedRulePath}/`)
      : Boolean(normalizedPath)
  })
}

function collectWorkspaceNodeMap(nodes: WorkspaceFileNode[]): Map<string, WorkspaceFileNode> {
  const map = new Map<string, WorkspaceFileNode>()
  const visit = (items: WorkspaceFileNode[]) => {
    for (const item of items) {
      const normalizedPath = normalizePath(item.path)
      if (normalizedPath) {
        map.set(normalizedPath, item)
      }
      if (item.isFolder) {
        visit(item.children ?? [])
      }
    }
  }
  visit(nodes)
  return map
}

function pathExists(nodeMap: Map<string, WorkspaceFileNode>, path: string): boolean {
  const normalizedPath = normalizePath(path)
  return !normalizedPath || nodeMap.has(normalizedPath)
}

function folderExists(nodeMap: Map<string, WorkspaceFileNode>, path: string): boolean {
  const normalizedPath = normalizePath(path)
  if (!normalizedPath) {
    return true
  }
  return nodeMap.get(normalizedPath)?.isFolder === true
}

function collectFolderPageBodyCandidates(
  folder: WorkspaceFileNode,
  nodeMap: Map<string, WorkspaceFileNode>,
): string[] {
  const folderPath = normalizePath(folder.path)
  if (!folderPath || !folder.isFolder) {
    return []
  }

  const siblingBase = folderPath
  const directChildren = folder.children ?? []
  const homeCandidates = directChildren
    .filter((child) => !child.isFolder && ['readme.md', 'index.md'].includes(getEntryName(child.path).toLowerCase()))
    .map((child) => normalizePath(child.path))
  const siblingCandidates = DEFAULT_DOCUMENT_EXTENSIONS
    .map((extension) => `${siblingBase}${extension}`)
    .filter((path) => nodeMap.get(path)?.isFolder === false)

  return [...new Set([...siblingCandidates, ...homeCandidates])]
}

function collectAmbiguousPageBodies(
  nodes: WorkspaceFileNode[],
  nodeMap: Map<string, WorkspaceFileNode>,
): Array<{ folderPath: string; candidates: string[] }> {
  const ambiguous: Array<{ folderPath: string; candidates: string[] }> = []
  const visit = (items: WorkspaceFileNode[]) => {
    for (const item of items) {
      if (!item.isFolder) {
        continue
      }
      const candidates = collectFolderPageBodyCandidates(item, nodeMap)
      if (candidates.length > 1) {
        ambiguous.push({
          folderPath: normalizePath(item.path),
          candidates,
        })
      }
      visit(item.children ?? [])
    }
  }
  visit(nodes)
  return ambiguous
}

export function createDefaultDocumentIndexManifest(): DocumentIndexManifest {
  const home = HONGBAOSHU_WORKSPACE_MANIFEST_PATH
  const managedRoots: DocumentIndexManagedRootRule[] = [
    normalizeManagedRoot({
      path: 'docs',
      default: true,
      createMode: 'file-with-child-folder',
      domain: 'design',
      role: 'knowledge-root',
      label: '文档库',
      visible: false,
      attachToRoot: true,
      extensions: DEFAULT_DOCUMENT_EXTENSIONS,
    }),
  ]

  return {
    version: 1,
    home,
    generatedBy: 'hongbaoshu.documents.default',
    managedRoots,
    linkedRoots: [],
    overrides: {},
    contextPolicies: createDefaultContextPolicies(home),
    roots: createRootRulesFromDocumentRoots(managedRoots),
    exclude: [...DEFAULT_EXCLUDED_PATTERNS],
  }
}

export function parseDocumentIndexManifest(raw: string | null | undefined): DocumentIndexManifest {
  const fallback = createDefaultDocumentIndexManifest()
  if (!raw?.trim()) {
    return fallback
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) {
      return fallback
    }

    const home = readString(parsed.home) ?? fallback.home
    const explicitRoots = Array.isArray(parsed.roots)
      ? parsed.roots.map(readRootRule).filter((rule): rule is DocumentIndexRootRule => Boolean(rule))
      : undefined
    const managedRootsFromManifest = Array.isArray(parsed.managedRoots)
      ? parsed.managedRoots.map(readManagedRootRule).filter((rule): rule is DocumentIndexManagedRootRule => Boolean(rule))
      : undefined
    const managedRoots = managedRootsFromManifest && managedRootsFromManifest.length > 0
      ? managedRootsFromManifest
      : explicitRoots && explicitRoots.length > 0
        ? deriveManagedRootsFromRoots(explicitRoots)
        : fallback.managedRoots
    const linkedRoots = Array.isArray(parsed.linkedRoots)
      ? parsed.linkedRoots.map(readLinkedRootRule).filter((rule): rule is DocumentIndexLinkedRootRule => Boolean(rule))
      : fallback.linkedRoots
    const roots = explicitRoots && explicitRoots.length > 0
      ? explicitRoots
      : createRootRulesFromDocumentRoots(managedRoots, linkedRoots)

    return {
      version: 1,
      home,
      generatedBy: readString(parsed.generatedBy) ?? fallback.generatedBy,
      updatedAt: readString(parsed.updatedAt),
      managedRoots,
      linkedRoots,
      overrides: readOverrides(parsed.overrides),
      contextPolicies: readContextPolicies(parsed.contextPolicies, home),
      roots: roots.length > 0 ? roots : fallback.roots,
      exclude: readStringArray(parsed.exclude) ?? fallback.exclude,
      candidates: readStringArray(parsed.candidates),
    }
  } catch {
    return fallback
  }
}

export function isIndexedDocumentFile(node: WorkspaceFileNode, manifest: DocumentIndexManifest): boolean {
  if (node.isFolder || isExcluded(node.path, manifest)) {
    return false
  }
  return manifest.roots.some((rule) => ruleAllowsFile(rule, node))
}

export function filterIndexedDocumentTree(
  nodes: WorkspaceFileNode[],
  manifest: DocumentIndexManifest,
): WorkspaceFileNode[] {
  return nodes.flatMap((node) => {
    if (isExcluded(node.path, manifest)) {
      return []
    }

    if (!node.isFolder) {
      return isIndexedDocumentFile(node, manifest) ? [node] : []
    }

    const children = filterIndexedDocumentTree(node.children ?? [], manifest)
    const keepEmptyIndexedFolder = children.length === 0 && hasMatchingRootAncestor(node.path, manifest)
    return children.length > 0 || keepEmptyIndexedFolder
      ? [{ ...node, children }]
      : []
  })
}

export function collectDocumentIndexDiagnostics(
  nodes: WorkspaceFileNode[],
  manifest: DocumentIndexManifest,
): DocumentIndexDiagnostic[] {
  const nodeMap = collectWorkspaceNodeMap(nodes)
  const diagnostics: DocumentIndexDiagnostic[] = []
  const pushDiagnostic = (diagnostic: Omit<DocumentIndexDiagnostic, 'id'>) => {
    const id = `${diagnostic.kind}:${normalizePath(diagnostic.path)}:${diagnostics.length}`
    diagnostics.push({
      ...diagnostic,
      id,
      path: normalizePath(diagnostic.path),
    })
  }

  const homePath = normalizePath(manifest.home)
  if (homePath && !pathExists(nodeMap, homePath)) {
    pushDiagnostic({
      kind: 'home-missing',
      severity: 'error',
      path: homePath,
      title: '工作区首页缺失',
      detail: `${homePath} 不存在，Documents 需要回退到其他可用文档作为入口。`,
    })
  }

  for (const root of manifest.managedRoots) {
    const rootPath = normalizePath(root.path)
    if (!rootPath || root.include === false) {
      continue
    }
    if (!folderExists(nodeMap, rootPath)) {
      pushDiagnostic({
        kind: 'managed-root-missing',
        severity: 'error',
        path: rootPath,
        title: '受管文档目录缺失',
        detail: `${rootPath} 不存在，新建文档可能无法按默认规则落盘。`,
      })
    }
  }

  for (const root of manifest.linkedRoots) {
    const rootPath = normalizePath(root.path)
    if (!rootPath || root.include === false) {
      continue
    }
    const rootExists = (root.mode ?? 'recursive') === 'file'
      ? pathExists(nodeMap, rootPath)
      : folderExists(nodeMap, rootPath)
    if (!rootExists) {
      pushDiagnostic({
        kind: 'linked-root-missing',
        severity: 'warning',
        path: rootPath,
        title: 'Linked Docs 路径缺失',
        detail: `${rootPath} 不存在，Documents 将暂时跳过这个外部或链接文档入口。`,
      })
    }
  }

  const contextPolicyEntries: Array<{ policy: keyof DocumentIndexContextPolicies; path: string }> = [
    ...manifest.contextPolicies.pinned.map((path) => ({ policy: 'pinned' as const, path })),
    ...manifest.contextPolicies.excluded.map((path) => ({ policy: 'excluded' as const, path })),
  ]
  for (const entry of contextPolicyEntries) {
    const policyPath = normalizePath(entry.path)
    if (!policyPath || pathExists(nodeMap, policyPath)) {
      continue
    }
    pushDiagnostic({
      kind: 'context-policy-missing',
      severity: entry.policy === 'pinned' ? 'warning' : 'info',
      path: policyPath,
      title: entry.policy === 'pinned' ? 'Pinned 上下文文档缺失' : '上下文排除规则已悬空',
      detail: `${policyPath} 不存在，${entry.policy === 'pinned' ? 'Agent 默认上下文将无法收录它' : '这条排除规则当前没有命中任何文件'}。`,
    })
  }

  for (const [overridePath, override] of Object.entries(manifest.overrides)) {
    const normalizedOverridePath = normalizePath(overridePath)
    if (!normalizedOverridePath) {
      continue
    }
    if (!pathExists(nodeMap, normalizedOverridePath)) {
      pushDiagnostic({
        kind: 'override-target-missing',
        severity: 'info',
        path: normalizedOverridePath,
        title: '目录治理规则已悬空',
        detail: `${normalizedOverridePath} 不存在，这条 override 暂时不会影响文档树。`,
      })
    }

    const references = [
      { path: override.documentPath, label: '正文文档' },
      { path: override.childContainerPath, label: '子文档容器' },
    ]
    for (const reference of references) {
      const referencePath = normalizePath(reference.path)
      if (!referencePath || pathExists(nodeMap, referencePath)) {
        continue
      }
      pushDiagnostic({
        kind: 'override-reference-missing',
        severity: 'warning',
        path: referencePath,
        title: `${reference.label}不存在`,
        detail: `${normalizedOverridePath} 的 override 指向 ${referencePath}，但这个路径不存在。`,
      })
    }
  }

  for (const ambiguous of collectAmbiguousPageBodies(nodes, nodeMap)) {
    pushDiagnostic({
      kind: 'page-body-ambiguous',
      severity: 'warning',
      path: ambiguous.folderPath,
      title: '父页面正文来源有歧义',
      detail: `${ambiguous.folderPath} 同时存在多个正文候选：${ambiguous.candidates.join('、')}。`,
    })
  }

  const severityOrder: Record<DocumentIndexDiagnosticSeverity, number> = {
    error: 0,
    warning: 1,
    info: 2,
  }
  return diagnostics.sort((left, right) => (
    severityOrder[left.severity] - severityOrder[right.severity]
    || left.path.localeCompare(right.path)
    || left.kind.localeCompare(right.kind)
  ))
}

export function getDefaultManagedDocumentRoot(
  manifest: DocumentIndexManifest,
): DocumentIndexManagedRootRule | null {
  return manifest.managedRoots.find((root) => root.default === true && root.include !== false)
    ?? manifest.managedRoots.find((root) => root.include !== false)
    ?? null
}

export function getDefaultManagedDocumentRootPath(manifest: DocumentIndexManifest): string {
  return normalizePath(getDefaultManagedDocumentRoot(manifest)?.path) || 'docs'
}

export function getDocumentIndexOverrideForPath(
  manifest: DocumentIndexManifest,
  path: string,
): DocumentIndexOverride | null {
  return manifest.overrides[normalizePath(path)] ?? null
}

export function getDocumentIndexHomeCandidates(manifest: DocumentIndexManifest): string[] {
  return [
    manifest.home,
    HONGBAOSHU_WORKSPACE_MANIFEST_PATH,
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'docs/README.md',
    'docs/index.md',
    'wiki/README.md',
    'wiki/index.md',
  ]
    .map((path) => normalizePath(path))
    .filter(Boolean)
}

export function getDocumentIndexRuleForPath(
  manifest: DocumentIndexManifest,
  path: string,
): DocumentIndexRootRule | null {
  const node: WorkspaceFileNode = {
    name: normalizePath(path).split('/').filter(Boolean).at(-1) ?? path,
    path: normalizePath(path),
    isFolder: false,
  }

  return manifest.roots.find((rule) => ruleAllowsFile(rule, node)) ?? null
}

function pathIsSameOrDescendant(parentPath: string, candidatePath: string): boolean {
  const parent = normalizePath(parentPath).toLowerCase()
  const candidate = normalizePath(candidatePath).toLowerCase()
  return Boolean(parent) && (candidate === parent || candidate.startsWith(`${parent}/`))
}

function findManagedRootForPath(
  manifest: DocumentIndexManifest,
  path: string,
): DocumentIndexManagedRootRule | null {
  const normalizedPath = normalizePath(path)
  return manifest.managedRoots.find((root) => (
    root.include !== false
    && pathIsSameOrDescendant(root.path, normalizedPath)
  )) ?? null
}

function findLinkedRootForPath(
  manifest: DocumentIndexManifest,
  path: string,
): DocumentIndexLinkedRootRule | null {
  const normalizedPath = normalizePath(path)
  return manifest.linkedRoots.find((root) => (
    root.include !== false
    && pathIsSameOrDescendant(root.path, normalizedPath)
  )) ?? null
}

function pathMatchesContextPolicy(paths: readonly string[], path: string): boolean {
  const normalizedPath = normalizePath(path)
  return paths.some((policyPath) => pathIsSameOrDescendant(policyPath, normalizedPath))
}

export function getDocumentIndexPathGovernance(
  manifest: DocumentIndexManifest,
  path: string,
): DocumentIndexPathGovernance {
  const normalizedPath = normalizePath(path)
  const managedRoot = findManagedRootForPath(manifest, normalizedPath)
  const linkedRoot = managedRoot ? null : findLinkedRootForPath(manifest, normalizedPath)
  const rule = getDocumentIndexRuleForPath(manifest, normalizedPath)
  const rootKind: DocumentIndexGovernanceRootKind | null = managedRoot
    ? 'managed'
    : linkedRoot
      ? 'linked'
      : rule?.role === 'workspace-root'
        ? 'workspace'
        : rule
          ? 'explicit'
          : null
  const rootPath = managedRoot?.path
    ?? linkedRoot?.path
    ?? rule?.path

  return {
    path: normalizedPath,
    rootKind,
    ...(rootPath !== undefined ? { rootPath: normalizePath(rootPath) } : {}),
    ...(rule ? { rule } : {}),
    ...(managedRoot ? { managedRoot } : {}),
    ...(linkedRoot ? { linkedRoot } : {}),
    ...(manifest.overrides[normalizedPath] ? { override: manifest.overrides[normalizedPath] } : {}),
    isIndexed: Boolean(rule) && !isExcluded(normalizedPath, manifest),
    isExcluded: isExcluded(normalizedPath, manifest),
    isPinnedContext: pathMatchesContextPolicy(manifest.contextPolicies.pinned, normalizedPath),
    isExcludedContext: pathMatchesContextPolicy(manifest.contextPolicies.excluded, normalizedPath),
  }
}
