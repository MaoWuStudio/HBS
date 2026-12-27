// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, existsSync, lstatSync, promises as fs, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { isEnginePackage } from '@shared/contracts/localModelCatalog'
import { hash, object, sha256, weightPath } from './engine-manifest'
import type { LibraryItem, ModelLibrary } from '@shared/contracts/localRuntime'
import { modelRecipes, type ModelRecipe } from './model-engines'

const directory = 'model-runtimes'
const managedTree = (file: string) => ['env', 'cache', 'interpreters', 'uv-cache'].includes(path.basename(file))
const invalid = () => new Error('model_library_invalid')
const inside = (root: string, file: string) => {
  const rel = path.relative(root, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}
const same = (left: string, right: string) => path.relative(left, right) === ''
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
  return undefined
}
async function folders(folder: string) {
  return await fs.readdir(folder).catch(missing) ?? []
}

function validateRoot(root: string) {
  if (!path.isAbsolute(root) || path.basename(root) !== directory || path.resolve(root) !== root) throw invalid()
  if (existsSync(root) && (!lstatSync(root).isDirectory() || !same(realpathSync.native(root), root))) throw invalid()
  return root
}

function parseRecord(data: string) {
  try { return JSON.parse(data) }
  catch { throw invalid() }
}

interface Settings { root: string; budgetMiB: number }

/** The renderer can pick a parent via a native dialog but never supplies an arbitrary filesystem path. */
export function readLibrarySettings(home: string): Settings {
  const config = path.join(home, 'model-library.json')
  if (!existsSync(config)) return { root: validateRoot(path.join(home, directory)), budgetMiB: 0 }
  const data = parseRecord(readFileSync(config, 'utf8'))
  if (data?.version !== 1 || typeof data.root !== 'string' || !Number.isSafeInteger(data.budgetMiB) || data.budgetMiB < 0) throw invalid()
  return { root: validateRoot(data.root), budgetMiB: data.budgetMiB }
}

export async function saveLibrarySettings(home: string, settings: Settings) {
  const config = path.join(home, 'model-library.json')
  const tmp = config + '.' + randomUUID()
  await fs.writeFile(tmp, JSON.stringify({ version: 1, ...settings }), { flag: 'wx', mode: 0o600 })
  try { await fs.rename(tmp, config) }
  finally { await fs.rm(tmp, { force: true }) }
}

type Group = 'weights' | 'dependencies' | 'cache' | 'marker'
interface Part { file: string; group: Group; id?: string; digest?: string }
interface Entry extends LibraryItem { version: string }
interface Inventory { root: string; entries: Entry[]; parts: Part[] }

async function safePath(root: string, file: string) {
  if (!inside(root, file) || same(root, file)) throw invalid()
  let current = root
  for (const name of path.relative(root, file).split(path.sep)) {
    current = path.join(current, name)
    const stat = await fs.lstat(current).catch(missing)
    if (!stat) return false
    if (stat.isSymbolicLink() || !stat.isDirectory() && (!same(current, file) || !stat.isFile())) throw invalid()
  }
  return true
}

// An inactive engine's inventory is data only. It cannot authorize a launch or an arbitrary deletion.
async function retainedEngine(root: string, id: string) {
  if (!isEnginePackage(id)) return
  const file = path.join(root, id, '1', 'engine.json')
  if (!await safePath(root, file)) return
  const data = await fs.readFile(file, 'utf8')
  if ('ext-' + sha256(data).slice(0, 40) !== id) throw invalid()
  const raw = object(parseRecord(data))
  if (!Array.isArray(raw.files) || typeof raw.model !== 'string' || typeof raw.estimateMiB !== 'number') throw invalid()
  const files = raw.files.map(item => {
    const { file, sha256 } = object(item)
    if (!weightPath(file) || !hash(sha256)) throw invalid()
    return { file, sha256 }
  })
  return { id, version: '1', model: raw.model, estimateMiB: raw.estimateMiB, weights: { files },
    base: undefined, sourceFolder: undefined, code: undefined }
}

// Only known, managed paths can be removed. Never use a path read from installed.json for deletion.
async function inventory(root: string, configured: ModelRecipe[]): Promise<Inventory> {
  validateRoot(root)
  const entries: Entry[] = []
  const parts: Part[] = []
  const references: { name: string; target: string; self?: string }[] = []
  const add = async (file: string, group: Group, id?: string, digest?: string) => {
    if (!await safePath(root, file)) return
    const tree = managedTree(file)
    if ((await fs.lstat(file)).isDirectory() !== tree) throw invalid()
    parts.push({ file, group, id, digest })
  }
  await add(path.join(root, 'interpreters'), 'dependencies')
  await add(path.join(root, 'uv-cache'), 'cache')
  for (const id of await folders(root)) {
    // A removed channel may leave a custom package on disk. Recognize only host-derived names.
    const template = Object.values(modelRecipes).find(r => id === r.id ||
      id.startsWith(r.id + '-') && /^[a-f0-9]{64}$/u.test(id.slice(r.id.length + 1))) ?? await retainedEngine(root, id)
    if (!template) continue
    const { version } = template
    const folder = path.join(root, id, version)
    if (!await safePath(root, folder)) continue
    const marker = path.join(folder, 'installed.json')
    const installed = await safePath(root, marker)
    const record = installed ? parseRecord(await fs.readFile(marker, 'utf8')) : undefined
    const weights = path.join(folder, 'weights')
    const model = configured.find(r => r.id === id)?.model ?? (typeof record?.model === 'string' ? record.model : id === template.id ? template.model : id)
    const location = record?.weights ?? weights
    if (installed && (record?.version !== version || typeof location !== 'string' || !path.isAbsolute(location))) throw invalid()
    const imported = !same(location, weights)
    if (installed) {
      references.push({ name: model, target: location, self: id })
      if (template.base) {
        const base = record.baseWeights ?? path.join(root, template.base.id, template.base.version, 'weights')
        if (typeof base !== 'string' || !path.isAbsolute(base)) throw invalid()
        references.push({ name: model, target: base })
      }
    }
    const start = parts.length
    await add(marker, 'marker', id)
    if (isEnginePackage(id)) await add(path.join(folder, 'engine.json'), 'dependencies', id)
    for (const name of ['uv', 'uv.exe', 'uv.whl', 'cache']) await add(path.join(folder, name), 'cache', id)
    await add(path.join(folder, 'env'), 'dependencies', id)
    for (const [kind, dir, files] of [
      ['weights', weights, template.weights.files],
      ['dependencies', path.join(folder, template.sourceFolder ?? 'code'), template.code?.files ?? []],
    ] as const) {
      for (const item of files) {
        const file = path.join(dir, item.file)
        const digest = kind === 'weights' && !imported ? record?.digests?.[item.file] ?? item.sha256 : undefined
        await add(file, kind, id, hash(digest) ? digest : undefined)
        await add(file + '.part', 'cache', id)
      }
    }
    if (parts.length > start) entries.push({ id, version, model, imported, installed, usedBy: [], weightBytes: 0,
      base: template.base && modelRecipes[template.base.id]?.model, estimateMiB: template.estimateMiB })
  }
  for (const { name, target, self } of references) {
    if (!inside(root, target)) continue
    const owner = entries.find(row => same(target, path.join(root, row.id, row.version, 'weights')))
    if (!owner) throw invalid()
    if (owner.id !== self) owner.usedBy.push(name)
  }
  return { root, entries, parts }
}

/** Rebuild from owned files, including disabled plugins. Never trust an imported path as a source of hard links. */
export async function weightIndex(root: string) {
  const index = new Map<string, string[]>()
  for (const { file, digest } of (await inventory(root, [])).parts) {
    if (digest) index.set(digest, [...index.get(digest) ?? [], file])
  }
  return index
}

async function visit(folder: string, each: (file: string) => Promise<void>) {
  const names = await fs.readdir(folder)
  for (let i = 0; i < names.length; i += 32) {
    const batch = await Promise.allSettled(names.slice(i, i + 32).map(name => each(path.join(folder, name))))
    const failed = batch.find(item => item.status === 'rejected')
    if (failed) throw failed.reason
  }
}

export async function inspectLibrary(root: string, configured: ModelRecipe[]): Promise<ModelLibrary> {
  const { entries, parts } = await inventory(root, configured)
  const seen = new Set<string>()
  async function measure(file: string): Promise<number> {
    const stat = await fs.lstat(file, { bigint: true }).catch(missing)
    if (!stat || stat.isSymbolicLink()) return 0
    if (stat.isDirectory()) {
      let sum = 0
      await visit(file, async child => { const bytes = await measure(child); sum += bytes })
      return sum
    }
    if (stat.nlink > 1n) {
      const key = stat.dev + ':' + stat.ino
      if (seen.has(key)) return 0
      seen.add(key)
    }
    return Number(stat.size)
  }
  const links = new Map<string, Set<Entry>>()
  const totals = { weights: 0, dependencies: 0, cache: 0 }
  // Attribute shared uv hard links to installed environments before counting reclaimable cache.
  for (const group of ['weights', 'dependencies', 'cache'] as const) {
    for (const part of parts) if (part.group === group) {
      const size = await measure(part.file)
      totals[group] += size
      if (group === 'weights') {
        const row = entries.find(entry => entry.id === part.id)!
        const stat = await fs.lstat(part.file, { bigint: true })
        row.weightBytes += Number(stat.size)
        if (stat.nlink > 1n) {
          const key = stat.dev + ':' + stat.ino
          const peers = links.get(key) ?? new Set<Entry>()
          peers.add(row)
          links.set(key, peers)
        }
      }
    }
  }
  for (const peers of links.values()) for (const row of peers) {
    const others = [...peers].filter(other => other !== row).map(other => other.model)
    if (others.length) row.sharedWith = [...new Set([...row.sharedWith ?? [], ...others])]
  }
  return { root, ...totals, items: entries.map(({ version: _version, ...item }) => item) }
}

async function removeParts(root: string, parts: Part[]) {
  for (const { file } of parts) {
    if (await safePath(root, file)) {
      const tree = managedTree(file)
      await fs.rm(file, { recursive: tree, force: true })
    }
    for (let dir = path.dirname(file); !same(dir, root); dir = path.dirname(dir)) {
      if ((await folders(dir)).length) break
      await fs.rmdir(dir).catch(missing)
    }
  }
}

export async function cleanLibrary(root: string, configured: ModelRecipe[], uninstall?: string) {
  const { entries, parts } = await inventory(root, configured)
  if (!uninstall) return removeParts(root, parts.filter(item => item.group === 'cache'))
  const entry = entries.find(item => item.id === uninstall)
  if (!entry) throw invalid()
  if (entry.usedBy.length && !entry.installed) throw new Error('model_library_referenced')
  const lastEnvironment = !parts.some(item => item.id && item.id !== uninstall && item.group === 'dependencies')
  await removeParts(root, parts.filter(item => item.id === uninstall
    ? !entry.usedBy.length || item.group !== 'weights'
    : !item.id && item.group === 'dependencies' && lastEnvironment))
}

async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Rebase only managed absolute paths. A failed copy cannot publish a half-migrated library. */
export async function migrateLibrary(home: string, settings: Settings, configured: ModelRecipe[], parent: string): Promise<Settings & { remainingSource?: string }> {
  const root = settings.root
  const target = path.join(await fs.realpath(parent), directory)
  if (same(root, target)) return settings
  if (inside(root, target) || inside(target, root) || inside(target, home) || existsSync(target)) throw new Error('model_library_conflict')
  const { parts } = await inventory(root, configured)
  const rebase = (file: string) => inside(root, file) ? path.join(target, path.relative(root, file)) : file
  const links = new Map<string, Promise<string>>()
  async function copy(file: string, verify = false): Promise<void> {
    const dst = rebase(file)
    const stat = await fs.lstat(file, { bigint: true })
    if (stat.isSymbolicLink()) {
      const link = path.resolve(path.dirname(file), await fs.readlink(file))
      if (!inside(root, link)) throw invalid()
      const type = process.platform === 'win32' && (await fs.stat(file)).isDirectory() ? 'junction' : 'file'
      await fs.symlink(rebase(link), dst, type)
    } else if (stat.isDirectory()) {
      await fs.mkdir(dst)
      await visit(file, copy)
    } else if (stat.isFile()) {
      const key = stat.dev + ':' + stat.ino
      const prior = links.get(key)
      if (prior && stat.nlink > 1n) return fs.link(await prior, dst)
      const transfer = (async () => {
        if (path.basename(file) === 'pyvenv.cfg' && path.basename(path.dirname(file)) === 'env') {
          const config = await fs.readFile(file, 'utf8')
          await fs.writeFile(dst, config.replaceAll(root, () => target), { flag: 'wx' })
        } else {
          await fs.copyFile(file, dst, constants.COPYFILE_EXCL)
          if ((await fs.stat(dst, { bigint: true })).size !== stat.size ||
            (verify || stat.size >= 1024n * 1024n) && await digest(file) !== await digest(dst)) throw invalid()
        }
        return dst
      })()
      if (stat.nlink > 1n) links.set(key, transfer)
      await transfer
    } else throw invalid()
  }

  await fs.mkdir(target)
  const next = { ...settings, root: target }
  try {
    for (const { file, group } of parts) {
      await fs.mkdir(path.dirname(rebase(file)), { recursive: true })
      if (group === 'marker') {
        const record = parseRecord(await fs.readFile(file, 'utf8'))
        record.weights = rebase(record.weights)
        if (record.baseWeights) record.baseWeights = rebase(record.baseWeights)
        await fs.writeFile(rebase(file), JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      } else await copy(file, group === 'weights' || group === 'dependencies' && !managedTree(file))
    }
    await saveLibrarySettings(home, next)
  } catch (error) {
    // All in-flight copies settle before removing the newly created tree.
    await fs.rm(validateRoot(target), { recursive: true, force: true })
    throw error
  }
  try {
    await removeParts(root, parts)
    await fs.rmdir(root).catch(missing)
  } catch { return { ...next, remainingSource: root } }
  return next
}
