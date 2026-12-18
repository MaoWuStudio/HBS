// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, lstatSync, realpathSync, openSync, fstatSync, readFileSync, closeSync } from 'node:fs'
import path from 'node:path'
import { renameHostPath as renameExtensionPath } from '../host/rename-path'
import { pipeline } from 'node:stream/promises'
import type { ExtensionDiagnostic } from '@shared/extensions/extensionContracts'
import { ExtensionOperationError, extensionRelativePath, isExtensionRecord } from './extension-validation'

function normalizePathForCompare(value: string): string {
  const resolved = path.resolve(value)
  const root = path.parse(resolved).root
  const trimmed = resolved === root ? root : resolved.replace(/[\\/]+$/gu, '')
  return process.platform === 'win32' ? trimmed.toLocaleLowerCase('en-US') : trimmed
}

export function sameExtensionPath(left: string, right: string): boolean {
  return normalizePathForCompare(left) === normalizePathForCompare(right)
}

export function isInsideExtensionDirectory(root: string, target: string): boolean {
  const normRoot = normalizePathForCompare(root)
  const normTarget = normalizePathForCompare(target)
  const relative = process.platform === 'win32'
    ? path.win32.relative(normRoot, normTarget)
    : path.posix.relative(normRoot, normTarget)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

export function isIgnoredBundleJunkName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === '.ds_store' || lower === 'thumbs.db'
}

export async function requireExtensionDirectory(directory: string, canonicalAnchor?: string): Promise<string> {
  const stats = await fs.lstat(directory)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension storage and bundle directories must not redirect through filesystem links.')
  }
  const canonical = await fs.realpath(directory)
  if (canonicalAnchor !== undefined && !isInsideExtensionDirectory(canonicalAnchor, canonical)) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension directory redirects outside its root.')
  }
  return canonical
}

export async function ensureExtensionDirectory(directory: string, canonicalAnchor?: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true })
  await requireExtensionDirectory(directory, canonicalAnchor)
}

export { renameExtensionPath }

export async function openExtensionFile(root: string, relativePath: string) {
  const relative = extensionRelativePath(relativePath)
  const canonicalRoot = await requireExtensionDirectory(root)
  const parts = relative.split('/')
  let parent = canonicalRoot
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part)
    await requireExtensionDirectory(parent, canonicalRoot)
  }
  const absolutePath = path.join(canonicalRoot, ...parts)
  const before = await fs.lstat(absolutePath, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension resources must be regular files within their bundle.')
  }
  const canonicalFile = await fs.realpath(absolutePath)
  if (!isInsideExtensionDirectory(canonicalRoot, canonicalFile)) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension resource redirects outside its bundle.')
  }
  const handle = await fs.open(absolutePath, 'r')
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new ExtensionOperationError('invalid_package_path', 'The extension resource changed while Host was opening it.')
    }
    return { handle, size: opened.size, absolutePath: canonicalFile }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function readExtensionText(root: string, relativePath: string): Promise<string> {
  const { handle } = await openExtensionFile(root, relativePath)
  try {
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

/** Synchronous authority reader for the existing synchronous MCP admission boundary. */
export function readExtensionFileSync(root: string, relativePath: string): Buffer {
  // These synchronous authority reads target materialized packages and Host data on disk.
  const realPath = process.platform === 'win32' ? realpathSync.native : realpathSync
  const parts = extensionRelativePath(relativePath).split('/')
  const rootStats = lstatSync(root)
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension directory redirects outside its storage.')
  }
  const canonicalRoot = realPath(root)
  let directory = canonicalRoot
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part)
    const stats = lstatSync(directory)
    if (!stats.isDirectory() || stats.isSymbolicLink() || !isInsideExtensionDirectory(canonicalRoot, realPath(directory))) {
      throw new ExtensionOperationError('invalid_package_path', 'Extension directory redirects outside its storage.')
    }
  }
  const target = path.join(canonicalRoot, ...parts)
  const before = lstatSync(target, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink() || !isInsideExtensionDirectory(canonicalRoot, realPath(target))) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension authority must be a regular file.')
  }
  const fd = openSync(target, 'r')
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new ExtensionOperationError('invalid_package_path', 'Extension authority changed while being read.')
    }
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function readExtensionTextSync(root: string, relativePath: string): string {
  return readExtensionFileSync(root, relativePath).toString('utf8')
}

export function isMissingExtensionFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export async function readExtensionJson(root: string, relativePath: string): Promise<unknown> {
  return parseExtensionJson(await readExtensionText(root, relativePath))
}

export function readExtensionJsonSync(root: string, relativePath: string): unknown {
  return parseExtensionJson(readExtensionTextSync(root, relativePath))
}

function parseExtensionJson(raw: string): unknown {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ExtensionOperationError('storage_invalid', 'Extension JSON could not be read. Existing data has been retained.')
  }
}

export function requireExtensionStorageDocument(value: unknown, kind: string): Record<string, unknown> {
  if (!isExtensionRecord(value)) throw new ExtensionOperationError('storage_invalid', `${kind} is invalid. Existing data has been retained.`)
  if (value.schemaVersion !== 1) {
    throw new ExtensionOperationError('storage_incompatible', `${kind} uses an unsupported version. Existing data has been retained.`)
  }
  return value
}

export async function writeExtensionJson(root: string, relativePath: string, value: unknown, assertCurrent?: () => void): Promise<void> {
  const relative = extensionRelativePath(relativePath)
  await ensureExtensionDirectory(root)
  const canonicalRoot = await requireExtensionDirectory(root)
  const parts = relative.split('/')
  let directory = canonicalRoot
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part)
    await ensureExtensionDirectory(directory, canonicalRoot)
  }
  const target = path.join(canonicalRoot, ...parts)
  try {
    const existing = await openExtensionFile(canonicalRoot, relative)
    await existing.handle.close()
  } catch (error) {
    if (!isMissingExtensionFile(error)) throw error
  }
  const temporary = path.join(directory, `.write-${randomUUID()}.tmp`)
  const handle = await fs.open(temporary, 'wx')
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await requireExtensionDirectory(directory, canonicalRoot)
    await renameExtensionPath(temporary, target, assertCurrent)
  } finally {
    await fs.unlink(temporary).catch((error: unknown) => {
      if (!isMissingExtensionFile(error)) throw error
    })
  }
}

async function mapExtensionFiles<T>(files: readonly string[], operation: (file: string) => Promise<T>): Promise<T[]> {
  const results: T[] = []
  const batchSize = 8
  for (let index = 0; index < files.length; index += batchSize) {
    // Let every open handle settle before a failed batch can trigger staging cleanup.
    const batch = await Promise.allSettled(files.slice(index, index + batchSize).map(operation))
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason
      results.push(result.value)
    }
  }
  return results
}

/** Copies bundle bytes without following links or executing package scripts. */
export async function copyExtensionBundle(
  source: string,
  destination: string,
  signal?: AbortSignal,
  assertRead?: (absolutePath: string) => void,
  diagnostics?: ExtensionDiagnostic[],
): Promise<readonly string[]> {
  const canonicalSource = await requireExtensionDirectory(source)
  await ensureExtensionDirectory(destination)
  const canonicalDestination = await requireExtensionDirectory(destination)
  const files: string[] = []
  const visit = async (relative: string) => {
    signal?.throwIfAborted()
    const sourceDirectory = relative ? path.join(canonicalSource, ...relative.split('/')) : canonicalSource
    const destinationDirectory = relative ? path.join(canonicalDestination, ...relative.split('/')) : canonicalDestination
    await requireExtensionDirectory(sourceDirectory, canonicalSource)
    assertRead?.(sourceDirectory)
    await ensureExtensionDirectory(destinationDirectory, canonicalDestination)
    for (const entry of await fs.readdir(sourceDirectory, { withFileTypes: true })) {
      signal?.throwIfAborted()
      if (isIgnoredBundleJunkName(entry.name)) continue
      const entryPath = relative ? `${relative}/${entry.name}` : entry.name
      extensionRelativePath(entryPath)
      if (entry.isSymbolicLink()) {
        diagnostics?.push({
          component: 'bundle',
          severity: 'warning',
          code: 'skipped_symlink',
          message: `Skipped symbolic link "${entryPath}" while copying plugin bundle.`,
        })
        continue
      }
      if (entry.isDirectory()) {
        await visit(entryPath)
      } else if (entry.isFile()) {
        files.push(entryPath)
      } else {
        diagnostics?.push({
          component: 'bundle',
          severity: 'warning',
          code: 'skipped_special_file',
          message: `Skipped unsupported filesystem entry "${entryPath}" while copying plugin bundle.`,
        })
      }
    }
  }
  await visit('')
  await mapExtensionFiles(files, async (entryPath) => {
    signal?.throwIfAborted()
    const parts = entryPath.split('/')
    assertRead?.(path.join(canonicalSource, ...parts))
    const opened = await openExtensionFile(canonicalSource, entryPath)
    try {
      const target = path.join(canonicalDestination, ...parts)
      await requireExtensionDirectory(path.dirname(target), canonicalDestination)
      const output = await fs.open(target, 'wx')
      try {
        await pipeline(
          opened.handle.createReadStream({ autoClose: true }),
          output.createWriteStream({ autoClose: true }),
          { signal },
        )
      } finally {
        await output.close()
      }
    } finally {
      await opened.handle.close()
    }
  })
  return files
}

/** The same byte identity is used for installation, approval and verification. */
export async function inspectExtensionBundle(
  root: string,
  paths?: readonly string[],
  signal?: AbortSignal,
  diagnostics?: ExtensionDiagnostic[],
) {
  const canonicalRoot = await requireExtensionDirectory(root)
  const names: string[] = []
  const visit = async (relative: string) => {
    signal?.throwIfAborted()
    const directory = relative ? path.join(canonicalRoot, ...relative.split('/')) : canonicalRoot
    await requireExtensionDirectory(directory, canonicalRoot)
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (isIgnoredBundleJunkName(entry.name)) continue
      const name = extensionRelativePath(relative ? `${relative}/${entry.name}` : entry.name)
      if (entry.isSymbolicLink()) {
        diagnostics?.push({
          component: 'bundle',
          severity: 'warning',
          code: 'skipped_symlink',
          message: `Ignored symbolic link "${name}" while inspecting bundle.`,
        })
        continue
      }
      if (entry.isDirectory()) await visit(name)
      else if (entry.isFile()) names.push(name)
    }
  }
  if (paths) names.push(...paths.filter((item) => !isIgnoredBundleJunkName(path.posix.basename(item))))
  else await visit('')
  const hashes = await mapExtensionFiles(names.sort(), async (name) => {
    signal?.throwIfAborted()
    const opened = await openExtensionFile(canonicalRoot, name), hash = createHash('sha256')
    try { for await (const chunk of opened.handle.createReadStream({ autoClose: false })) { signal?.throwIfAborted(); hash.update(chunk) } }
    finally { await opened.handle.close() }
    return { name, size: Number(opened.size), hash: hash.digest() }
  })
  const digest = createHash('sha256')
  const files = hashes.map(({ name, size, hash }) => {
    digest.update(JSON.stringify(name)).update(hash)
    return { path: name, bytes: size, sha256: hash.toString('hex') }
  })
  return { files, contentDigest: digest.digest('hex') }
}

/** Inspect lazily without following links or creating an empty data directory. */
export async function hasExtensionData(root: string, installationId: string): Promise<boolean> {
  const canonicalRoot = await requireExtensionDirectory(root)
  const visit = async (relative: string): Promise<boolean> => {
    const directory = path.join(canonicalRoot, ...relative.split('/'))
    try { await requireExtensionDirectory(directory, canonicalRoot) }
    catch (error) { if (isMissingExtensionFile(error)) return false; throw error }
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (isIgnoredBundleJunkName(entry.name)) continue
      // A link or unrecognized entry is retained too; never follow it to inspect data.
      if (!entry.isDirectory() || await visit(`${relative}/${entry.name}`)) return true
    }
    return false
  }
  try { await requireExtensionDirectory(path.join(canonicalRoot, 'data'), canonicalRoot) }
  catch (error) { if (isMissingExtensionFile(error)) return false; throw error }
  return visit(`data/${installationId}`)
}

/** Deletes only a concrete child created inside the Host-owned package store. */
export async function removeExtensionPackageDirectory(packagesRoot: string, directory: string): Promise<void> {
  if (sameExtensionPath(packagesRoot, directory) || !isInsideExtensionDirectory(packagesRoot, directory)) {
    throw new ExtensionOperationError('invalid_package_path', 'Extension package cleanup target is outside Host storage.')
  }
  const canonicalPackagesRoot = await requireExtensionDirectory(packagesRoot)
  const relative = path.relative(path.resolve(packagesRoot), path.resolve(directory))
  const target = path.join(canonicalPackagesRoot, relative)
  try {
    await requireExtensionDirectory(target, canonicalPackagesRoot)
  } catch (error) {
    if (isMissingExtensionFile(error)) return
    throw error
  }
  await fs.rm(target, { recursive: true, force: false, maxRetries: 5, retryDelay: 100 })
}
