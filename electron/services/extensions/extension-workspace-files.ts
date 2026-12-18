// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_CHAT_WORKSPACE_SLOT_ID, parseWorkspaceCollection, workspaceHasSlot, type WorkspaceCollection } from '@shared/workspace/workspaceCollections'
import { loadConfig, onWorkspaceMountsChanged, type AppConfig } from '../config/config-store'
import { isInsideExtensionDirectory, requireExtensionDirectory, sameExtensionPath } from './extension-files'
import { isExtensionRecord } from './extension-manifest'
import type { ExtensionManager } from './extension-manager'

type MountConfig = Pick<AppConfig, 'workspaceCollections' | 'workspaces'>
function ownedMounts(manager: ExtensionManager, installationId: string, snapshot?: MountConfig) {
  const installations = manager.readWorkbenchInstallations().filter(item => item.installed)
  const owner = installations.find(item => item.id === installationId && item.enabled)
  const slotIds = (owner?.manifest.contributes.workspaceSlots ?? []).map(slot => slot.id).filter(id =>
    id !== BUILTIN_CHAT_WORKSPACE_SLOT_ID && !installations.some(item => item.id !== installationId && item.manifest.contributes.workspaceSlots?.some(slot => slot.id === id)))
  if (!slotIds.length) return { slotIds, projects: [] }
  const config = snapshot ?? loadConfig(['workspaceCollections', 'workspaces'])
  const stored = config.workspaceCollections
  const entries = new Map<string, WorkspaceCollection | null>()
  if (isExtensionRecord(stored) && stored.schemaVersion === 1 && Array.isArray(stored.collections)) {
    for (const raw of stored.collections) {
      try {
        const entry = parseWorkspaceCollection(raw)
        entries.set(entry.id, entries.has(entry.id) ? null : entry)
      } catch { /* One damaged collection cannot grant roots or hide its neighbours. */ }
    }
  }
  const projects = [...entries.values()].flatMap(collection => {
    if (!collection) return []
    const slots = slotIds.filter(id => workspaceHasSlot(collection, id))
    if (!slots.length) return []
    const roots = collection.workspaceIds.map(id => {
      const matches = Array.isArray(config.workspaces) ? config.workspaces.filter(entry => entry?.id === id && !entry.sessionId && typeof entry.path === 'string') : []
      return matches.length === 1 && path.isAbsolute(matches[0]!.path) ? matches[0]!.path : undefined
    })
    return [{ id: collection.id, name: collection.name, slotIds: slots, roots }]
  })
  return { slotIds, projects }
}

/** Keep the local binding private. No file access or directory traversal is needed for predictions. */
export function predictionMount(manager: ExtensionManager, installationId: string, slotId: string, collectionId: string) {
  const mounted = ownedMounts(manager, installationId).projects.find(item => item.id === collectionId && item.slotIds.includes(slotId))
  if (!mounted || !mounted.roots.length || mounted.roots.some(root => !root)) throw new Error('Prediction workspace is not mounted.')
  return JSON.stringify([slotId, collectionId, mounted.roots])
}

export async function pluginWorkspaceMetadata(manager: ExtensionManager, installationId: string) {
  const mounts = ownedMounts(manager, installationId)
  const { slotIds, projects } = mounts
  const metadata = { slotIds, projects: await Promise.all(projects.map(async project => ({
    ...project, roots: (await Promise.all(project.roots.map(async root => {
      if (!root) return []
      try { const canonical = await fs.realpath(root); return (await fs.stat(canonical)).isDirectory() ? [canonical] : [] }
      catch { return [] }
    }))).flat(),
  }))) }
  const assertCurrent = () => {
    if (slotIds.length && !isDeepStrictEqual(ownedMounts(manager, installationId), mounts)) throw new Error('Workspace mounts changed.')
  }
  assertCurrent()
  return { metadata, assertCurrent }
}

function registeredRoot(manager: ExtensionManager, installationId: string, id: unknown, index: unknown, slotId: unknown) {
  const mounts = ownedMounts(manager, installationId)
  const project = mounts.projects.find(project => project.id === id)
  if (!project || slotId !== undefined && (typeof slotId !== 'string' || !project.slotIds.includes(slotId))) throw new Error('Workspace is not mounted in this slot.')
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || !project.roots[index]) throw new Error('Unregistered workspace root.')
  return project.roots[index]
}

const protectedName = (name: string) => /^(?:\.git|\.hongbaoshu)$/iu.test(name)
function relativeParts(raw: unknown, allowRoot: boolean) {
  if (allowRoot && (raw === undefined || raw === '' || raw === '.')) return []
  if (typeof raw !== 'string') throw new Error('Expected a relative workspace path.')
  const parts = raw.split(/[\\/]/u)
  if (parts.some(part => !part || part === '.' || part === '..' || /[<>:"|?*\u0000-\u001f]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) throw new Error('Invalid relative workspace path.')
  return parts
}

function checkPath(root: string, target: string, write: boolean) {
  if (!isInsideExtensionDirectory(root, target) || write && path.relative(root, target).split(path.sep).some(protectedName)) {
    throw new Error('Workspace path is outside the permitted scope.')
  }
}

async function checkedPath(root: string, parts: string[], write: boolean, createParents: boolean, assertCurrent: () => void) {
  let current = root
  for (const [i, part] of parts.entries()) {
    const target = path.join(current, part)
    checkPath(root, target, write)
    try { await fs.lstat(target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !write) throw error
      if (i === parts.length - 1) return target
      if (!createParents) throw error
      assertCurrent()
      await fs.mkdir(target).catch(e => { if (e.code !== 'EEXIST') throw e })
    }
    current = await fs.realpath(target)
    checkPath(root, current, write)
    if (write && sameExtensionPath(current, root)) throw new Error('Workspace root is protected.')
  }
  return current
}

async function openRegularFile(file: string, root: string) {
  const before = await fs.stat(file, { bigint: true })
  if (!before.isFile()) throw new Error('Expected a regular file.')
  const handle = await fs.open(file, 'r')
  try {
    const canonicalFile = await fs.realpath(file)
    checkPath(root, canonicalFile, false)
    const actual = await handle.stat({ bigint: true })
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev) throw new Error('Workspace file changed.')
    return { handle, size: actual.size, absolutePath: canonicalFile }
  } catch (error) { await handle.close(); throw error }
}

export interface WorkspaceAssetLease { lifetime: AbortController; nonce: string; id: string; index: number; relative: string; slotId?: string; registered: string; canonicalRoot: string }

export function watchWorkspaceAssets(manager: ExtensionManager, installationId: string, leases: Map<string, WorkspaceAssetLease>, signal: AbortSignal) {
  const stop = onWorkspaceMountsChanged(config => {
    const { projects } = ownedMounts(manager, installationId, config)
    for (const [key, lease] of leases) {
      const project = projects.find(item => item.id === lease.id)
      if (!project || lease.slotId && !project.slotIds.includes(lease.slotId) || project.roots[lease.index] !== lease.registered) {
        lease.lifetime.abort()
        leases.delete(key)
      }
    }
  })
  signal.addEventListener('abort', () => { stop(); for (const lease of leases.values()) lease.lifetime.abort(); leases.clear() }, { once: true })
}

export async function openWorkspaceAsset(manager: ExtensionManager, installationId: string, lease: WorkspaceAssetLease) {
  const { id, index, relative, slotId } = lease
  const registered = registeredRoot(manager, installationId, id, index, slotId)
  const root = await requireExtensionDirectory(await fs.realpath(registered))
  if (registered !== lease.registered || !sameExtensionPath(lease.canonicalRoot, root)) throw new Error('Workspace mount changed.')
  const file = await checkedPath(root, relativeParts(relative, false), false, false, () => {})
  const opened = await openRegularFile(file, root)
  try {
    if (registeredRoot(manager, installationId, id, index, slotId) !== registered) throw new Error('Workspace detached.')
    return opened
  } catch (error) { await opened.handle.close(); throw error }
}

// Preflight the entire subtree before deleting any member. Never follow descendant links.
async function verifyDeletable(root: string, directory: string): Promise<void> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const child = path.join(directory, entry.name)
    checkPath(root, child, true)
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      checkPath(root, await fs.realpath(child), true)
      await verifyDeletable(root, child)
    }
  }
}

async function removeContents(root: string, directory: string, assertCurrent: () => void): Promise<void> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const canonical = await fs.realpath(directory)
    if (!sameExtensionPath(directory, canonical)) throw new Error('Workspace directory changed.')
    const child = path.join(canonical, entry.name)
    checkPath(root, child, true)
    assertCurrent()
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await removeContents(root, child, assertCurrent)
      assertCurrent()
      await fs.rmdir(child)
    } else await fs.unlink(child)
  }
}

export async function workspaceSaveDestination(manager: ExtensionManager, installationId: string, raw: unknown, current: () => void) {
  if (!isExtensionRecord(raw) || raw.createParents !== undefined && typeof raw.createParents !== 'boolean') throw new Error('Invalid workspace destination.')
  const parts = relativeParts(raw.relativePath, false)
  const lookup = () => registeredRoot(manager, installationId, raw.id, raw.rootIndex ?? 0, raw.slotId)
  const registered = lookup(), root = await requireExtensionDirectory(await fs.realpath(registered))
  const validate = () => {
    current()
    if (lookup() !== registered || !sameExtensionPath(realpathSync.native(registered), root)) throw new Error('Workspace detached.')
  }
  const filename = await checkedPath(root, parts, true, raw.createParents === true, validate)
  const check = async () => {
    if (!sameExtensionPath(await checkedPath(root, parts, true, false, validate), filename)) throw new Error('Workspace target changed.')
    validate()
  }
  await check()
  return { filename, check }
}

export async function workspaceFileRequest(manager: ExtensionManager, installationId: string, token: string, access: 'read' | 'read-write',
  raw: unknown, assertDocument: () => void, leases: Map<string, WorkspaceAssetLease>, fileLeases?: import('./extension-file-leases').ExtensionFileLeases) {
  if (!isExtensionRecord(raw)) throw new Error('Invalid workspace file request.')
  if (raw.type === 'import-file-lease') {
    if (!fileLeases || access !== 'read-write') throw new Error('File lease and workspace write access required.')
    try {
      const destination = await workspaceSaveDestination(manager, installationId, raw, assertDocument)
      const temporary = path.join(path.dirname(destination.filename), '.hbs-import-' + randomUUID())
      const checkCopy = await fileLeases.copyTo(raw.leaseId, temporary, assertDocument)
      try {
        await destination.check()
        await checkCopy()
        await fs.rename(temporary, destination.filename)
      } finally { if (await fs.realpath(path.dirname(temporary)).catch(() => '') === path.dirname(temporary)) await fs.rm(temporary, { force: true }) }
      return null
    } catch (error) {
      if (error && typeof error === 'object' && ('path' in error || 'syscall' in error)) throw new Error('File import failed.')
      throw error
    }
  }
  const type = raw.type
  if (typeof type !== 'string' || !['list-dir', 'stat', 'read-text', 'write-text', 'mkdir', 'delete-path', 'resolve-asset-url'].includes(type)) throw new Error('Unknown workspace file operation.')
  const write = type === 'write-text' || type === 'mkdir' || type === 'delete-path'
  if (write && access !== 'read-write') throw new Error('Workspace write access required.')
  if (type === 'write-text' && typeof raw.content !== 'string' || raw.createParents !== undefined && typeof raw.createParents !== 'boolean'
    || raw.recursive !== undefined && typeof raw.recursive !== 'boolean') throw new Error('Invalid workspace file arguments.')
  if (raw.relativePath === undefined && type !== 'list-dir') throw new Error('Missing workspace path.')
  const parts = relativeParts(raw.relativePath, type === 'list-dir' || type === 'stat')
  if (write && parts.some(protectedName)) throw new Error('Workspace metadata is protected.')
  const index = raw.rootIndex === undefined ? 0 : raw.rootIndex
  const lookup = () => registeredRoot(manager, installationId, raw.id, index, raw.slotId)
  const registered = lookup(), root = await requireExtensionDirectory(await fs.realpath(registered))
  const current = () => {
    assertDocument()
    if (lookup() !== registered || !sameExtensionPath(realpathSync.native(registered), root)) throw new Error('Workspace detached.')
  }
  const file = await checkedPath(root, parts, write, type === 'write-text' && raw.createParents === true, current)
  current()
  if (type === 'list-dir') return (await fs.readdir(file, { withFileTypes: true })).map(entry =>
    ({ name: entry.name, kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' }))
  if (type === 'stat') {
    const stat = await fs.stat(file)
    return { kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other', size: stat.size, mtimeMs: stat.mtimeMs }
  }
  if (type === 'mkdir') { await fs.mkdir(file); return null }
  if (type === 'delete-path') {
    const leaf = path.join(root, ...parts)
    const stat = await fs.lstat(leaf)
    if (raw.recursive && stat.isDirectory() && !stat.isSymbolicLink()) await verifyDeletable(root, file)
    current()
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (raw.recursive) await removeContents(root, file, current)
      current()
      await fs.rmdir(leaf)
    } else await fs.unlink(leaf)
    return null
  }
  if (type === 'write-text' && typeof raw.content === 'string') {
    const temp = path.join(path.dirname(file), '.hbs-write-' + randomUUID())
    const handle = await fs.open(temp, 'wx')
    try {
      try {
        checkPath(root, await fs.realpath(temp), true)
        current()
        await handle.writeFile(raw.content)
      } finally { await handle.close() }
      if (!sameExtensionPath(await checkedPath(root, parts, true, false, current), file)) throw new Error('Workspace target changed.')
      current()
      await fs.rename(temp, file)
    } finally { await fs.rm(temp, { force: true }) }
    return null
  }
  const opened = await openRegularFile(file, root)
  try {
    current()
    if (type === 'resolve-asset-url' && typeof raw.id === 'string' && typeof index === 'number') {
      const pathname = `/__slot-asset/${encodeURIComponent(raw.id)}/${index}/${parts.map(encodeURIComponent).join('/')}`
      const slotId = typeof raw.slotId === 'string' ? raw.slotId : undefined
      const key = JSON.stringify([pathname, slotId ?? null])
      const existing = leases.get(key)
      let lease = existing
      if (!lease || lease.registered !== registered || lease.canonicalRoot !== root) {
        existing?.lifetime.abort()
        lease = { lifetime: new AbortController(), nonce: randomUUID(), id: raw.id, index, relative: parts.join('/'), registered, canonicalRoot: root, slotId }
        leases.set(key, lease)
      }
      const query = new URLSearchParams({ lease: lease.nonce, ...(slotId && { slot: slotId }) })
      return `hbs-extension://${token}${pathname}?${query}`
    }
    return await opened.handle.readFile('utf8')
  } finally { await opened.handle.close() }
}
