// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { isInsideExtensionDirectory } from './extension-files'

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/u

export function normalizePluginAuthoringSlug(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('plugin_authoring_slug_invalid')
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\:\0\r\n]/u.test(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
    throw new Error('plugin_authoring_slug_invalid')
  }
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+|[-_.]+$/gu, '')
    .slice(0, 63)
    .replace(/[-_.]+$/gu, '')
  if (normalized && SLUG_RE.test(normalized) && normalized !== '.' && normalized !== '..') {
    return normalized
  }
  if (/[^\x00-\x7f]/u.test(trimmed)) {
    const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 10)
    return `plugin-${hash}`
  }
  throw new Error('plugin_authoring_slug_invalid')
}

function ensureCanonicalDirectoryStep(rootAnchor: string, parentCanonical: string, segment: string): string {
  const candidate = path.join(parentCanonical, segment)
  try {
    fs.mkdirSync(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stats = fs.lstatSync(candidate)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('plugin_authoring_directory_invalid')
  }
  const canonical = fs.realpathSync.native(candidate)
  if (!isInsideExtensionDirectory(rootAnchor, canonical)) {
    throw new Error('plugin_authoring_directory_invalid')
  }
  return canonical
}

export function resolveAuthoringPluginsRoot(): string {
  return path.join(resolveAppStorageBaseDir(), 'authoring', 'plugins')
}

export function isManagedAuthoringPluginSourcePath(candidatePath: string | undefined | null): boolean {
  if (!candidatePath || typeof candidatePath !== 'string') return false
  try {
    const rawRoot = resolveAuthoringPluginsRoot()
    const root = fs.existsSync(rawRoot)
      ? fs.realpathSync.native(rawRoot)
      : fs.existsSync(resolveAppStorageBaseDir())
        ? path.join(fs.realpathSync.native(resolveAppStorageBaseDir()), 'authoring', 'plugins')
        : path.resolve(rawRoot)
    const candidate = fs.existsSync(candidatePath) ? fs.realpathSync.native(candidatePath) : path.resolve(candidatePath)
    const normRoot = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)
    const normCandidate = process.platform === 'win32' ? path.resolve(candidate).toLowerCase() : path.resolve(candidate)
    const relative = process.platform === 'win32'
      ? path.win32.relative(normRoot, normCandidate)
      : path.posix.relative(normRoot, normCandidate)
    return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  } catch {
    return false
  }
}

export function ensureManagedPluginAuthoringDirectory(slugInput: string): Readonly<{ slug: string; sourcePath: string }> {
  const slug = normalizePluginAuthoringSlug(slugInput)
  const baseDir = resolveAppStorageBaseDir()
  fs.mkdirSync(baseDir, { recursive: true })
  const rootAnchor = fs.realpathSync.native(baseDir)
  let canonical = rootAnchor
  for (const segment of ['authoring', 'plugins', slug, 'src']) {
    canonical = ensureCanonicalDirectoryStep(rootAnchor, canonical, segment)
  }
  return Object.freeze({ slug, sourcePath: canonical })
}
