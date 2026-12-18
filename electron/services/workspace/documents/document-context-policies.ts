// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import {
  DOCUMENT_INDEX_MANIFEST_PATH,
  parseDocumentIndexManifest,
  type DocumentIndexManifest,
} from '@shared/documents/documentIndex'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import {
  acquireDocumentWorkspaceReadLease,
  documentIndexReadByteLength,
  type DocumentWorkspaceReadBinding,
  type DocumentWorkspaceReadLease,
} from './document-workspace-read-lease'

const MAX_PINNED_EXCERPT_CHARS = 1200
const MAX_PINNED_READ_BYTES = 96 * 1024
const MAX_PINNED_DIRECTORY_ENTRIES = 256
const MAX_PINNED_DIRECTORY_DOCUMENTS = 12
const DOCUMENT_CONTEXT_PROJECTION_CACHE_TTL_MS = 2_000
const MAX_DOCUMENT_CONTEXT_PROJECTION_CACHE_ENTRIES = 64

interface CachedDocumentContextProjection {
  projection: DocumentContextProjection | null
  refreshedAtMs: number
}

interface DocumentContextProjectionRefreshResult {
  ok: boolean
  projection: DocumentContextProjection | null
  reason?: string
}

const documentContextProjectionCache = new BoundedLruMap<string, CachedDocumentContextProjection>(
  MAX_DOCUMENT_CONTEXT_PROJECTION_CACHE_ENTRIES,
)
const documentContextProjectionRefreshes = new Map<string, Promise<DocumentContextProjectionRefreshResult>>()

export interface DocumentContextPinnedEntry {
  path: string
  title: string
  excerpt: string
  source: 'file' | 'folder-home' | 'folder-list'
  missing?: boolean
  readError?: string
}

export interface DocumentContextProjection {
  pinned: DocumentContextPinnedEntry[]
  excluded: string[]
  manifestPath: string
}

export function normalizeDocumentContextPath(value: string | null | undefined): string {
  return (typeof value === 'string' ? value : '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .trim()
}

function uniqueNormalizedPaths(paths: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const output: string[] = []
  for (const rawPath of paths) {
    const normalized = normalizeDocumentContextPath(rawPath)
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    output.push(normalized)
  }
  return output
}

function isExcluded(excluded: ReadonlySet<string>, relativePath: string): boolean {
  let candidate = relativePath.toLowerCase()
  for (;;) {
    if (excluded.has(candidate)) return true
    const slash = candidate.lastIndexOf('/')
    if (slash < 0) return false
    candidate = candidate.slice(0, slash)
  }
}

function getFallbackTitle(relativePath: string): string {
  const entryName = normalizeDocumentContextPath(relativePath).split('/').filter(Boolean).at(-1) ?? relativePath
  return entryName.replace(/\.(?:md|markdown|mdx|txt)$/iu, '')
}

function stripFrontmatter(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
}

function resolveMarkdownTitle(raw: string, fallback: string): string {
  const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const titleFromFrontmatter = frontmatter?.[1]
    ?.split(/\r?\n/)
    .map((line) => line.match(/^\s*title\s*:\s*["']?(.+?)["']?\s*$/i)?.[1]?.trim())
    .find((title): title is string => Boolean(title))
  if (titleFromFrontmatter) {
    return titleFromFrontmatter
  }

  const titleFromHeading = stripFrontmatter(raw)
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*#\s+(.+?)\s*#*\s*$/)?.[1]?.trim())
    .find((title): title is string => Boolean(title))

  return titleFromHeading || fallback
}

function createExcerpt(raw: string): string {
  const body = stripFrontmatter(raw)
  const excerpt = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 18)
    .join('\n')
  if (excerpt.length <= MAX_PINNED_EXCERPT_CHARS) {
    return excerpt
  }
  return `${excerpt.slice(0, MAX_PINNED_EXCERPT_CHARS - 1)}…`
}

function missingPinnedEntry(
  relativePath: string,
  source: DocumentContextPinnedEntry['source'],
): DocumentContextPinnedEntry {
  return {
    path: relativePath,
    title: getFallbackTitle(relativePath),
    excerpt: '',
    source,
    missing: true,
  }
}

function unreadablePinnedEntry(
  relativePath: string,
  source: DocumentContextPinnedEntry['source'],
  error: unknown,
): DocumentContextPinnedEntry {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return missingPinnedEntry(relativePath, source)
  return {
    path: relativePath,
    title: getFallbackTitle(relativePath),
    excerpt: '',
    source,
    readError: error instanceof Error ? error.message : 'document_context_source_read_failed',
  }
}

function readPinnedFile(
  lease: DocumentWorkspaceReadLease,
  binding: DocumentWorkspaceReadBinding,
  relativePath: string,
  source: DocumentContextPinnedEntry['source'],
): DocumentContextPinnedEntry {
  const decoder = new TextDecoder()
  const raw = decoder.decode(lease.readFile(binding, MAX_PINNED_READ_BYTES, true), {
    stream: BigInt(binding.identity.byteLength) > BigInt(MAX_PINNED_READ_BYTES),
  })
  return {
    path: relativePath,
    title: resolveMarkdownTitle(raw, getFallbackTitle(relativePath)),
    excerpt: createExcerpt(raw),
    source,
  }
}

async function readPinnedFolder(
  lease: DocumentWorkspaceReadLease,
  binding: DocumentWorkspaceReadBinding,
  relativePath: string,
  excluded: ReadonlySet<string>,
): Promise<DocumentContextPinnedEntry> {
  for (const homeName of ['README.md', 'index.md']) {
    const homePath = path.posix.join(relativePath, homeName)
    if (isExcluded(excluded, homePath)) continue
    const home = lease.resolveExisting(homePath)
    if (home?.identity.kind === 'file') {
      try {
        return readPinnedFile(lease, home, homePath, 'folder-home')
      } catch (error) {
        return unreadablePinnedEntry(homePath, 'folder-home', error)
      }
    }
  }

  const snapshot = await lease.readDirectoryPreview(binding, MAX_PINNED_DIRECTORY_ENTRIES)
  const candidates = snapshot.entries.filter((entry) =>
    entry.identity.kind === 'file'
    && /\.(?:md|markdown|mdx|txt)$/iu.test(entry.name)
    && !isExcluded(excluded, path.posix.join(relativePath, entry.name)),
  )
  const lines = candidates.slice(0, MAX_PINNED_DIRECTORY_DOCUMENTS).map((entry) => `- ${entry.name}`)
  if (snapshot.truncated || candidates.length > lines.length) lines.push('- … (preview bounded)')
  return {
    path: relativePath,
    title: getFallbackTitle(relativePath),
    excerpt: lines.join('\n') || 'Pinned folder has no direct Markdown/MDX/TXT files.',
    source: 'folder-list',
  }
}

function readContextManifest(
  lease: DocumentWorkspaceReadLease,
  binding: DocumentWorkspaceReadBinding,
): DocumentIndexManifest {
  const raw = lease.readFile(binding, documentIndexReadByteLength(binding.identity.byteLength)).toString('utf8').replace(/^\uFEFF/u, '')
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('version' in value) || value.version !== 1) {
    throw new Error('document_context_manifest_version_unsupported')
  }
  return parseDocumentIndexManifest(raw)
}

async function refreshDocumentContextProjectionInBackground(
  workspacePath: string,
  isCurrent: () => boolean,
): Promise<DocumentContextProjectionRefreshResult> {
  let lease: DocumentWorkspaceReadLease | null = null
  try {
    if (!isCurrent()) throw new Error('document_context_refresh_superseded')
    lease = acquireDocumentWorkspaceReadLease(workspacePath)
    const manifestBinding = lease.resolveExisting(DOCUMENT_INDEX_MANIFEST_PATH, ['file'])
    if (!manifestBinding) return { ok: true, projection: null }
    const manifest = readContextManifest(lease, manifestBinding)
    const excluded = uniqueNormalizedPaths([
      ...manifest.contextPolicies.excluded,
      ...Object.entries(manifest.overrides)
        .filter(([, override]) => override.excluded === true)
        .map(([overridePath]) => overridePath),
    ])
    const exclusionPaths = new Set(excluded.map((entry) => entry.toLowerCase()))
    const pinned: DocumentContextPinnedEntry[] = []
    for (const pinnedPath of uniqueNormalizedPaths(manifest.contextPolicies.pinned)) {
      if (isExcluded(exclusionPaths, pinnedPath)) continue
      // Yield to the Main loop between sources, even when the complete pass is slow.
      await yieldToEventLoop()
      if (!isCurrent()) throw new Error('document_context_refresh_superseded')
      let source: DocumentContextPinnedEntry['source'] = 'file'
      try {
        const binding = lease.resolveExisting(pinnedPath)
        if (binding?.identity.kind === 'directory') {
          source = 'folder-list'
          pinned.push(await readPinnedFolder(lease, binding, pinnedPath, exclusionPaths))
        } else {
          pinned.push(binding ? readPinnedFile(lease, binding, pinnedPath, source) : missingPinnedEntry(pinnedPath, source))
        }
      } catch (error) {
        pinned.push(unreadablePinnedEntry(pinnedPath, source, error))
      }
    }
    if (!isCurrent()) throw new Error('document_context_refresh_superseded')
    lease.revalidate(manifestBinding, ['file'])
    return {
      ok: true,
      projection: pinned.length || excluded.length
        ? { pinned, excluded, manifestPath: manifestBinding.target.absolutePath }
        : null,
    }
  } catch (error) {
    return {
      ok: false,
      projection: null,
      reason: error instanceof Error ? error.message : 'document_context_projection_refresh_failed',
    }
  } finally {
    lease?.release()
  }
}

function scheduleDocumentContextProjectionRefresh(
  workspacePath: string,
): Promise<DocumentContextProjectionRefreshResult> {
  const normalizedWorkspacePath = path.resolve(workspacePath)
  const existing = documentContextProjectionRefreshes.get(normalizedWorkspacePath)
  if (existing) return existing

  const isCurrent = (): boolean => documentContextProjectionRefreshes.get(normalizedWorkspacePath) === scheduled
  const scheduled: Promise<DocumentContextProjectionRefreshResult> = yieldToEventLoop()
    .then(() => refreshDocumentContextProjectionInBackground(normalizedWorkspacePath, isCurrent))
    .then((result) => {
      if (isCurrent()) {
        documentContextProjectionCache.set(normalizedWorkspacePath, {
          projection: result.projection,
          refreshedAtMs: Date.now(),
        })
      }
      return result
    })
    .finally(() => {
      if (isCurrent()) documentContextProjectionRefreshes.delete(normalizedWorkspacePath)
    })
  documentContextProjectionRefreshes.set(normalizedWorkspacePath, scheduled)
  return scheduled
}

export function waitForScheduledDocumentContextProjectionRefreshForWorkspace(
  workspacePath: string,
): Promise<DocumentContextProjectionRefreshResult> {
  return scheduleDocumentContextProjectionRefresh(workspacePath)
}

export function invalidateDocumentContextProjectionCache(workspacePath?: string | null): void {
  if (workspacePath?.trim()) {
    const normalizedWorkspacePath = path.resolve(workspacePath)
    documentContextProjectionCache.delete(normalizedWorkspacePath)
    documentContextProjectionRefreshes.delete(normalizedWorkspacePath)
    return
  }
  documentContextProjectionCache.clear()
  documentContextProjectionRefreshes.clear()
}

export function resetDocumentContextProjectionCacheForTests(): void {
  invalidateDocumentContextProjectionCache()
}

export function resolveWorkspaceDocumentContextProjection(
  workspacePath: string | null | undefined,
): DocumentContextProjection | null {
  if (!workspacePath?.trim()) {
    return null
  }

  const normalizedWorkspacePath = path.resolve(workspacePath)
  // Cross a scheduling boundary before filesystem work. The Chat prefix only
  // reads a last-known-good in-memory projection (or safe null).
  const cached = documentContextProjectionCache.get(normalizedWorkspacePath)
  if (!cached || Date.now() - cached.refreshedAtMs >= DOCUMENT_CONTEXT_PROJECTION_CACHE_TTL_MS) {
    void scheduleDocumentContextProjectionRefresh(normalizedWorkspacePath)
  }
  return cached?.projection ?? null
}
