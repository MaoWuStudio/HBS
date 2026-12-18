// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeFilesystemPathForComparison } from '../sandbox/filesystem/filesystem-path-normalization'
import { registerHostPrivateMutationRoot } from '../sandbox/filesystem/host-authorized-file-mutation'

interface PrivateMemoryStore {
  readonly root: string
  readonly dev: bigint
  readonly ino: bigint
  readonly descriptor?: number
}

let privateMemoryStore: PrivateMemoryStore | undefined

function key(root: string): string {
  return normalizeFilesystemPathForComparison(root)
}

function abort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Project memory read cancelled.', 'AbortError')
}

export function isProjectMemoryStorageRelocated(): boolean {
  return privateMemoryStore !== undefined
}

export function getProjectMemoryStorageRoot(): string | undefined {
  return privateMemoryStore?.root
}

export function resolveProjectMemoryStoragePath(projectRoot: string): string | undefined {
  if (!privateMemoryStore) return undefined
  const canonicalProjectRoot = (() => {
    try {
      return fs.existsSync(projectRoot) ? fs.realpathSync.native(path.resolve(projectRoot)) : path.resolve(projectRoot)
    } catch {
      return path.resolve(projectRoot)
    }
  })()
  return path.join(
    privateMemoryStore.root,
    `${createHash('sha256').update(key(canonicalProjectRoot)).digest('hex')}.md`,
  )
}

export function isWithinProjectMemoryStorageRoot(candidatePath: string): boolean {
  if (!privateMemoryStore) return false
  const rootKey = key(privateMemoryStore.root)
  const targetKey = key(path.resolve(candidatePath))
  const relative = path.relative(rootKey, targetKey)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Relocates persistence across all platforms while retaining the per-project source and policy. */
export function installProjectMemoryStorageRoot(directory: string): () => void {
  if (privateMemoryStore) throw new Error('project_memory_storage_host_invalid')
  const requestedRoot = path.resolve(directory)
  fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 })
  const rootStats = fs.lstatSync(requestedRoot, { bigint: true })
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error('project_memory_storage_redirected')
  }
  const canonicalRoot = fs.realpathSync.native(requestedRoot)
  if (key(canonicalRoot) !== key(requestedRoot)) {
    throw new Error('project_memory_storage_redirected')
  }
  const descriptor = process.platform === 'linux'
    ? fs.openSync(canonicalRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    : undefined
  const releasePrivateMutationRoot = registerHostPrivateMutationRoot(canonicalRoot)
  const store: PrivateMemoryStore = {
    root: canonicalRoot,
    dev: rootStats.dev,
    ino: rootStats.ino,
    descriptor,
  }
  privateMemoryStore = store
  let released = false
  return () => {
    if (released) return
    released = true
    releasePrivateMutationRoot()
    if (privateMemoryStore === store) privateMemoryStore = undefined
    if (store.descriptor !== undefined) fs.closeSync(store.descriptor)
  }
}

export function checkPrivateMemoryRoot(store: PrivateMemoryStore = privateMemoryStore!): void {
  if (!store) throw new Error('project_memory_storage_host_invalid')
  if (store.descriptor !== undefined) {
    const retained = fs.fstatSync(store.descriptor, { bigint: true })
    const current = fs.lstatSync(store.root, { bigint: true })
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== retained.dev || current.ino !== retained.ino) {
      throw new Error('project_memory_storage_changed')
    }
    return
  }
  const current = fs.lstatSync(store.root, { bigint: true })
  if (
    !current.isDirectory()
    || current.isSymbolicLink()
    || key(fs.realpathSync.native(store.root)) !== key(store.root)
    || (store.dev > 0n && current.dev !== store.dev)
    || (store.ino > 0n && current.ino !== store.ino)
  ) {
    throw new Error('project_memory_storage_changed')
  }
}

function assertDirectStorageChild(store: PrivateMemoryStore, storagePath: string): void {
  const resolved = path.resolve(storagePath)
  if (key(path.dirname(resolved)) !== key(store.root)) {
    throw new Error('project_memory_storage_redirected')
  }
}

export async function readMemoryDescriptor(descriptor: number, signal?: AbortSignal): Promise<{ content: string; sourceVersion: string }> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const hash = createHash('sha256')
  const chunks: string[] = []
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = 0
  for (;;) {
    abort(signal)
    const count = await new Promise<number>((resolve, reject) => {
      fs.read(descriptor, buffer, 0, buffer.length, position, (error, bytesRead) => (error ? reject(error) : resolve(bytesRead)))
    })
    abort(signal)
    if (!count) break
    position += count
    const bytes = buffer.subarray(0, count)
    hash.update(bytes)
    chunks.push(decoder.decode(bytes, { stream: true }))
  }
  chunks.push(decoder.decode())
  return { content: chunks.join(''), sourceVersion: `sha256:${hash.digest('hex')}` }
}

export async function readPrivateProjectMemory(
  storagePath: string,
  signal?: AbortSignal,
): Promise<{ content: string; sourceVersion: string } | undefined> {
  const store = privateMemoryStore
  if (!store) throw new Error('project_memory_storage_host_invalid')
  checkPrivateMemoryRoot(store)
  assertDirectStorageChild(store, storagePath)
  if (store.descriptor !== undefined) {
    let descriptor: number
    try {
      descriptor = fs.openSync(`/proc/self/fd/${store.descriptor}/${path.basename(storagePath)}`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try {
      const before = fs.fstatSync(descriptor, { bigint: true })
      if (!before.isFile() || before.nlink > 1n) throw new Error('project_memory_storage_not_file')
      const result = await readMemoryDescriptor(descriptor, signal)
      checkPrivateMemoryRoot(store)
      const after = fs.lstatSync(storagePath, { bigint: true })
      if (
        !after.isFile()
        || after.isSymbolicLink()
        || before.dev !== after.dev
        || before.ino !== after.ino
        || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs
        || before.ctimeNs !== after.ctimeNs
      ) {
        throw new Error('project_memory_changed_during_read')
      }
      return result
    } finally {
      fs.closeSync(descriptor)
    }
  }

  let before: fs.BigIntStats
  try {
    before = fs.lstatSync(storagePath, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink > 1n) {
    throw new Error('project_memory_storage_not_file')
  }
  if (key(fs.realpathSync.native(storagePath)) !== key(path.resolve(storagePath))) {
    throw new Error('project_memory_storage_redirected')
  }
  const descriptor = fs.openSync(storagePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true })
    if (
      !opened.isFile()
      || (before.dev > 0n && opened.dev !== before.dev)
      || (before.ino > 0n && opened.ino !== before.ino)
      || opened.size !== before.size
      || opened.mtimeNs !== before.mtimeNs
    ) {
      throw new Error('project_memory_changed_during_read')
    }
    const result = await readMemoryDescriptor(descriptor, signal)
    checkPrivateMemoryRoot(store)
    const after = fs.lstatSync(storagePath, { bigint: true })
    if (
      after.isSymbolicLink()
      || !after.isFile()
      || (before.dev > 0n && after.dev !== before.dev)
      || (before.ino > 0n && after.ino !== before.ino)
      || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs
    ) {
      throw new Error('project_memory_changed_during_read')
    }
    return result
  } finally {
    fs.closeSync(descriptor)
  }
}

export function createEmptyPrivateProjectMemoryFile(storagePath: string): void {
  const store = privateMemoryStore
  if (!store) throw new Error('project_memory_storage_host_invalid')
  checkPrivateMemoryRoot(store)
  assertDirectStorageChild(store, storagePath)
  if (store.descriptor !== undefined) {
    try {
      const descriptor = fs.openSync(
        `/proc/self/fd/${store.descriptor}/${path.basename(storagePath)}`,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
        0o600,
      )
      fs.closeSync(descriptor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = fs.lstatSync(storagePath, { bigint: true })
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('project_memory_storage_not_file')
    }
    return
  }

  try {
    const existing = fs.lstatSync(storagePath, { bigint: true })
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('project_memory_storage_not_file')
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const descriptor = fs.openSync(
    storagePath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  )
  fs.closeSync(descriptor)
}

export async function writePrivateProjectMemoryAtomically(input: {
  storagePath: string
  content: string
  expectedPrivateSourceVersion: string | null
}): Promise<{ sourceVersion: string }> {
  const store = privateMemoryStore
  if (!store) throw new Error('project_memory_storage_host_invalid')
  checkPrivateMemoryRoot(store)
  assertDirectStorageChild(store, input.storagePath)
  const existing = await readPrivateProjectMemory(input.storagePath)
  if (input.expectedPrivateSourceVersion === null) {
    if (existing !== undefined) throw new Error('workspace_file_observation_stale')
  } else if (!existing || existing.sourceVersion !== input.expectedPrivateSourceVersion) {
    throw new Error('workspace_file_observation_stale')
  }
  const stagingName = `${path.basename(input.storagePath)}.${randomUUID()}.tmp`
  const stagingPath = path.join(store.root, stagingName)
  const bytes = Buffer.from(input.content, 'utf8')
  const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const descriptor = store.descriptor !== undefined
    ? fs.openSync(`/proc/self/fd/${store.descriptor}/${stagingName}`, openFlags, 0o600)
    : fs.openSync(stagingPath, openFlags, 0o600)
  try {
    let written = 0
    while (written < bytes.byteLength) {
      written += fs.writeSync(descriptor, bytes, written, bytes.byteLength - written)
    }
    fs.fsyncSync(descriptor)
  } catch (error) {
    fs.closeSync(descriptor)
    try { fs.unlinkSync(stagingPath) } catch { /* ignore */ }
    throw error
  }
  fs.closeSync(descriptor)
  try {
    checkPrivateMemoryRoot(store)
    if (fs.existsSync(input.storagePath)) {
      const targetStats = fs.lstatSync(input.storagePath, { bigint: true })
      if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
        throw new Error('project_memory_storage_not_file')
      }
    }
    fs.renameSync(stagingPath, input.storagePath)
  } catch (error) {
    try { fs.unlinkSync(stagingPath) } catch { /* ignore */ }
    throw error
  }
  const sourceVersion = `sha256:${createHash('sha256').update(bytes).digest('hex')}`
  return { sourceVersion }
}
