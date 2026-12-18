// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { prepareRuntimeCommandHostPrivatePath, verifyRuntimeCommandHostPrivatePath } from '../runtime-command/runtime-command-evidence-log'
import { captureGrepDirectoryId, removeEmptyWindowsGrepDirectories, windowsGrepDirectoryName } from './windows-grep-input-cleanup'

const prefix = 'hbs-structured-search-'
const queryName = /^hbs-structured-search-([1-9]\d*)-[A-Za-z0-9_-]{43}$/u
const privateRoot = () => path.join(resolveAppStorageBaseDir(), 'grep-input-v1-win32')
let prepared: { root: string; id: string; proof: Awaited<ReturnType<typeof prepareRuntimeCommandHostPrivatePath>> } | undefined
const preparing = new Map<string, Promise<string>>()

async function prepareInputRoot(root: string): Promise<string> {
  const created = await fs.promises.mkdir(root, { recursive: true, mode: 0o700 })
  const id = await captureGrepDirectoryId(root)
  if (prepared?.root === root && prepared.id === id) {
    await verifyRuntimeCommandHostPrivatePath(prepared.proof)
  } else {
    const proof = await prepareRuntimeCommandHostPrivatePath({
      absolutePath: root, kind: 'directory', newlyCreatedDirectory: created !== undefined,
    })
    prepared = { root, id, proof }
  }
  return id
}

export async function createStructuredSearchInputDirectory(): Promise<string> {
  if (process.platform !== 'win32') return fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  const root = privateRoot()
  // Concurrent searches must share the creator's ACL initialization. Later
  // searches independently recheck the directory before publishing a query.
  let ready = preparing.get(root)
  if (!ready) {
    ready = prepareInputRoot(root).finally(() => preparing.delete(root))
    preparing.set(root, ready)
  }
  const id = await ready
  if (await captureGrepDirectoryId(root) !== id) throw new Error('Grep input directory changed')
  const pending = path.join(root, '.alloc-' + randomUUID())
  await fs.promises.mkdir(pending, { mode: 0o700 })
  const leaf = await captureGrepDirectoryId(pending)
  const directory = path.join(root, windowsGrepDirectoryName(process.pid, id, leaf))
  // Publish the actual object identities before the first input is created.
  // A process killed before rename can leave only an unclaimed empty folder.
  let location = pending
  try {
    await fs.promises.rename(pending, directory)
    location = directory
    if (await captureGrepDirectoryId(directory) !== leaf || await captureGrepDirectoryId(root) !== id) throw new Error('Grep input directory changed')
  } catch (error) {
    enqueueRemoval(root, id, path.basename(location), leaf)
    throw error
  }
  return directory
}

// Input handles always close before result delivery. Empty directory removal
// can share one Win32 helper across queries without holding up the next page.
const removals = new Map<string, { root: string; id: string; children: { name: string; id: string }[] }>()
let draining: Promise<void> | undefined

function enqueueRemoval(root: string, id: string, name: string, leaf: string): void {
  const key = root + '\0' + id
  const batch = removals.get(key)
  if (batch) batch.children.push({ name, id: leaf })
  else removals.set(key, { root, id, children: [{ name, id: leaf }] })
  draining ??= Promise.resolve().then(async () => {
    try {
      while (removals.size) {
        const [nextKey, next] = removals.entries().next().value!
        removals.delete(nextKey)
        await removeEmptyWindowsGrepDirectories(next.root, next.id, next.children)
          .catch(() => console.error('[Grep] Empty input directory cleanup failed.'))
      }
    } finally { draining = undefined }
  })
}

export async function retireStructuredSearchInputDirectory(directory: string): Promise<void> {
  if (process.platform !== 'win32') {
    await fs.promises.rmdir(directory).catch(() => undefined)
    return
  }
  const name = path.basename(directory), root = path.dirname(directory)
  try {
    const [rootId, leaf] = await Promise.all([captureGrepDirectoryId(root), captureGrepDirectoryId(directory)])
    if (windowsGrepDirectoryName(process.pid, rootId, leaf) === name) enqueueRemoval(root, rootId, name, leaf)
  } catch { /* Missing, inaccessible and redirected paths stay untouched. */ }
}

export async function finishGrepInputDirectoryCleanup(): Promise<void> {
  await draining
}

/** Only the versioned root of this profile is eligible. All query directories
 * are direct children, so cleanup never walks an abandoned search tree. */
export async function cleanupAbandonedGrepInputs(): Promise<void> {
  if (process.platform !== 'win32') return
  const root = privateRoot()
  let rootId: string
  let entries: fs.Dirent[]
  try {
    rootId = await captureGrepDirectoryId(root)
    entries = await fs.promises.readdir(root, { withFileTypes: true })
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const candidates: { name: string; id: string }[] = []
  for (const entry of entries) {
    const match = queryName.exec(entry.name)
    if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid > 0x7fff_ffff) continue
    try { process.kill(pid, 0); continue }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue }
    try {
      const id = await captureGrepDirectoryId(path.join(root, entry.name))
      if (entry.name === windowsGrepDirectoryName(pid, rootId, id)) candidates.push({ name: entry.name, id })
    } catch { /* Another cleaner, a replacement, or an inaccessible path. */ }
  }
  if (candidates.length) await removeEmptyWindowsGrepDirectories(root, rootId, candidates)
}
