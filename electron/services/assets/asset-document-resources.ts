// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { AssetInventoryEntry, AssetInventoryResult, AssetKind, PromptModuleAsset, SkillAsset } from '@shared/assets/assetContracts'
import { parseAssetDocumentResourceHref, type AssetDocumentResource, type AssetDocumentSource } from '@shared/assets/assetDocumentResources'
import { detectPreviewMimeTypeFromSignature, inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import type { ExtensionManager } from '../extensions/extension-manager'
import { createMainOwnedWorkspaceAssetScanLease } from '../workspace/assets/workspace-asset-scan-authority'
import { WorkspaceRegistryService } from '../workspace/registry/workspace-registry-service'
import { resolveCurrentMainProvisionedSessionWorktreeBinding } from '../tools/permissions/session-workspace-root-selection'
import { createChatWorkspaceAssetAuthorityIssuer } from '../chat/dispatch/chat-workspace-execution-context'
import { createMainOwnedWorkspaceFilesystemAuthorityPort } from '../workspace/files/workspace-filesystem-authority-composition'
import { withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { directSkillAssetFromMarkdown } from '../workspace/assets/asset-scanner'

type Entry = AssetInventoryEntry<SkillAsset | PromptModuleAsset>
export interface AssetDocumentResourcePorts {
  readInventory(input: { kinds: AssetKind[]; fresh: true; workspacePath?: string | null; sessionId?: string | null }): Promise<AssetInventoryResult>
  manager(): ExtensionManager
  openPath(absolutePath: string): Promise<string | void>
}
interface ResourceFile { absolutePath: string; readBytes(): Buffer | Promise<Buffer> }

function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }

function normalize(value: string): string {
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  const trimmed = resolved === root ? root : resolved.replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function within(root: string, target: string): boolean {
  const normRoot = normalize(root)
  const normTarget = normalize(target)
  const relative = process.platform === 'win32'
    ? path.win32.relative(normRoot, normTarget)
    : path.posix.relative(normRoot, normTarget)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function requireWithin(root: string, target: string): void {
  if (!within(root, target)) throw new Error('asset_document_resource_outside_root')
}

function rebaseOntoCanonicalRoot(rawRoot: string, canonicalRoot: string, candidatePath: string): string {
  if (within(rawRoot, candidatePath)) {
    const rel = path.relative(path.resolve(rawRoot), path.resolve(candidatePath))
    if (rel === '') return canonicalRoot
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return path.join(canonicalRoot, rel)
    }
  }
  return path.resolve(candidatePath)
}

function sourceOf(value: unknown, stored = false): AssetDocumentSource {
  if (!record(value) || Object.keys(value).some(key => !['kind', 'id', 'scope', 'installationId', 'workspacePath', ...(stored ? [] : ['sessionId'])].includes(key))
    || !['skill', 'prompt-module'].includes(String(value.kind)) || typeof value.id !== 'string' || !value.id.trim()
    || !['profile', 'workspace', 'system'].includes(String(value.scope))
    || value.installationId !== undefined && (typeof value.installationId !== 'string' || !value.installationId)
    || value.workspacePath !== undefined && value.workspacePath !== null && (typeof value.workspacePath !== 'string' || !path.isAbsolute(value.workspacePath))
    || value.sessionId !== undefined && value.sessionId !== null && (typeof value.sessionId !== 'string' || !value.sessionId)
    || value.scope === 'workspace' && !value.workspacePath
    || value.scope === 'system' && !value.installationId) throw new Error('asset_document_source_invalid')
  return value as unknown as AssetDocumentSource
}

function requestOf(payload: unknown) {
  if (!record(payload) || Object.keys(payload).some(key => key !== 'source' && key !== 'href')) throw new Error('asset_document_resource_request_invalid')
  const source = sourceOf(payload.source), relative = parseAssetDocumentResourceHref(payload.href)
  return { source, relative, href: payload.href as string }
}

function sourceKey(source: AssetDocumentSource) { return JSON.stringify([source.kind, source.scope, source.id, source.installationId, source.workspacePath ? normalize(source.workspacePath) : null]) }

async function selectedSource(source: AssetDocumentSource, ports: AssetDocumentResourcePorts): Promise<{ entry: Entry; inventory: AssetInventoryResult }> {
  const inventory = await ports.readInventory({ kinds: [source.kind], fresh: true, ...(source.scope === 'workspace' ? { workspacePath: source.workspacePath, sessionId: source.sessionId } : {}) })
  const candidates = inventory.assets.filter((entry): entry is Entry => entry.scope === source.scope && entry.kind === source.kind && entry.asset.kind === source.kind && entry.asset.id === source.id
    && (source.scope !== 'system' || entry.asset.metadata?.extensionId === source.installationId))
  if (candidates.length !== 1) throw new Error(candidates.length ? 'asset_document_source_ambiguous' : 'asset_document_source_not_found')
  return { entry: candidates[0], inventory }
}

function requireUnredirected(root: string, requested: string): { target: string; stats: fs.BigIntStats } {
  const rootStats = fs.lstatSync(root)
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) throw new Error('asset_document_resource_redirect_rejected')
  const canonicalRoot = fs.realpathSync.native(root)
  const rebased = rebaseOntoCanonicalRoot(root, canonicalRoot, requested)
  requireWithin(canonicalRoot, rebased)
  const relative = path.relative(canonicalRoot, rebased)
  const segments = relative.split(path.sep).filter(Boolean)
  let current = canonicalRoot
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment)
    const stats = fs.lstatSync(current)
    if (!stats.isDirectory() || stats.isSymbolicLink() || !within(canonicalRoot, fs.realpathSync.native(current))) {
      throw new Error('asset_document_resource_redirect_rejected')
    }
  }
  const stats = fs.lstatSync(rebased, { bigint: true })
  if (!stats.isFile() || stats.isSymbolicLink() || !within(canonicalRoot, fs.realpathSync.native(rebased))) {
    throw new Error('asset_document_resource_file_link_rejected')
  }
  return { target: rebased, stats }
}

async function withProfileFile<T>(root: string, requested: string, consume: (file: ResourceFile) => Promise<T>): Promise<T> {
  const { target, stats: before } = requireUnredirected(root, requested)
  const descriptor = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true })
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('asset_document_resource_changed')
    }
    const result = await consume({ absolutePath: target, readBytes: () => fs.readFileSync(descriptor) })
    let after: fs.BigIntStats
    try {
      after = fs.lstatSync(target, { bigint: true })
    } catch {
      throw new Error('asset_document_resource_changed')
    }
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error('asset_document_resource_changed')
    }
    return result
  } finally {
    fs.closeSync(descriptor)
  }
}

function documentFile(manifestPath: string, asset: SkillAsset | PromptModuleAsset, root: string) {
  requireWithin(root, manifestPath)
  if (asset.kind === 'prompt-module') {
    if (typeof asset.inlineContent === 'string' || !asset.contentRef) throw new Error('asset_document_source_has_no_file_base')
    const bodyPath = path.resolve(path.dirname(manifestPath), asset.contentRef)
    requireWithin(root, bodyPath)
    return { bodyPath, resourceRoot: root }
  }
  const direct = path.extname(manifestPath).toLowerCase() === '.md'
  const resourceRoot = path.dirname(manifestPath)
  const bodyPath = direct ? manifestPath : path.resolve(resourceRoot, asset.entry)
  requireWithin(resourceRoot, bodyPath)
  return { bodyPath, resourceRoot }
}

function resourceBinding(asset: SkillAsset | PromptModuleAsset) {
  return JSON.stringify([asset.id, asset.kind, asset.kind === 'skill' ? asset.entry : [asset.contentRef, typeof asset.inlineContent === 'string'], asset.metadata?.documentResourceSource])
}

async function requireSelectedManifest(entry: Entry, file: ResourceFile, scope: 'profile' | 'workspace') {
  const bytes = await file.readBytes()
  const text = bytes.toString('utf8')
  const normalizedText = text.startsWith('\uFEFF') ? text.slice(1) : text
  let current: unknown
  try {
    current = path.extname(entry.manifestPath).toLowerCase() === '.md'
      ? directSkillAssetFromMarkdown({ scope, filePath: entry.manifestPath, raw: normalizedText })
      : JSON.parse(normalizedText)
  } catch { throw new Error('asset_document_source_changed') }
  if (!record(current) || current.kind !== entry.asset.kind || resourceBinding(current as unknown as SkillAsset | PromptModuleAsset) !== resourceBinding(entry.asset)) throw new Error('asset_document_source_changed')
}

async function withSelectedResource<T>(payload: unknown, ports: AssetDocumentResourcePorts, consume: (file: ResourceFile) => Promise<T>): Promise<T> {
  const input = requestOf(payload), visited = new Set<string>()
  const follow = async (source: AssetDocumentSource): Promise<T> => {
    const key = sourceKey(source)
    if (visited.has(key)) throw new Error('asset_document_resource_source_cycle')
    visited.add(key)
    const { entry, inventory } = await selectedSource(source, ports)
    if (source.scope === 'system') {
      if (source.kind !== 'skill') throw new Error('asset_document_source_has_no_file_base')
      return ports.manager().withSkillDocumentResource(source.installationId!, source.id, input.href, consume)
    }
    if (!path.isAbsolute(entry.manifestPath)) throw new Error('asset_document_source_has_no_file_base')
    if (source.scope === 'profile') {
      const rawProfileRoot = inventory.roots.profileRoot
      const profileRoot = fs.realpathSync.native(rawProfileRoot)
      const rebasedManifestPath = rebaseOntoCanonicalRoot(rawProfileRoot, profileRoot, entry.manifestPath)
      return withProfileFile(profileRoot, rebasedManifestPath, async manifest => {
        await requireSelectedManifest(entry, manifest, 'profile')
        const origin = entry.asset.metadata?.documentResourceSource
        if (origin !== undefined) return follow(sourceOf(origin, true))
        const sourceFile = documentFile(rebasedManifestPath, entry.asset, profileRoot)
        const requested = path.resolve(path.dirname(sourceFile.bodyPath), input.relative)
        requireWithin(sourceFile.resourceRoot, requested)
        return withProfileFile(profileRoot, sourceFile.bodyPath, async () => withProfileFile(sourceFile.resourceRoot, requested, consume))
      })
    }
    const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: normalize })
    const binding = source.sessionId ? resolveCurrentMainProvisionedSessionWorktreeBinding(source.sessionId) : undefined
    const issuer = binding && normalize(binding.canonicalPath) === normalize(source.workspacePath!) ? createChatWorkspaceAssetAuthorityIssuer({ binding, sessionId: source.sessionId! }) : undefined
    const canonicalLoadWorkspaces = () => registry.loadWorkspaces().map((item) => {
      try {
        return typeof item.path === 'string' && item.path.trim()
          ? { ...item, path: fs.realpathSync.native(path.resolve(item.path)) }
          : item
      } catch {
        return item
      }
    })
    const lease = createMainOwnedWorkspaceAssetScanLease({ workspacePath: source.workspacePath, sessionId: source.sessionId, issueWorkspaceAuthority: issuer, loadWorkspaces: () => registry.loadWorkspaces() })
    const filesystem = createMainOwnedWorkspaceFilesystemAuthorityPort({ loadWorkspaces: canonicalLoadWorkspaces })
    try {
      const canonicalWorkspaceRoot = filesystem.resolvePathWithinToolExecutionContext(
        lease.executionContext,
        lease.executionContext.workspaceRoot ?? lease.workspace.path,
        'read',
      ).absolutePath
      const canonicalAssetRoot = path.join(canonicalWorkspaceRoot, '.hongbaoshu')
      const rebasedManifest = rebaseOntoCanonicalRoot(lease.authority.rootPath, canonicalAssetRoot, entry.manifestPath)
      const checked = <R>(targetPath: string, read: (file: ResourceFile) => Promise<R>) => {
        const rebasedTarget = rebaseOntoCanonicalRoot(lease.authority.rootPath, canonicalAssetRoot, targetPath)
        return withCheckedHostReadableFileAsync({
          context: lease.executionContext,
          target: filesystem.resolvePathWithinToolExecutionContext(lease.executionContext, rebasedTarget, 'read'),
          validateResolvedPath: resolved => {
            if (!lease.authority.isCurrent() || normalize(resolved.absolutePath) !== normalize(rebasedTarget)) {
              throw new Error('asset_document_resource_workspace_changed')
            }
            requireWithin(canonicalAssetRoot, resolved.absolutePath)
          },
          read: async file => read({ absolutePath: file.resolvedPath.absolutePath, readBytes: () => fs.readFileSync(file.descriptor) }),
        })
      }
      return await checked(rebasedManifest, async manifest => {
        await requireSelectedManifest(entry, manifest, 'workspace')
        const origin = entry.asset.metadata?.documentResourceSource
        if (origin !== undefined) return follow(sourceOf(origin, true))
        const sourceFile = documentFile(rebasedManifest, entry.asset, canonicalAssetRoot)
        const requested = path.resolve(path.dirname(sourceFile.bodyPath), input.relative)
        requireWithin(sourceFile.resourceRoot, requested)
        return checked(sourceFile.bodyPath, async () => checked(requested, consume))
      })
    } finally { lease.release() }
  }
  return follow(input.source)
}

export function readAssetDocumentResource(payload: unknown, ports: AssetDocumentResourcePorts): Promise<AssetDocumentResource> {
  return withSelectedResource(payload, ports, async file => {
    const bytes = await file.readBytes()
    return { fileName: path.basename(file.absolutePath), mimeType: detectPreviewMimeTypeFromSignature(bytes) ?? inferPreviewMimeTypeFromPath(file.absolutePath), previewContentBase64: bytes.toString('base64') }
  })
}

export function openAssetDocumentLink(payload: unknown, ports: AssetDocumentResourcePorts): Promise<void> {
  return withSelectedResource(payload, ports, async file => {
    const error = await ports.openPath(file.absolutePath)
    if (error) throw new Error(error)
  })
}
