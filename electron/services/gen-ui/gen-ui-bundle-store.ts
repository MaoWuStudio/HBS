// SPDX-License-Identifier: MPL-2.0
import { renameHostPath } from '../host/rename-path'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  GEN_UI_MAX_BUNDLE_BYTES,
  GEN_UI_MAX_FILE_BYTES,
  GEN_UI_MAX_FILE_COUNT,
  isValidGenUiAuthoringEntryPath,
  normalizeGenUiRelativePath,
} from '@shared/chat/chatUiArtifactDelivery'
import {
  MCP_APPS_HTML_MAX_BYTES,
  type McpToolUiCsp,
} from '@shared/extensions/mcpApps'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { compileGenUiIfNeeded, inferDefaultGenUiEntry } from './gen-ui-jsx-bundler'

const DRAFT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/u
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u

const ALLOWED_TEXT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.jsx',
  '.tsx',
  '.ts',
  '.json',
  '.svg',
  '.txt',
  '.csv',
])

const ALLOWED_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ico',
  '.woff2',
])

const EXTERNAL_RESOURCE_TAG_RE = /<(?:script|link|img|iframe)\b[^>]*(?:\bsrc|\bhref)\s*=\s*["']\s*(?:https?:)?\/\//iu
const EXTERNAL_CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//iu

export interface GenUiSealedBundleManifestFile {
  readonly path: string
  readonly sha256: string
  readonly byteLength: number
}

export interface GenUiSealedBundleManifest {
  readonly schemaVersion: 1
  readonly bundleDigest: string
  readonly createdAt: number
  readonly totalBytes: number
  readonly files: readonly GenUiSealedBundleManifestFile[]
  readonly bundleKind?: 'hbs-gen-ui' | 'mcp-app'
  readonly mcpAppCsp?: McpToolUiCsp
}

export interface SealGenUiBundleInput {
  readonly sessionId: string
  readonly entry?: string
  readonly title?: string
  readonly draftSlug?: string
  readonly files?: Readonly<Record<string, string>>
}

export interface SealGenUiBundleResult {
  readonly bundleDigest: string
  readonly entry: string
  readonly draftSlug: string
  readonly draftPath: string
  readonly totalBytes: number
  readonly fileCount: number
}

export function hashGenUiSessionId(sessionId: string): string {
  return createHash('sha256').update(sessionId.trim()).digest('hex')
}

export function normalizeGenUiDraftSlug(raw: unknown, fallback = 'widget'): string {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (typeof raw !== 'string') throw new Error('gen_ui_draft_slug_invalid')
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 63)
  if (!normalized || !DRAFT_SLUG_RE.test(normalized) || normalized === '.' || normalized === '..') {
    throw new Error('gen_ui_draft_slug_invalid')
  }
  return normalized
}

function sameCanonicalPath(left: string, right: string): boolean {
  const norm = (value: string) => {
    const resolved = path.resolve(value).replace(/[\\/]+$/gu, '')
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return norm(left) === norm(right)
}

function ensureCanonicalDirectoryStep(parentCanonical: string, segment: string): string {
  const candidate = path.join(parentCanonical, segment)
  try {
    fs.mkdirSync(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stats = fs.lstatSync(candidate)
  const canonical = fs.realpathSync.native(candidate)
  if (!stats.isDirectory() || stats.isSymbolicLink() || !sameCanonicalPath(candidate, canonical)) {
    throw new Error('gen_ui_managed_directory_invalid')
  }
  return canonical
}

export function resolveGenUiBundlesRoot(): string {
  let canonical = resolveAppStorageBaseDir()
  canonical = ensureCanonicalDirectoryStep(canonical, 'ui-bundles')
  return canonical
}

export function ensureSessionUiDraftDirectory(
  sessionId: string,
  draftSlugInput?: unknown,
): Readonly<{ draftSlug: string; draftPath: string; sessionRootPath: string }> {
  const trimmedSession = sessionId.trim()
  if (!trimmedSession) throw new Error('gen_ui_session_id_required')
  const draftSlug = normalizeGenUiDraftSlug(draftSlugInput)
  const sessionHash = hashGenUiSessionId(trimmedSession)
  let canonical = resolveAppStorageBaseDir()
  for (const segment of ['session-ui-drafts', sessionHash]) {
    canonical = ensureCanonicalDirectoryStep(canonical, segment)
  }
  const sessionRootPath = canonical
  const draftPath = ensureCanonicalDirectoryStep(sessionRootPath, draftSlug)
  return Object.freeze({ draftSlug, draftPath, sessionRootPath })
}

function assertAllowedExtension(relativePath: string): 'text' | 'binary' {
  const ext = path.posix.extname(relativePath).toLowerCase()
  if (ALLOWED_TEXT_EXTENSIONS.has(ext)) return 'text'
  if (ALLOWED_BINARY_EXTENSIONS.has(ext)) return 'binary'
  throw new Error(`gen_ui_unsupported_file_extension:${relativePath}`)
}

const MODULE_SPECIFIER_RE = /(?:(?:\bimport|\bexport)\s+(?:[^"'`]*?\s+from\s+)?|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/gu

function assertOfflineSafeModuleSpecifiers(relativePath: string, text: string): void {
  const virtualRoot = '/__hbs_draft__'
  const importerPosixDir = path.posix.dirname(`${virtualRoot}/${relativePath}`)
  for (const match of text.matchAll(MODULE_SPECIFIER_RE)) {
    const spec = (match[1] ?? '').trim()
    if (!spec) continue
    if (spec.startsWith('\\\\') || spec.startsWith('//')) {
      throw new Error(`gen_ui_external_network_resource_forbidden:${relativePath}: Network/UNC path "${spec}" is forbidden in offline Interactive Views.`)
    }
    if (/^[a-zA-Z]:[\\/]/u.test(spec) || spec.startsWith('/')) {
      if (spec !== '/__hbs_kit__/ui-kit.js' && spec !== '/__hbs_kit__/ui-kit.css') {
        throw new Error(`gen_ui_import_outside_draft_forbidden:${relativePath}: Absolute path "${spec}" is forbidden; use relative paths inside the draft directory.`)
      }
      continue
    }
    if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('.\\') || spec.startsWith('..\\')) {
      const normalizedSpec = spec.replaceAll('\\', '/')
      const resolved = path.posix.resolve(importerPosixDir, normalizedSpec)
      if (resolved !== virtualRoot && !resolved.startsWith(`${virtualRoot}/`)) {
        throw new Error(`gen_ui_import_outside_draft_forbidden:${relativePath}: Relative import "${spec}" escapes the isolated session UI draft directory.`)
      }
    }
  }
}

function assertOfflineSafeText(relativePath: string, text: string): void {
  const ext = path.posix.extname(relativePath).toLowerCase()
  if (ext === '.html' || ext === '.htm') {
    if (EXTERNAL_RESOURCE_TAG_RE.test(text) || EXTERNAL_CSS_IMPORT_RE.test(text)) {
      throw new Error(
        `gen_ui_external_network_resource_forbidden:${relativePath}: External http(s) scripts, stylesheets, or frames are blocked by the offline sandbox CSP. Use /__hbs_kit__/ui-kit.css and /__hbs_kit__/ui-kit.js or bundle local assets.`,
      )
    }
  } else if (ext === '.css') {
    if (EXTERNAL_CSS_IMPORT_RE.test(text) || /@import\s+(?:url\(\s*)?["']?(?:\\\\|\/\/|\.\.\/)/iu.test(text)) {
      throw new Error(
        `gen_ui_external_network_resource_forbidden:${relativePath}: External or out-of-draft @import URLs are blocked by the offline sandbox.`,
      )
    }
  } else if (ext === '.tsx' || ext === '.ts' || ext === '.jsx' || ext === '.js') {
    assertOfflineSafeModuleSpecifiers(relativePath, text)
  }
}

function writeDraftFilesSafely(draftPath: string, files: Readonly<Record<string, string>>): void {
  const entries = Object.entries(files)
  if (entries.length === 0) throw new Error('gen_ui_files_empty')
  if (entries.length > GEN_UI_MAX_FILE_COUNT) throw new Error('gen_ui_too_many_files')
  for (const [rawRelativePath, content] of entries) {
    const normalized = normalizeGenUiRelativePath(rawRelativePath)
    if (!normalized) throw new Error(`gen_ui_invalid_relative_path:${rawRelativePath}`)
    if (typeof content !== 'string') throw new Error(`gen_ui_invalid_file_content:${normalized}`)
    const kind = assertAllowedExtension(normalized)
    if (kind !== 'text') throw new Error(`gen_ui_inline_files_text_only:${normalized}`)
    const bytes = Buffer.from(content, 'utf8')
    if (bytes.byteLength > GEN_UI_MAX_FILE_BYTES) {
      throw new Error(`gen_ui_file_too_large:${normalized}`)
    }
    assertOfflineSafeText(normalized, content)
    const segments = normalized.split('/')
    let dir = draftPath
    for (let index = 0; index < segments.length - 1; index += 1) {
      dir = ensureCanonicalDirectoryStep(dir, segments[index])
    }
    const filePath = path.join(dir, segments[segments.length - 1])
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`gen_ui_symlink_forbidden:${normalized}`)
    }
    fs.writeFileSync(filePath, bytes)
  }
}

function collectDirectoryFiles(rootCanonical: string): Map<string, Buffer> {
  const collected = new Map<string, Buffer>()
  let totalBytes = 0
  const walk = (currentDir: string, prefix: string) => {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true })
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.tmp-')) continue
      const fullPath = path.join(currentDir, dirent.name)
      const lstat = fs.lstatSync(fullPath)
      if (lstat.isSymbolicLink()) {
        throw new Error(`gen_ui_symlink_forbidden:${prefix}${dirent.name}`)
      }
      const relPosix = prefix ? `${prefix}/${dirent.name}` : dirent.name
      const normalized = normalizeGenUiRelativePath(relPosix)
      if (!normalized) throw new Error(`gen_ui_invalid_relative_path:${relPosix}`)
      if (lstat.isDirectory()) {
        walk(fullPath, normalized)
        continue
      }
      if (!lstat.isFile()) continue
      if (collected.size >= GEN_UI_MAX_FILE_COUNT) {
        throw new Error('gen_ui_too_many_files')
      }
      if (lstat.size > GEN_UI_MAX_FILE_BYTES) {
        throw new Error(`gen_ui_file_too_large:${normalized}`)
      }
      totalBytes += lstat.size
      if (totalBytes > GEN_UI_MAX_BUNDLE_BYTES) {
        throw new Error('gen_ui_bundle_too_large')
      }
      const kind = assertAllowedExtension(normalized)
      const bytes = fs.readFileSync(fullPath)
      if (kind === 'text') {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        assertOfflineSafeText(normalized, decoded)
      }
      collected.set(normalized, bytes)
    }
  }
  walk(rootCanonical, '')
  return collected
}

async function publishBundle(stagingDir: string, finalBundleDir: string, manifestPath: string, assertCurrent?: () => void) {
  try {
    await renameHostPath(stagingDir, finalBundleDir, assertCurrent)
  } catch (error) {
    // Another request can have finished publishing the exact same digest during the wait.
    if (!fs.existsSync(manifestPath)) throw error
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

export async function sealGenUiBundle(input: SealGenUiBundleInput, assertCurrent?: () => void): Promise<SealGenUiBundleResult> {
  if (input.entry !== undefined && !isValidGenUiAuthoringEntryPath(input.entry)) {
    throw new Error('gen_ui_entry_must_be_relative_html: Entry must be a relative .html, .htm, .tsx, or .jsx path.')
  }
  const { draftSlug, draftPath } = ensureSessionUiDraftDirectory(input.sessionId, input.draftSlug)

  if (input.files && Object.keys(input.files).length > 0) {
    // Replace previous staged files in this draft slug when an inline file map is supplied
    // so removed files from an earlier draft do not linger unintentionally.
    for (const child of fs.readdirSync(draftPath)) {
      fs.rmSync(path.join(draftPath, child), { recursive: true, force: true })
    }
    writeDraftFilesSafely(draftPath, input.files)
  }

  const collected = collectDirectoryFiles(draftPath)
  if (collected.size === 0) {
    throw new Error('gen_ui_bundle_empty')
  }
  const requestedEntry = input.entry === undefined
    ? inferDefaultGenUiEntry(collected)
    : normalizeGenUiRelativePath(input.entry)!
  if (!collected.has(requestedEntry)) {
    throw new Error(`gen_ui_entry_not_found:${requestedEntry}`)
  }

  const { sealedEntry: normalizedEntry } = compileGenUiIfNeeded({
    canonicalDraftRoot: draftPath,
    normalizedEntry: requestedEntry,
    title: input.title,
    collected,
  })

  const sortedPaths = [...collected.keys()].sort((left, right) => left.localeCompare(right))
  const digestHash = createHash('sha256')
  digestHash.update('hbs-gen-ui-bundle-v1\0')
  const manifestFiles: GenUiSealedBundleManifestFile[] = []
  let totalBytes = 0

  for (const relPath of sortedPaths) {
    const bytes = collected.get(relPath)!
    if (bytes.byteLength > GEN_UI_MAX_FILE_BYTES) {
      throw new Error(`gen_ui_file_too_large:${relPath}`)
    }
    const fileSha256 = createHash('sha256').update(bytes).digest('hex')
    totalBytes += bytes.byteLength
    if (totalBytes > GEN_UI_MAX_BUNDLE_BYTES) {
      throw new Error('gen_ui_bundle_too_large')
    }
    digestHash.update(`${relPath}\0${fileSha256}\0${bytes.byteLength}\n`)
    manifestFiles.push({ path: relPath, sha256: fileSha256, byteLength: bytes.byteLength })
  }

  const bundleDigest = digestHash.digest('hex')
  const bundlesRoot = resolveGenUiBundlesRoot()
  const finalBundleDir = path.join(bundlesRoot, bundleDigest)
  const manifestPath = path.join(finalBundleDir, 'manifest.json')

  if (!fs.existsSync(manifestPath)) {
    const stagingDir = path.join(bundlesRoot, `.tmp-${bundleDigest.slice(0, 12)}-${randomUUID()}`)
    fs.mkdirSync(path.join(stagingDir, 'files'), { recursive: true })
    try {
      for (const relPath of sortedPaths) {
        const targetFile = path.join(stagingDir, 'files', ...relPath.split('/'))
        fs.mkdirSync(path.dirname(targetFile), { recursive: true })
        fs.writeFileSync(targetFile, collected.get(relPath)!)
      }
      const manifest: GenUiSealedBundleManifest = {
        schemaVersion: 1,
        bundleDigest,
        createdAt: Date.now(),
        totalBytes,
        files: manifestFiles,
      }
      fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
      await publishBundle(stagingDir, finalBundleDir, manifestPath, assertCurrent)
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true })
      throw error
    }
  }

  return Object.freeze({
    bundleDigest,
    entry: normalizedEntry,
    draftSlug,
    draftPath,
    totalBytes,
    fileCount: manifestFiles.length,
  })
}

export function hasGenUiBundle(bundleDigest: string): boolean {
  if (!SHA256_HEX_RE.test(bundleDigest)) return false
  try {
    const manifestPath = path.join(resolveGenUiBundlesRoot(), bundleDigest, 'manifest.json')
    return fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()
  } catch {
    return false
  }
}

export function readGenUiBundleManifest(bundleDigest: string): GenUiSealedBundleManifest | null {
  if (!SHA256_HEX_RE.test(bundleDigest)) return null
  try {
    const manifestPath = path.join(resolveGenUiBundlesRoot(), bundleDigest, 'manifest.json')
    if (!fs.existsSync(manifestPath)) return null
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const manifest = parsed as GenUiSealedBundleManifest
    return manifest.schemaVersion === 1 && manifest.bundleDigest === bundleDigest ? manifest : null
  } catch {
    return null
  }
}

export async function sealMcpAppHtmlBundle(input: Readonly<{
  html: string
  csp?: McpToolUiCsp
}>, assertCurrent?: () => void): Promise<Readonly<{ bundleDigest: string; entry: 'index.html'; totalBytes: number }>> {
  if (typeof input.html !== 'string' || !input.html.trim()) {
    throw new Error('mcp_app_html_empty')
  }
  const htmlBytes = Buffer.from(input.html, 'utf8')
  if (htmlBytes.byteLength > MCP_APPS_HTML_MAX_BYTES) {
    throw new Error('mcp_app_html_too_large')
  }
  const fileSha256 = createHash('sha256').update(htmlBytes).digest('hex')
  const cspJson = input.csp ? JSON.stringify(input.csp) : ''
  const bundleDigest = createHash('sha256')
    .update('hbs-mcp-app-bundle-v1\0')
    .update(`index.html\0${fileSha256}\0${htmlBytes.byteLength}\n`)
    .update(cspJson)
    .digest('hex')

  const bundlesRoot = resolveGenUiBundlesRoot()
  const finalBundleDir = path.join(bundlesRoot, bundleDigest)
  const manifestPath = path.join(finalBundleDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    const stagingDir = path.join(bundlesRoot, `.tmp-${bundleDigest.slice(0, 12)}-${randomUUID()}`)
    fs.mkdirSync(path.join(stagingDir, 'files'), { recursive: true })
    try {
      fs.writeFileSync(path.join(stagingDir, 'files', 'index.html'), htmlBytes)
      const manifest: GenUiSealedBundleManifest = {
        schemaVersion: 1,
        bundleDigest,
        createdAt: Date.now(),
        totalBytes: htmlBytes.byteLength,
        files: [{ path: 'index.html', sha256: fileSha256, byteLength: htmlBytes.byteLength }],
        bundleKind: 'mcp-app',
        ...(input.csp ? { mcpAppCsp: input.csp } : {}),
      }
      fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
      await publishBundle(stagingDir, finalBundleDir, manifestPath, assertCurrent)
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true })
      throw error
    }
  }
  return Object.freeze({
    bundleDigest,
    entry: 'index.html' as const,
    totalBytes: htmlBytes.byteLength,
  })
}

export function readGenUiBundleFile(bundleDigest: string, relativePathInput: string): Buffer | null {
  if (!SHA256_HEX_RE.test(bundleDigest)) return null
  const normalized = normalizeGenUiRelativePath(relativePathInput)
  if (!normalized) return null
  try {
    const filesRoot = path.join(resolveGenUiBundlesRoot(), bundleDigest, 'files')
    if (!fs.existsSync(filesRoot)) return null
    const canonicalRoot = fs.realpathSync.native(filesRoot)
    const targetPath = path.join(canonicalRoot, ...normalized.split('/'))
    if (!fs.existsSync(targetPath)) return null
    const lstat = fs.lstatSync(targetPath)
    if (!lstat.isFile() || lstat.isSymbolicLink()) return null
    const canonicalTarget = fs.realpathSync.native(targetPath)
    const relCheck = path.relative(canonicalRoot, canonicalTarget)
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null
    return fs.readFileSync(canonicalTarget)
  } catch {
    return null
  }
}

export function deleteSessionUiDrafts(sessionIds: readonly string[]): void {
  try {
    const baseDir = path.join(resolveAppStorageBaseDir(), 'session-ui-drafts')
    if (!fs.existsSync(baseDir)) return
    for (const sessionId of sessionIds) {
      const trimmed = sessionId.trim()
      if (!trimmed) continue
      const target = path.join(baseDir, hashGenUiSessionId(trimmed))
      fs.rmSync(target, { recursive: true, force: true })
    }
  } catch {
    // Best-effort cleanup on permanent deletion; never crash shutdown or deletion commits.
  }
}

export function sweepUnreferencedGenUiBundles(
  referencedDigests: ReadonlySet<string>,
  options: { minAgeMs?: number; now?: number } = {},
): number {
  const minAgeMs = options.minAgeMs ?? 60_000
  const now = options.now ?? Date.now()
  let removed = 0
  try {
    const bundlesRoot = path.join(resolveAppStorageBaseDir(), 'ui-bundles')
    if (!fs.existsSync(bundlesRoot)) return 0
    for (const entry of fs.readdirSync(bundlesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SHA256_HEX_RE.test(entry.name)) continue
      if (referencedDigests.has(entry.name)) continue
      const dirPath = path.join(bundlesRoot, entry.name)
      const stat = fs.statSync(dirPath)
      if (now - stat.mtimeMs < minAgeMs) continue
      fs.rmSync(dirPath, { recursive: true, force: true })
      removed += 1
    }
  } catch {
    // Isolate storage GC issues from session operations.
  }
  return removed
}
