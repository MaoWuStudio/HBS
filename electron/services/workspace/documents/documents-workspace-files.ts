// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { watch } from 'node:fs'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { WorkspaceManager } from '../workspace-manager'
import { getWorkspaceFilesystemAuthorityPort } from '../files/workspace-filesystem-authority-port'
import { withCheckedHostReadableFile } from '../../sandbox/filesystem/host-authorized-file-read'
import { DOCUMENT_INDEX_MANIFEST_PATH, createDefaultDocumentIndexManifest, parseDocumentIndexManifest, isIndexedDocumentFile, getDocumentIndexPathGovernance, type DocumentIndexManifest } from '@shared/documents/documentIndex'
import { ensureWorkspaceSidecarDirectorySync, resolveWorkspaceSidecarReadPath } from '../sidecars/workspace-sidecar-authority'

export class DocumentIndexUnavailable extends Error {
  constructor(readonly raw: unknown, cause?: unknown) { super('document_index_version_unsupported', { cause }) }
}

const documentExtensions = ['.md', '.markdown', '.mdx', '.txt']
const hiddenCatalogName = (name: string) => name === '.hongbaoshu' || name === '.git'
function catalogIncludesDirectory(relativePath: string, manifest: DocumentIndexManifest): boolean {
  return !getDocumentIndexPathGovernance(manifest, relativePath).isExcluded
    && manifest.roots.some(rule => rule.include !== false && (rule.path.startsWith(`${relativePath}/`) || rule.path === relativePath
      || (rule.mode ?? 'recursive') === 'recursive' && (!rule.path || relativePath.startsWith(`${rule.path}/`))))
}

/** Documents delegates file authority, encoding, recovery and path jobs to Workspace. */
export class DocumentsWorkspaceFiles {
  private readonly manager = new WorkspaceManager()
  private readonly operationContext: WorkspaceFileOperationContext
  constructor(readonly workspaceId: string, readonly root: string, readonly context: ToolExecutionContext) {
    this.operationContext = { workspaceId, workspaceRoot: root, actor: 'user', source: 'documents-view' }
  }
  private get authority() { return getWorkspaceFilesystemAuthorityPort() }
  assertCurrent(): void { if (!this.authority.isCurrentContext(this.context)) throw new Error('document_workspace_unavailable') }
  watch(listener: () => void): () => void {
    this.assertCurrent()
    let timer: ReturnType<typeof setTimeout> | undefined
    const watcher = watch(this.root, { recursive: true }, (_event, name) => {
      const relative = String(name ?? '').replace(/\\/gu, '/')
      if (relative.startsWith('.git/') || relative.startsWith('.hongbaoshu/') && !['.hongbaoshu/document-annotations.json', '.hongbaoshu/document-index.json'].includes(relative)) return
      clearTimeout(timer); timer = setTimeout(listener, 40)
    })
    watcher.on('error', () => { watcher.close(); listener() })
    return () => { clearTimeout(timer); watcher.close() }
  }
  release(): void { this.authority.releaseContext(this.context) }
  read(relativePath: string) {
    this.assertCurrent()
    const target = this.authority.resolvePathWithinToolExecutionContext(this.context, path.join(this.root, relativePath), 'read')
    const identity = this.authority.captureHostReadableFileIdentity({ context: this.context, target })
    const pinned = withCheckedHostReadableFile({ context: this.context, target, expectedIdentity: identity,
      // Editing owns the complete working copy; the file browser's preview
      // budget cannot determine whether an accepted document is readable.
      read: ({ descriptor }) => this.manager.readFileSnapshotFromDescriptor({ descriptor, absolutePath: target.absolutePath, relativePath, fullText: true }) })
    if (pinned.file.kind !== 'text' || pinned.file.readMode === 'metadata' || typeof pinned.file.content !== 'string' || !pinned.rawBuffer) {
      throw new Error('document_text_unavailable')
    }
    return { markdown: pinned.file.content, current: pinned.file, rawBuffer: pinned.rawBuffer, expectedIdentity: identity }
  }
  write(relativePath: string, markdown: string, pinned: ReturnType<DocumentsWorkspaceFiles['read']>) {
    this.assertCurrent()
    return this.manager.writeFileFromPinnedRead(this.root, relativePath, markdown, pinned, this.operationContext)
  }
  private readIndex() {
    const location = resolveWorkspaceSidecarReadPath({ workspacePath: this.root, relativePath: DOCUMENT_INDEX_MANIFEST_PATH, context: this.context })
    if (!location.identity.exists) return { raw: createDefaultDocumentIndexManifest() as unknown as Record<string, unknown>, pinned: null }
    const pinned = this.read(DOCUMENT_INDEX_MANIFEST_PATH)
    let raw: unknown
    try { raw = JSON.parse(pinned.markdown) } catch (error) { throw new DocumentIndexUnavailable(undefined, error) }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('version' in raw) || raw.version !== 1) throw new DocumentIndexUnavailable(raw)
    return { raw: raw as Record<string, unknown>, pinned }
  }
  private catalogIndex(): { index: ReturnType<DocumentsWorkspaceFiles['readIndex']> | null; manifest: DocumentIndexManifest } {
    try {
      const index = this.readIndex()
      return { index, manifest: parseDocumentIndexManifest(JSON.stringify(index.raw)) }
    } catch (error) {
      if (!(error instanceof DocumentIndexUnavailable)) throw error
      // An unreadable schema does not own the filesystem catalog. Keep its
      // recognized visibility exclusions for the disk view and leave it intact.
      const manifest = parseDocumentIndexManifest(JSON.stringify(error.raw))
      return { index: null, manifest: { ...manifest, roots: [{ path: '', mode: 'recursive', extensions: documentExtensions }] } }
    }
  }
  isCatalogDocument(relativePath: string): boolean {
    this.assertCurrent()
    const segments = relativePath.split('/'), filename = segments.at(-1) ?? ''
    if (segments.some(segment => !segment || segment === '.' || segment === '..' || hiddenCatalogName(segment))) return false
    const { manifest } = this.catalogIndex()
    return isIndexedDocumentFile({ name: filename, path: relativePath, isFolder: false }, manifest)
      && segments.slice(0, -1).every((_segment, index) => catalogIncludesDirectory(segments.slice(0, index + 1).join('/'), manifest))
  }
  private writeIndex(index: ReturnType<DocumentsWorkspaceFiles['readIndex']>, raw: Record<string, unknown>) {
    const text = `${JSON.stringify(raw, null, 2)}\n`
    if (index.pinned) this.write(DOCUMENT_INDEX_MANIFEST_PATH, text, index.pinned)
    else {
      ensureWorkspaceSidecarDirectorySync({ workspacePath: this.root, relativePath: '.hongbaoshu', context: this.context })
      this.manager.createFile(this.root, DOCUMENT_INDEX_MANIFEST_PATH, text, { context: this.operationContext })
    }
  }
  private indexCreatedPath(relativePath: string, kind: 'document' | 'folder', { index, manifest }: ReturnType<DocumentsWorkspaceFiles['catalogIndex']>) {
    if (!index) return
    if (kind === 'document' && isIndexedDocumentFile({ path: relativePath, name: path.posix.basename(relativePath), isFolder: false }, manifest)) return
    if (kind === 'folder' && manifest.roots.some(rule => rule.include !== false && (rule.mode ?? 'recursive') === 'recursive' && (!rule.path || relativePath === rule.path || relativePath.startsWith(`${rule.path}/`)))) return
    // Creating a document/root is explicit user intent to include it in Documents.
    this.writeIndex(index, { ...index.raw, roots: [...(Array.isArray(index.raw.roots) ? index.raw.roots : manifest.roots), { path: relativePath, mode: kind === 'folder' ? 'recursive' : 'file', extensions: documentExtensions }] })
  }
  private remapIndex(index: ReturnType<DocumentsWorkspaceFiles['readIndex']>, from: string, to: string) {
    const remap = (value: unknown) => typeof value === 'string' && (value === from || value.startsWith(`${from}/`)) ? to + value.slice(from.length) : value
    const raw = { ...index.raw }
    if (typeof raw.home === 'string') raw.home = remap(raw.home)
    for (const key of ['roots', 'managedRoots', 'linkedRoots']) if (Array.isArray(raw[key])) raw[key] = raw[key].map(value => value && typeof value === 'object' && !Array.isArray(value) ? { ...value, path: remap(value.path) } : value)
    if (raw.overrides && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) raw.overrides = Object.fromEntries(Object.entries(raw.overrides).map(([key, value]) => [remap(key), value && typeof value === 'object' ? { ...value, ...('documentPath' in value ? { documentPath: remap(value.documentPath) } : {}), ...('childContainerPath' in value ? { childContainerPath: remap(value.childContainerPath) } : {}) } : value]))
    if (raw.contextPolicies && typeof raw.contextPolicies === 'object' && !Array.isArray(raw.contextPolicies)) {
      const policies: Record<string, unknown> = { ...raw.contextPolicies }
      for (const key of ['pinned', 'excluded']) if (Array.isArray(policies[key])) policies[key] = policies[key].map(remap)
      raw.contextPolicies = policies
    }
    for (const key of ['exclude', 'candidates']) if (Array.isArray(raw[key])) raw[key] = raw[key].map(remap)
    if (JSON.stringify(raw) !== JSON.stringify(index.raw)) this.writeIndex(index, raw)
  }
  async list() {
    this.assertCurrent()
    const { manifest } = this.catalogIndex()
    const entries: Array<{ path: string; kind: 'document' | 'folder'; identity: string }> = []
    const issues: Array<{ path: string; code: 'unreadable' }> = []
    const visit = async (relativePath: string): Promise<void> => {
      const target = this.authority.resolvePathWithinToolExecutionContext(this.context, path.join(this.root, relativePath), 'read')
      const identity = this.authority.captureHostReadablePathIdentity({ context: this.context, target, allowedKinds: ['directory'] })
      let offset = 0
      const cursor = this.authority.createDirectoryReadCursor?.()
      try {
        for (;;) {
          const page = await this.authority.readHostReadableDirectorySnapshotAsync({ context: this.context, target, expectedIdentity: identity, maxEntries: 512, offset, cursor, skipUnsupportedEntries: true, isolateUnreadableEntries: true })
          for (const name of page.unreadableEntryNames ?? []) {
            const child = path.posix.join(relativePath, name)
            if (!hiddenCatalogName(name) && (catalogIncludesDirectory(child, manifest) || isIndexedDocumentFile({ name, path: child, isFolder: false }, manifest))) issues.push({ path: child, code: 'unreadable' })
          }
          for (const entry of page.entries) {
            if (hiddenCatalogName(entry.name)) continue
            const child = path.posix.join(relativePath, entry.name)
            const folder = entry.identity.kind === 'directory'
            if (!folder && !isIndexedDocumentFile({ name: entry.name, path: child, isFolder: false }, manifest)) continue
            if (folder && !catalogIncludesDirectory(child, manifest)) continue
            entries.push({ path: child, kind: entry.identity.kind === 'directory' ? 'folder' : 'document',
              identity: [entry.identity.deviceId, entry.identity.fileId, entry.identity.birthtimeNs].join(':') })
            if (entry.identity.kind === 'directory') {
              try { await visit(child) }
              catch (error) {
                // Only an OS access denial belongs to this subtree. Revoked Host
                // authority, changed identities and broken cursors still fail the scan.
                this.assertCurrent()
                const code = (error as NodeJS.ErrnoException | null)?.code
                if (code !== 'EACCES' && code !== 'EPERM') throw error
                issues.push({ path: child, code: 'unreadable' })
              }
            }
          }
          if (page.nextOffset === undefined) break
          offset = page.nextOffset
        }
      } finally { await cursor?.close() }
    }
    await visit('')
    this.assertCurrent()
    return { entries, issues }
  }
  create(relativePath: string, kind: 'document' | 'folder') {
    this.assertCurrent()
    const catalog = this.catalogIndex()
    if (!catalog.index && getDocumentIndexPathGovernance(catalog.manifest, relativePath).isExcluded) throw new DocumentIndexUnavailable(undefined)
    const result = kind === 'folder' ? this.manager.createFolder(this.root, relativePath, { context: this.operationContext })
      : this.manager.createFile(this.root, relativePath, '', { context: this.operationContext })
    this.indexCreatedPath(result.path, kind, catalog); return result
  }
  rename(relativePath: string, name: string) {
    this.assertCurrent()
    const index = this.readIndex()
    const result = this.manager.renameEntry(this.root, relativePath, name, { context: this.operationContext })
    try { this.remapIndex(index, relativePath, result.path) }
    catch (error) { return { ...result, documentIndexIssue: String(error) } }
    return result
  }
  move(relativePath: string, parentPath: string) {
    this.assertCurrent()
    const index = this.readIndex()
    const result = this.manager.moveEntry(this.root, relativePath, parentPath, undefined, { context: this.operationContext })
    try {
      this.remapIndex(index, relativePath, result.path)
      this.indexCreatedPath(result.path, result.kind === 'folder' ? 'folder' : 'document', this.catalogIndex())
    } catch (error) { return { ...result, documentIndexIssue: String(error) } }
    return result
  }
  duplicate(relativePath: string, parentPath: string, name: string) {
    this.assertCurrent()
    const catalog = this.catalogIndex()
    if (!catalog.index && getDocumentIndexPathGovernance(catalog.manifest, path.posix.join(parentPath, name)).isExcluded) throw new DocumentIndexUnavailable(undefined)
    const result = this.manager.copyEntry(this.root, relativePath, parentPath, name, { context: this.operationContext })
    this.indexCreatedPath(result.path, result.kind === 'folder' ? 'folder' : 'document', catalog)
    return result
  }
  trash(relativePath: string) { this.assertCurrent(); return this.manager.deleteEntry(this.root, relativePath, { context: this.operationContext }) }
  restore(recoveryId: string) { this.assertCurrent(); return this.manager.restoreFileRecoveryItem(this.root, recoveryId, { executionContext: this.context }) }
}
