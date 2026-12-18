// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import {
  DOCUMENT_INDEX_MANIFEST_PATH,
  getDocumentIndexPathGovernance,
  parseDocumentIndexManifest,
  type DocumentIndexManagedRootRule,
  type DocumentIndexRootRule,
} from '@shared/documents/documentIndex'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type {
  HostAuthorizedPathIdentity,
  WorkspaceFilesystemAuthorityPort,
} from '../files/workspace-filesystem-authority-port'
import {
  invalidateDocumentContextProjectionCache,
  normalizeDocumentContextPath,
} from './document-context-policies'
import { documentIndexReadByteLength } from './document-workspace-read-lease'

const DOCUMENT_OUTPUT_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.txt'])
const GENERATED_OUTPUT_ROOTS = new Set(['export', 'exports', 'generated', 'output', 'outputs'])
const DOCUMENT_OUTPUT_ROOT_EXTENSIONS = ['.md', '.markdown', '.mdx', '.txt']
const DOCUMENT_OUTPUT_SCAN_MAX_DEPTH = 64
const DOCUMENT_OUTPUT_SCAN_MAX_ENTRIES = 200_000
const DOCUMENT_OUTPUT_SCAN_MAX_DOCUMENTS = 50_000

export interface DocumentOutputRegistrationOptions {
  registerDocument?: boolean
  documentRoot?: string
  documentRootLabel?: string
  documentDomain?: string
}

export interface DocumentOutputRegistrationResult {
  attempted: boolean
  registered: boolean
  mode: 'explicit' | 'auto'
  path: string
  rootPath?: string
  relativeManifestPath?: string
  alreadyIndexed?: boolean
  contentCopied?: false
  matchedDocumentCount?: number
  samplePaths?: string[]
  scanWarning?: string
  reason?: string
}

export interface AuthorizedDocumentOutputTarget {
  readonly context: Readonly<ToolExecutionContext>
  readonly target: Readonly<ResolvedToolExecutionPath>
  readonly expectedIdentity: Readonly<HostAuthorizedPathIdentity>
  readonly filesystemAuthority: WorkspaceFilesystemAuthorityPort
}

export interface RegisterExistingDocumentOutputInput {
  readonly workspaceRoot: string
  readonly targetPath: string
  readonly options?: Omit<DocumentOutputRegistrationOptions, 'registerDocument'>
  readonly authority: AuthorizedDocumentOutputTarget
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function getExtension(relativePath: string): string {
  const entryName = normalizeDocumentContextPath(relativePath).split('/').filter(Boolean).at(-1) ?? ''
  const dotIndex = entryName.lastIndexOf('.')
  return dotIndex >= 0 ? entryName.slice(dotIndex).toLowerCase() : ''
}

function getParentPath(relativePath: string): string {
  const parts = normalizeDocumentContextPath(relativePath).split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function isSameOrDescendant(parentPath: string, candidatePath: string): boolean {
  const parent = normalizeDocumentContextPath(parentPath).toLowerCase()
  const candidate = normalizeDocumentContextPath(candidatePath).toLowerCase()
  return Boolean(parent) && (candidate === parent || candidate.startsWith(`${parent}/`))
}

function isInternalWorkspacePath(relativePath: string): boolean {
  const firstSegment = normalizeDocumentContextPath(relativePath).split('/').filter(Boolean)[0]?.toLowerCase()
  return firstSegment === '.hongbaoshu' || firstSegment === '.git'
}

function pathLooksLikeGeneratedDocumentOutput(relativePath: string): boolean {
  const firstSegment = normalizeDocumentContextPath(relativePath).split('/').filter(Boolean)[0]?.toLowerCase()
  return Boolean(firstSegment && GENERATED_OUTPUT_ROOTS.has(firstSegment))
}

function deriveRootLabel(rootPath: string): string {
  return normalizeDocumentContextPath(rootPath).split('/').filter(Boolean).at(-1) || 'Agent outputs'
}

function withOutputRoot(rows: unknown, defaults: Array<{ path: string }>, rule: DocumentIndexRootRule | DocumentIndexManagedRootRule): unknown[] {
  const items: unknown[] = Array.isArray(rows) ? rows.slice() : defaults.slice()
  const index = items.findIndex((item) => item && typeof item === 'object' && 'path' in item
    && typeof item.path === 'string' && normalizeDocumentContextPath(item.path).toLowerCase() === rule.path.toLowerCase())
  if (index < 0) items.push(rule)
  else items[index] = { ...items[index] as object, ...rule }
  return items
}

function sameStableIdentity(
  left: Readonly<HostAuthorizedPathIdentity>,
  right: Readonly<HostAuthorizedPathIdentity>,
): boolean {
  return left.deviceId === right.deviceId
    && left.fileId === right.fileId
    && left.birthtimeNs === right.birthtimeNs
    && left.modifiedAtNs === right.modifiedAtNs
    && left.byteLength === right.byteLength
    && left.linkCount === right.linkCount
    && left.mode === right.mode
    && left.kind === right.kind
}

function sameResolvedPath(
  authority: WorkspaceFilesystemAuthorityPort,
  left: Readonly<ResolvedToolExecutionPath>,
  right: Readonly<ResolvedToolExecutionPath>,
): boolean {
  return authority.normalizeFilesystemPathForComparison(left.absolutePath)
      === authority.normalizeFilesystemPathForComparison(right.absolutePath)
    && authority.normalizeFilesystemPathForComparison(left.scopeRoot)
      === authority.normalizeFilesystemPathForComparison(right.scopeRoot)
    && left.scopeRelativePath === right.scopeRelativePath
    && left.insideWorkspace === right.insideWorkspace
}

function requireCurrentIdentity(input: Readonly<{
  authority: AuthorizedDocumentOutputTarget
  target: Readonly<ResolvedToolExecutionPath>
  expectedIdentity: Readonly<HostAuthorizedPathIdentity>
  allowedKinds: readonly HostAuthorizedPathIdentity['kind'][]
  reasonCode: string
}>): HostAuthorizedPathIdentity {
  const currentTarget = input.authority.filesystemAuthority.resolvePathWithinToolExecutionContext(
    input.authority.context,
    input.target.absolutePath,
    'read',
  )
  if (!sameResolvedPath(input.authority.filesystemAuthority, input.target, currentTarget)) {
    throw new Error(input.reasonCode)
  }
  const currentIdentity = input.authority.filesystemAuthority.captureHostReadablePathIdentity({
    context: input.authority.context,
    target: currentTarget,
    allowedKinds: input.allowedKinds,
  })
  if (!sameStableIdentity(input.expectedIdentity, currentIdentity)) {
    throw new Error(input.reasonCode)
  }
  return currentIdentity
}

function countDocumentFiles(input: Readonly<{
  rootTarget: Readonly<ResolvedToolExecutionPath>
  rootIdentity: Readonly<HostAuthorizedPathIdentity>
  authority: AuthorizedDocumentOutputTarget
}>): {
  matchedDocumentCount: number
  samplePaths: string[]
  scanWarning?: string
} {
  const samplePaths: string[] = []
  let matchedDocumentCount = 0
  let visitedEntries = 0
  let scanWarning: string | undefined

  const walk = (
    target: Readonly<ResolvedToolExecutionPath>,
    expectedIdentity: Readonly<HostAuthorizedPathIdentity>,
    depth: number,
    isRoot: boolean,
  ) => {
    if (depth > DOCUMENT_OUTPUT_SCAN_MAX_DEPTH) {
      scanWarning ??= 'document_output_scan_budget_exceeded'
      return
    }
    const remainingEntries = DOCUMENT_OUTPUT_SCAN_MAX_ENTRIES - visitedEntries
    if (remainingEntries <= 0 || matchedDocumentCount >= DOCUMENT_OUTPUT_SCAN_MAX_DOCUMENTS) {
      scanWarning ??= 'document_output_scan_budget_exceeded'
      return
    }
    let snapshot: ReturnType<WorkspaceFilesystemAuthorityPort['readHostReadableDirectorySnapshot']>
    try {
      snapshot = input.authority.filesystemAuthority.readHostReadableDirectorySnapshot({
        context: input.authority.context,
        target,
        expectedIdentity,
        maxEntries: remainingEntries,
      })
    } catch (error) {
      if (isRoot) throw error
      scanWarning ??= 'document_output_scan_failed'
      return
    }
    if (snapshot.truncated) {
      scanWarning ??= 'document_output_scan_budget_exceeded'
    }
    for (const entry of snapshot.entries) {
      visitedEntries += 1
      if (visitedEntries > DOCUMENT_OUTPUT_SCAN_MAX_ENTRIES) {
        scanWarning ??= 'document_output_scan_budget_exceeded'
        break
      }
      if (entry.name === '.git' || entry.name === '.hongbaoshu' || entry.name === 'node_modules') {
        continue
      }
      if (entry.identity.kind === 'directory') {
        walk(entry.target, entry.identity, depth + 1, false)
        continue
      }
      if (!DOCUMENT_OUTPUT_EXTENSIONS.has(getExtension(entry.name))) continue
      if (matchedDocumentCount >= DOCUMENT_OUTPUT_SCAN_MAX_DOCUMENTS) {
        scanWarning ??= 'document_output_scan_budget_exceeded'
        break
      }
      matchedDocumentCount += 1
      if (samplePaths.length < 10) {
        samplePaths.push(entry.target.scopeRelativePath.replace(/\\/gu, '/'))
      }
    }
    requireCurrentIdentity({
      authority: input.authority,
      target,
      expectedIdentity,
      allowedKinds: ['directory'],
      reasonCode: 'document_output_scan_directory_changed',
    })
  }

  try {
    walk(input.rootTarget, input.rootIdentity, 0, true)
    return {
      matchedDocumentCount,
      samplePaths,
      ...(scanWarning ? { scanWarning } : {}),
    }
  } catch {
    return { matchedDocumentCount, samplePaths, scanWarning: 'document_output_scan_failed' }
  }
}

function readDocumentOutputManifest(
  authority: AuthorizedDocumentOutputTarget,
  target: Readonly<ResolvedToolExecutionPath>,
  expectedIdentity: Readonly<HostAuthorizedPathIdentity> | null,
): Record<string, unknown> | null {
  if (!expectedIdentity) return null
  if (expectedIdentity.kind !== 'file') throw new Error('document_output_manifest_not_file')
  const buffer = authority.filesystemAuthority.readHostReadableFile({
    context: authority.context,
    target,
    expectedIdentity,
    maxBytes: documentIndexReadByteLength(expectedIdentity.byteLength),
  })
  const parsed: unknown = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/u, ''))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('document_output_manifest_invalid')
  }
  if (!('version' in parsed) || parsed.version !== 1) throw new Error('document_index_version_unsupported')
  return parsed as Record<string, unknown>
}

function boundedDocumentOutputManifestError(error: unknown): string | null {
  if (!(error instanceof Error)) return 'document_output_manifest_read_failed'
  if (error instanceof SyntaxError) return 'document_output_manifest_invalid'
  return [
    'document_output_manifest_not_file',
    'document_output_manifest_invalid',
    'document_index_version_unsupported',
    'document_index_memory_unavailable',
  ].includes(error.message)
    ? error.message
    : null
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function captureOptionalMutationIdentity(input: Readonly<{
  authority: AuthorizedDocumentOutputTarget
  target: Readonly<ResolvedToolExecutionPath>
  allowedKinds: readonly HostAuthorizedPathIdentity['kind'][]
}>): HostAuthorizedPathIdentity | null {
  try {
    return input.authority.filesystemAuthority.captureHostAuthorizedPathIdentity({
      context: input.authority.context,
      target: input.target,
      allowedKinds: input.allowedKinds,
    })
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw error
  }
}

function resolveAuthorizedRoot(input: Readonly<{
  normalizedTargetPath: string
  options: Omit<DocumentOutputRegistrationOptions, 'registerDocument'>
  authority: AuthorizedDocumentOutputTarget
}>): {
  rootPath: string
  rootTarget: ResolvedToolExecutionPath
  rootIdentity: HostAuthorizedPathIdentity
  validationReason?: string
} {
  const targetIdentity = input.authority.expectedIdentity
  if (targetIdentity.kind === 'directory') {
    return {
      rootPath: input.normalizedTargetPath,
      rootTarget: input.authority.target,
      rootIdentity: targetIdentity,
    }
  }
  const rootPath = normalizeDocumentContextPath(input.options.documentRoot)
    || getParentPath(input.normalizedTargetPath)
  if (!DOCUMENT_OUTPUT_EXTENSIONS.has(getExtension(input.normalizedTargetPath))) {
    return { rootPath, rootTarget: input.authority.target, rootIdentity: targetIdentity, validationReason: 'not_document_file' }
  }
  if (rootPath && !isSameOrDescendant(rootPath, input.normalizedTargetPath)) {
    return {
      rootPath,
      rootTarget: input.authority.target,
      rootIdentity: targetIdentity,
      validationReason: 'document_root_must_contain_output_path',
    }
  }
  const rootTarget = input.authority.filesystemAuthority.resolvePathWithinToolExecutionContext(
    input.authority.context,
    rootPath || '.',
    'read',
  )
  const rootIdentity = input.authority.filesystemAuthority.captureHostReadablePathIdentity({
    context: input.authority.context,
    target: rootTarget,
    allowedKinds: ['directory'],
  })
  return { rootPath, rootTarget, rootIdentity }
}

function revalidateDocumentOutputTargets(input: Readonly<{
  authority: AuthorizedDocumentOutputTarget
  rootTarget: Readonly<ResolvedToolExecutionPath>
  rootIdentity: Readonly<HostAuthorizedPathIdentity>
}>): void {
  requireCurrentIdentity({
    authority: input.authority,
    target: input.authority.target,
    expectedIdentity: input.authority.expectedIdentity,
    allowedKinds: [input.authority.expectedIdentity.kind],
    reasonCode: 'document_output_target_changed',
  })
  requireCurrentIdentity({
    authority: input.authority,
    target: input.rootTarget,
    expectedIdentity: input.rootIdentity,
    allowedKinds: ['directory'],
    reasonCode: 'document_output_root_changed',
  })
}

function ensureDocumentSidecarDirectory(input: Readonly<{
  workspaceRoot: string
  authority: AuthorizedDocumentOutputTarget
}>): ResolvedToolExecutionPath {
  const target = input.authority.filesystemAuthority.resolvePathWithinToolExecutionContext(
    input.authority.context,
    path.join(input.workspaceRoot, path.posix.dirname(DOCUMENT_INDEX_MANIFEST_PATH)),
    'write',
  )
  const existing = captureOptionalMutationIdentity({
    authority: input.authority,
    target,
    allowedKinds: ['directory'],
  })
  if (!existing) {
    input.authority.filesystemAuthority.createHostAuthorizedDirectory({
      context: input.authority.context,
      target,
    })
  }
  const currentIdentity = input.authority.filesystemAuthority.captureHostAuthorizedPathIdentity({
    context: input.authority.context,
    target,
    allowedKinds: ['directory'],
  })
  if (existing && !sameStableIdentity(existing, currentIdentity)) {
    throw new Error('document_output_manifest_parent_changed')
  }
  return input.authority.filesystemAuthority.resolvePathWithinToolExecutionContext(
    input.authority.context,
    target.absolutePath,
    'write',
  )
}

function upsertDocumentManagedRoot(input: Readonly<{
  workspaceRoot: string
  rootPath: string
  rootTarget: Readonly<ResolvedToolExecutionPath>
  rootIdentity: Readonly<HostAuthorizedPathIdentity>
  targetPath: string
  mode: DocumentOutputRegistrationResult['mode']
  label?: string
  domain?: string
  authority: AuthorizedDocumentOutputTarget
}>): DocumentOutputRegistrationResult {
  const normalizedRootPath = normalizeDocumentContextPath(input.rootPath)
  const normalizedTargetPath = normalizeDocumentContextPath(input.targetPath)
  const stats = input.rootIdentity.kind === 'directory'
    ? countDocumentFiles({
        rootTarget: input.rootTarget,
        rootIdentity: input.rootIdentity,
        authority: input.authority,
      })
    : {
        matchedDocumentCount: DOCUMENT_OUTPUT_EXTENSIONS.has(getExtension(normalizedTargetPath)) ? 1 : 0,
        samplePaths: DOCUMENT_OUTPUT_EXTENSIONS.has(getExtension(normalizedTargetPath)) ? [normalizedTargetPath] : [],
      }
  const baseResult: DocumentOutputRegistrationResult = {
    attempted: true,
    registered: false,
    mode: input.mode,
    path: normalizedTargetPath,
    rootPath: normalizedRootPath,
    relativeManifestPath: DOCUMENT_INDEX_MANIFEST_PATH,
    contentCopied: false,
    ...stats,
  }
  if (!normalizedRootPath) return { ...baseResult, reason: 'workspace_root_not_supported' }
  if (isInternalWorkspacePath(normalizedRootPath)) {
    return { ...baseResult, reason: 'internal_workspace_state_not_allowed' }
  }

  revalidateDocumentOutputTargets(input)
  ensureDocumentSidecarDirectory({ workspaceRoot: input.workspaceRoot, authority: input.authority })
  revalidateDocumentOutputTargets(input)
  const manifestTarget = input.authority.filesystemAuthority.resolvePathWithinToolExecutionContext(
    input.authority.context,
    path.join(input.workspaceRoot, DOCUMENT_INDEX_MANIFEST_PATH),
    'write',
  )
  const manifestIdentity = captureOptionalMutationIdentity({
    authority: input.authority,
    target: manifestTarget,
    allowedKinds: ['file'],
  })
  let rawManifest: Record<string, unknown> | null
  try {
    rawManifest = readDocumentOutputManifest(
      input.authority,
      manifestTarget,
      manifestIdentity,
    )
  } catch (error) {
    const reason = boundedDocumentOutputManifestError(error)
    if (!reason) throw error
    return { ...baseResult, reason }
  }
  const manifest = parseDocumentIndexManifest(rawManifest ? JSON.stringify(rawManifest) : null)
  const governance = getDocumentIndexPathGovernance(manifest, normalizedTargetPath)
  if (governance.isIndexed) {
    return {
      ...baseResult,
      rootPath: governance.rootPath ?? normalizedRootPath,
      alreadyIndexed: true,
      reason: 'already_indexed',
    }
  }
  if (governance.isExcluded) return { ...baseResult, reason: 'excluded_by_document_index' }

  const existingManagedRoot = manifest.managedRoots.find((root) => (
    normalizeDocumentContextPath(root.path).toLowerCase() === normalizedRootPath.toLowerCase()
  ))
  if (existingManagedRoot?.include === false) return { ...baseResult, reason: 'managed_root_excluded' }

  const managedRoot: DocumentIndexManagedRootRule = {
    ...(existingManagedRoot ?? {}),
    path: normalizedRootPath,
    default: existingManagedRoot?.default ?? false,
    createMode: existingManagedRoot?.createMode ?? 'file-with-child-folder',
    domain: existingManagedRoot?.domain ?? input.domain ?? 'agent-output',
    role: existingManagedRoot?.role ?? 'knowledge-root',
    label: existingManagedRoot?.label ?? input.label ?? deriveRootLabel(normalizedRootPath),
    visible: existingManagedRoot?.visible ?? true,
    attachToRoot: existingManagedRoot?.attachToRoot ?? true,
    extensions: existingManagedRoot?.extensions ?? DOCUMENT_OUTPUT_ROOT_EXTENSIONS,
    include: true,
  }
  const rootRule: DocumentIndexRootRule = {
    path: normalizedRootPath,
    mode: 'recursive',
    domain: managedRoot.domain,
    role: managedRoot.role,
    label: managedRoot.label,
    visible: managedRoot.visible,
    attachToRoot: managedRoot.attachToRoot,
    extensions: managedRoot.extensions,
    include: true,
  }
  if (rawManifest && ['managedRoots', 'roots'].some(key => rawManifest[key] !== undefined && !Array.isArray(rawManifest[key]))) {
    return { ...baseResult, reason: 'document_index_version_unsupported' }
  }
  const nextManifest = {
    ...manifest,
    ...rawManifest,
    managedRoots: withOutputRoot(rawManifest?.managedRoots, manifest.managedRoots, managedRoot),
    roots: withOutputRoot(rawManifest?.roots, manifest.roots, rootRule),
    updatedAt: new Date().toISOString(),
  }

  revalidateDocumentOutputTargets(input)
  input.authority.filesystemAuthority.writeHostAuthorizedFile({
    context: input.authority.context,
    target: manifestTarget,
    expectedIdentity: manifestIdentity,
    newFileModePolicy: 'private',
    content: `${JSON.stringify(nextManifest, null, 2)}\n`,
  })
  invalidateDocumentContextProjectionCache(input.workspaceRoot)
  return { ...baseResult, registered: true }
}

export function readDocumentOutputRegistrationOptions(input: Record<string, unknown>): DocumentOutputRegistrationOptions {
  return {
    registerDocument: readOptionalBoolean(input.registerDocument)
      ?? readOptionalBoolean(input.register_document)
      ?? readOptionalBoolean(input.addToDocuments)
      ?? readOptionalBoolean(input.add_to_documents),
    documentRoot: readOptionalString(input.documentRoot)
      ?? readOptionalString(input.document_root)
      ?? readOptionalString(input.managedRoot)
      ?? readOptionalString(input.managed_root),
    documentRootLabel: readOptionalString(input.documentRootLabel)
      ?? readOptionalString(input.document_root_label)
      ?? readOptionalString(input.documentLabel)
      ?? readOptionalString(input.document_label),
    documentDomain: readOptionalString(input.documentDomain)
      ?? readOptionalString(input.document_domain),
  }
}

export function registerExistingDocumentOutput(
  input: RegisterExistingDocumentOutputInput,
): DocumentOutputRegistrationResult {
  const normalizedTargetPath = normalizeDocumentContextPath(input.targetPath)
  const baseResult: DocumentOutputRegistrationResult = {
    attempted: true,
    registered: false,
    mode: 'explicit',
    path: normalizedTargetPath,
  }
  if (!normalizedTargetPath) return { ...baseResult, reason: 'path_required' }
  if (isInternalWorkspacePath(normalizedTargetPath)) {
    return { ...baseResult, reason: 'internal_workspace_state_not_allowed' }
  }
  if (!input.authority.context.workspaceRoot) {
    return { ...baseResult, reason: 'document_output_authority_required' }
  }
  const canonicalWorkspaceRoot = input.authority.filesystemAuthority
    .normalizeFilesystemPathForComparison(input.authority.context.workspaceRoot)
  if (
    canonicalWorkspaceRoot
      !== input.authority.filesystemAuthority.normalizeFilesystemPathForComparison(input.workspaceRoot)
    || input.authority.target.scopeRelativePath.replace(/\\/gu, '/') !== normalizedTargetPath
  ) return { ...baseResult, reason: 'document_output_authority_mismatch' }

  try {
    requireCurrentIdentity({
      authority: input.authority,
      target: input.authority.target,
      expectedIdentity: input.authority.expectedIdentity,
      allowedKinds: ['file', 'directory'],
      reasonCode: 'document_output_target_changed',
    })
    const root = resolveAuthorizedRoot({
      normalizedTargetPath,
      options: input.options ?? {},
      authority: input.authority,
    })
    if (root.validationReason) {
      return { ...baseResult, rootPath: root.rootPath, reason: root.validationReason }
    }
    return upsertDocumentManagedRoot({
      workspaceRoot: input.workspaceRoot,
      rootPath: root.rootPath,
      rootTarget: root.rootTarget,
      rootIdentity: root.rootIdentity,
      targetPath: normalizedTargetPath,
      mode: 'explicit',
      label: input.options?.documentRootLabel,
      domain: input.options?.documentDomain,
      authority: input.authority,
    })
  } catch (error) {
    return {
      ...baseResult,
      reason: error instanceof Error ? error.message : 'document_output_registration_failed',
    }
  }
}

/**
 * Legacy auto-registration has no exact captured target and therefore performs
 * no filesystem work. Callers must use registerExistingDocumentOutput with a
 * Main-issued target binding.
 */
export function maybeRegisterDocumentOutput(
  _workspaceRoot: string,
  relativePath: string,
  options: DocumentOutputRegistrationOptions = {},
  _hostExecutionContext?: ToolExecutionContext | null,
): DocumentOutputRegistrationResult | null {
  const normalizedPath = normalizeDocumentContextPath(relativePath)
  if (!normalizedPath) return null
  const isDocumentFile = DOCUMENT_OUTPUT_EXTENSIONS.has(getExtension(normalizedPath))
  const shouldRegister = options.registerDocument
    ?? (isDocumentFile && pathLooksLikeGeneratedDocumentOutput(normalizedPath))
  if (!shouldRegister) return null
  return {
    attempted: true,
    registered: false,
    mode: options.registerDocument === true ? 'explicit' : 'auto',
    path: normalizedPath,
    reason: 'document_output_authority_required',
  }
}
