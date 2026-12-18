// SPDX-License-Identifier: MPL-2.0
import {
  collectDocumentIndexDiagnostics,
  getDocumentIndexPathGovernance,
  type DocumentIndexDiagnostic,
  type DocumentIndexFolderRole,
  type DocumentIndexGovernanceRootKind,
  type DocumentIndexManifest,
  type DocumentIndexPathGovernance,
} from './documentIndex'
import type { WorkspaceFileNode } from '../workspace/workspaceFiles'

export type DocumentIndexGovernanceContextStatus =
  | 'pinned'
  | 'excluded'
  | 'searchable'
  | 'unindexed'

export type DocumentIndexGovernanceReasonSource =
  | 'filesystem'
  | 'manifest'
  | 'override'
  | 'context-policy'
  | 'derived'
  | 'diagnostic'

export interface DocumentIndexGovernanceReason {
  key: string
  label: string
  value: string
  source: DocumentIndexGovernanceReasonSource
}

export interface DocumentIndexGovernanceNodeViewModel {
  path: string
  name: string
  isFolder: boolean
  sourcePath: string
  parentPath: string | null
  parentReason: string
  folderRole: DocumentIndexFolderRole | 'document'
  folderRoleReason: string
  rootKind: DocumentIndexGovernanceRootKind | null
  rootPath?: string
  isIndexed: boolean
  isExcluded: boolean
  indexReason: string
  contextStatus: DocumentIndexGovernanceContextStatus
  contextReason: string
  documentPath?: string
  childContainerPath?: string
  diagnostics: DocumentIndexDiagnostic[]
  reasons: DocumentIndexGovernanceReason[]
}

export interface DocumentIndexGovernanceViewModel {
  nodes: DocumentIndexGovernanceNodeViewModel[]
  nodesByPath: Record<string, DocumentIndexGovernanceNodeViewModel>
  diagnostics: DocumentIndexDiagnostic[]
  summary: {
    totalNodes: number
    indexedNodes: number
    excludedNodes: number
    pinnedContextNodes: number
    managedRootNodes: number
    linkedRootNodes: number
    diagnosticNodes: number
  }
}

const SECTION_HOME_FILE_NAMES = new Set(['readme.md', 'index.md'])
const DOCUMENT_EXTENSIONS = ['.md', '.markdown', '.mdx', '.txt']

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

function stripDocumentExtension(path: string): string {
  const normalized = normalizePath(path)
  const lower = normalized.toLowerCase()
  const extension = DOCUMENT_EXTENSIONS.find((item) => lower.endsWith(item))
  return extension ? normalized.slice(0, -extension.length) : normalized
}

function isDocumentLikePath(path: string): boolean {
  const lower = normalizePath(path).toLowerCase()
  return DOCUMENT_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function isSameOrDescendantPath(parentPath: string, candidatePath: string): boolean {
  const parent = normalizePath(parentPath).toLowerCase()
  const candidate = normalizePath(candidatePath).toLowerCase()
  return Boolean(parent) && (candidate === parent || candidate.startsWith(`${parent}/`))
}

function collectNodeMap(nodes: readonly WorkspaceFileNode[]): Map<string, WorkspaceFileNode> {
  const map = new Map<string, WorkspaceFileNode>()
  const visit = (items: readonly WorkspaceFileNode[]) => {
    for (const item of items) {
      const path = normalizePath(item.path)
      if (path) {
        map.set(path, item)
      }
      if (item.isFolder) {
        visit(item.children ?? [])
      }
    }
  }
  visit(nodes)
  return map
}

function flattenNodes(nodes: readonly WorkspaceFileNode[]): WorkspaceFileNode[] {
  const output: WorkspaceFileNode[] = []
  const visit = (items: readonly WorkspaceFileNode[]) => {
    for (const item of items) {
      output.push(item)
      if (item.isFolder) {
        visit(item.children ?? [])
      }
    }
  }
  visit(nodes)
  return output
}

function findSectionHomeFile(folder: WorkspaceFileNode): WorkspaceFileNode | null {
  if (!folder.isFolder) {
    return null
  }
  return (folder.children ?? []).find((child) => (
    !child.isFolder && SECTION_HOME_FILE_NAMES.has(getEntryName(child.path).toLowerCase())
  )) ?? null
}

function getSiblingDocumentPath(folderPath: string, nodeMap: Map<string, WorkspaceFileNode>): string | null {
  for (const extension of DOCUMENT_EXTENSIONS) {
    const candidate = `${normalizePath(folderPath)}${extension}`
    if (nodeMap.get(candidate)?.isFolder === false) {
      return candidate
    }
  }
  return null
}

function findChildContainerPathForDocument(path: string, nodeMap: Map<string, WorkspaceFileNode>): string | null {
  const stem = stripDocumentExtension(path)
  return nodeMap.get(stem)?.isFolder === true ? stem : null
}

function resolveSourcePath(input: {
  node: WorkspaceFileNode
  governance: DocumentIndexPathGovernance
  nodeMap: Map<string, WorkspaceFileNode>
}): string {
  if (!input.node.isFolder) {
    return input.node.path
  }
  if (input.governance.override?.role === 'child-container' || input.governance.override?.role === 'virtual-group') {
    return input.node.path
  }
  const overrideDocumentPath = normalizePath(input.governance.override?.documentPath)
  if (overrideDocumentPath) {
    return overrideDocumentPath
  }
  if (getSiblingDocumentPath(input.node.path, input.nodeMap) && input.governance.override?.role !== 'page-folder') {
    return input.node.path
  }
  const homeFile = findSectionHomeFile(input.node)
  return homeFile?.path ?? input.node.path
}

function resolveChildContainerPath(input: {
  node: WorkspaceFileNode
  governance: DocumentIndexPathGovernance
  nodeMap: Map<string, WorkspaceFileNode>
}): string | undefined {
  const overrideChildContainerPath = normalizePath(input.governance.override?.childContainerPath)
  if (overrideChildContainerPath) {
    return overrideChildContainerPath
  }
  if (input.node.isFolder) {
    return input.node.path
  }
  return findChildContainerPathForDocument(input.node.path, input.nodeMap) ?? undefined
}

function resolveFolderRole(input: {
  node: WorkspaceFileNode
  governance: DocumentIndexPathGovernance
  nodeMap: Map<string, WorkspaceFileNode>
}): Pick<DocumentIndexGovernanceNodeViewModel, 'folderRole' | 'folderRoleReason'> {
  if (!input.node.isFolder) {
    return {
      folderRole: 'document',
      folderRoleReason: 'file document',
    }
  }

  if (input.governance.override?.role) {
    return {
      folderRole: input.governance.override.role,
      folderRoleReason: 'overrides.role',
    }
  }

  if (getSiblingDocumentPath(input.node.path, input.nodeMap)) {
    return {
      folderRole: 'child-container',
      folderRoleReason: 'sibling document with same stem',
    }
  }

  if (findSectionHomeFile(input.node) || normalizePath(input.governance.override?.documentPath)) {
    return {
      folderRole: 'page-folder',
      folderRoleReason: 'section home document',
    }
  }

  return {
    folderRole: 'virtual-group',
    folderRoleReason: 'folder groups indexed descendants',
  }
}

function resolveParent(input: {
  node: WorkspaceFileNode
  folderRole: DocumentIndexGovernanceNodeViewModel['folderRole']
  nodeMap: Map<string, WorkspaceFileNode>
}): Pick<DocumentIndexGovernanceNodeViewModel, 'parentPath' | 'parentReason'> {
  const path = normalizePath(input.node.path)
  const parentPath = getParentPath(path)
  if (!parentPath) {
    return {
      parentPath: null,
      parentReason: 'workspace root',
    }
  }

  const parentFolder = input.nodeMap.get(parentPath)
  const siblingDocumentPath = parentFolder?.isFolder
    ? getSiblingDocumentPath(parentPath, input.nodeMap)
    : null
  if (siblingDocumentPath && path !== siblingDocumentPath) {
    return {
      parentPath: siblingDocumentPath,
      parentReason: 'foo.md + foo/ child-container',
    }
  }

  if (SECTION_HOME_FILE_NAMES.has(getEntryName(path).toLowerCase())) {
    return {
      parentPath,
      parentReason: 'section home file',
    }
  }

  if (input.folderRole === 'child-container') {
    const ownSiblingDocumentPath = getSiblingDocumentPath(path, input.nodeMap)
    if (ownSiblingDocumentPath) {
      return {
        parentPath: ownSiblingDocumentPath,
        parentReason: 'folder is child container for sibling document',
      }
    }
  }

  return {
    parentPath,
    parentReason: 'filesystem parent',
  }
}

function resolveIndexed(input: {
  node: WorkspaceFileNode
  governance: DocumentIndexPathGovernance
  sourcePath: string
  rootKind: DocumentIndexGovernanceRootKind | null
}): Pick<DocumentIndexGovernanceNodeViewModel, 'isIndexed' | 'indexReason'> {
  if (input.governance.isExcluded) {
    return {
      isIndexed: false,
      indexReason: 'excluded by manifest or override',
    }
  }
  if (input.node.isFolder) {
    if (input.rootKind) {
      return {
        isIndexed: true,
        indexReason: `${input.rootKind} root rule`,
      }
    }
    return {
      isIndexed: true,
      indexReason: 'folder contains indexed descendants',
    }
  }
  if (input.governance.isIndexed) {
    return {
      isIndexed: true,
      indexReason: input.governance.rule?.path
        ? `matched root ${input.governance.rule.path}`
        : 'matched workspace root',
    }
  }
  if (!isDocumentLikePath(input.sourcePath)) {
    return {
      isIndexed: false,
      indexReason: 'file extension is not indexed as a document',
    }
  }
  return {
    isIndexed: false,
    indexReason: 'no document index rule matched',
  }
}

function resolveContext(input: {
  governance: DocumentIndexPathGovernance
  isIndexed: boolean
}): Pick<DocumentIndexGovernanceNodeViewModel, 'contextStatus' | 'contextReason'> {
  if (input.governance.isExcludedContext) {
    return {
      contextStatus: 'excluded',
      contextReason: 'contextPolicies.excluded',
    }
  }
  if (input.governance.isPinnedContext) {
    return {
      contextStatus: 'pinned',
      contextReason: 'contextPolicies.pinned',
    }
  }
  if (input.isIndexed) {
    return {
      contextStatus: 'searchable',
      contextReason: 'indexed document can be searched or recalled',
    }
  }
  return {
    contextStatus: 'unindexed',
    contextReason: 'not included in document index',
  }
}

function createReasons(input: {
  node: DocumentIndexGovernanceNodeViewModel
  governance: DocumentIndexPathGovernance
}): DocumentIndexGovernanceReason[] {
  return [
    {
      key: 'source',
      label: 'Source path',
      value: input.node.sourcePath,
      source: input.node.sourcePath === input.node.path ? 'filesystem' : 'derived',
    },
    {
      key: 'parent',
      label: 'Parent inference',
      value: input.node.parentPath
        ? `${input.node.parentPath} (${input.node.parentReason})`
        : input.node.parentReason,
      source: 'derived',
    },
    {
      key: 'folder-role',
      label: 'Folder role',
      value: `${input.node.folderRole} (${input.node.folderRoleReason})`,
      source: input.governance.override?.role ? 'override' : 'derived',
    },
    {
      key: 'index',
      label: 'Index state',
      value: `${input.node.isIndexed ? 'indexed' : 'not indexed'} (${input.node.indexReason})`,
      source: input.governance.isExcluded ? 'override' : 'manifest',
    },
    {
      key: 'context',
      label: 'Agent context',
      value: `${input.node.contextStatus} (${input.node.contextReason})`,
      source: input.node.contextStatus === 'pinned' || input.node.contextStatus === 'excluded'
        ? 'context-policy'
        : 'derived',
    },
    ...input.node.diagnostics.map((diagnostic) => ({
      key: `diagnostic:${diagnostic.id}`,
      label: diagnostic.title,
      value: diagnostic.detail,
      source: 'diagnostic' as const,
    })),
  ]
}

export function createDocumentIndexGovernanceViewModel(input: {
  nodes: readonly WorkspaceFileNode[]
  manifest: DocumentIndexManifest
}): DocumentIndexGovernanceViewModel {
  const nodeMap = collectNodeMap(input.nodes)
  const diagnostics = collectDocumentIndexDiagnostics([...input.nodes], input.manifest)
  const diagnosticsByPath: Record<string, DocumentIndexDiagnostic[]> = {}
  for (const diagnostic of diagnostics) {
    const path = normalizePath(diagnostic.path)
    diagnosticsByPath[path] = [
      ...(diagnosticsByPath[path] ?? []),
      diagnostic,
    ]
  }

  const nodes = flattenNodes(input.nodes).map((node): DocumentIndexGovernanceNodeViewModel => {
    const path = normalizePath(node.path)
    const governance = getDocumentIndexPathGovernance(input.manifest, path)
    const sourcePath = resolveSourcePath({ node, governance, nodeMap })
    const childContainerPath = resolveChildContainerPath({ node, governance, nodeMap })
    const role = resolveFolderRole({ node, governance, nodeMap })
    const parent = resolveParent({ node, folderRole: role.folderRole, nodeMap })
    const indexed = resolveIndexed({
      node,
      governance,
      sourcePath,
      rootKind: governance.rootKind,
    })
    const context = resolveContext({
      governance,
      isIndexed: indexed.isIndexed,
    })
    const model: DocumentIndexGovernanceNodeViewModel = {
      path,
      name: node.name,
      isFolder: node.isFolder,
      sourcePath,
      ...parent,
      ...role,
      rootKind: governance.rootKind,
      ...(governance.rootPath ? { rootPath: governance.rootPath } : {}),
      ...indexed,
      isExcluded: governance.isExcluded,
      ...context,
      ...(node.isFolder && sourcePath !== path ? { documentPath: sourcePath } : {}),
      ...(childContainerPath ? { childContainerPath } : {}),
      diagnostics: diagnosticsByPath[path] ?? [],
      reasons: [],
    }
    return {
      ...model,
      reasons: createReasons({ node: model, governance }),
    }
  })
  const nodesByPath = Object.fromEntries(nodes.map((node) => [node.path, node]))
  const diagnosticPaths = new Set(diagnostics.map((diagnostic) => normalizePath(diagnostic.path)))

  return {
    nodes,
    nodesByPath,
    diagnostics,
    summary: {
      totalNodes: nodes.length,
      indexedNodes: nodes.filter((node) => node.isIndexed).length,
      excludedNodes: nodes.filter((node) => node.isExcluded || node.contextStatus === 'excluded').length,
      pinnedContextNodes: nodes.filter((node) => node.contextStatus === 'pinned').length,
      managedRootNodes: nodes.filter((node) => node.rootKind === 'managed').length,
      linkedRootNodes: nodes.filter((node) => node.rootKind === 'linked').length,
      diagnosticNodes: [...diagnosticPaths].filter(Boolean).length,
    },
  }
}
