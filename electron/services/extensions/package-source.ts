// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { unzip } from 'fflate'
import { skillResourcePath, type SkillPackageSource } from '@shared/contracts/skillManagement'
import type { ExtensionDiagnostic } from '@shared/extensions/extensionContracts'
import { ensureExtensionDirectory, isIgnoredBundleJunkName, removeExtensionPackageDirectory, requireExtensionDirectory } from './extension-files'
import { extensionRelativePath } from './extension-manifest'
import { createPinnedHttpFetch, defaultRemoteMcpDnsResolver, type FetchPort } from '../tools/mcp/mcp-remote-http'

const MAX_ARCHIVE_REDIRECTS = 10
const MAX_ARCHIVE_DOWNLOAD_BYTES = 128 * 1024 * 1024
const MAX_GIT_REFS_BYTES = 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 20_000
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
const MAX_ARCHIVE_COMPRESSION_RATIO = 200
const MIN_RATIO_CHECK_UNCOMPRESSED_BYTES = 1024 * 1024
const WINDOWS_RESERVED_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu

const NON_WRAPPER_ROOT_DIRS = new Set([
  'skills',
  '.hbs',
  '.claude-plugin',
  '.codex-plugin',
  '.cursor-plugin',
  '.github',
  '.plugin',
  '.agents',
])

const ROOT_LICENSE_NAMES = new Set(['license', 'license.md', 'license.txt'])

/** Public HTTPS uses the existing Host DNS/address policy; redirects never carry credentials. */
async function sourceResponse(
  url: URL,
  fetchPort: FetchPort,
  signal?: AbortSignal,
  options?: Readonly<{
    method?: 'GET' | 'HEAD'
    accept?: string
    ifNoneMatch?: string
    allowNotModified?: boolean
  }>,
): Promise<Response> {
  const visited = new Set<string>()
  let redirects = 0
  const method = options?.method ?? 'GET'
  while (true) {
    signal?.throwIfAborted()
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || visited.has(url.href)) throw new Error('skill_source_redirect_invalid')
    visited.add(url.href)
    const headers: Record<string, string> = {
      'User-Agent': 'HongBaoShu',
      Accept: options?.accept ?? 'application/vnd.github+json, application/zip, application/octet-stream',
    }
    if (options?.ifNoneMatch && redirects === 0) {
      headers['If-None-Match'] = options.ifNoneMatch
    }
    const response = await fetchPort(url, { method, signal, redirect: 'manual', headers })
    if (response.status === 304 && options?.allowNotModified) {
      return response
    }
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel()
      redirects++
      if (redirects > MAX_ARCHIVE_REDIRECTS) throw new Error('skill_source_redirect_limit_exceeded')
      url = new URL(response.headers.get('location')!, url)
      continue
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`skill_source_http_${response.status}`) }
    return response
  }
}

const COMMIT_SHA_RE = /^[a-f0-9]{40}$/iu

function normalizeHttpEtag(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || /[\r\n\0]/u.test(trimmed)) return undefined
  return trimmed
}

/** Parses Git Smart HTTP `info/refs?service=git-upload-pack` pkt-line output for a target ref. */
export function parseGitUploadPackRefs(payload: string, targetRef = 'HEAD'): string | null {
  const cleanRef = targetRef.trim() || 'HEAD'
  if (COMMIT_SHA_RE.test(cleanRef)) return cleanRef.toLowerCase()

  const refs = new Map<string, string>()
  let headSymref: string | null = null
  let offset = 0

  while (offset + 4 <= payload.length) {
    const lengthHex = payload.slice(offset, offset + 4)
    if (!/^[0-9a-f]{4}$/iu.test(lengthHex)) break
    const pktLen = Number.parseInt(lengthHex, 16)
    if (pktLen === 0 || pktLen === 1 || pktLen === 2) {
      offset += 4
      continue
    }
    if (pktLen < 4 || offset + pktLen > payload.length) break
    const line = payload.slice(offset + 4, offset + pktLen)
    offset += pktLen

    if (line.startsWith('#')) continue
    const trimmed = line.replace(/\r?\n$/u, '')
    const nulIndex = trimmed.indexOf('\0')
    const refPart = nulIndex >= 0 ? trimmed.slice(0, nulIndex) : trimmed
    const capsPart = nulIndex >= 0 ? trimmed.slice(nulIndex + 1) : ''
    if (capsPart) {
      for (const cap of capsPart.split(' ')) {
        if (cap.startsWith('symref=HEAD:')) {
          const symTarget = cap.slice('symref=HEAD:'.length).trim()
          if (symTarget) headSymref = symTarget
        }
      }
    }
    const spaceIndex = refPart.indexOf(' ')
    if (spaceIndex !== 40) continue
    const sha = refPart.slice(0, 40)
    const refName = refPart.slice(41).trim()
    if (!COMMIT_SHA_RE.test(sha) || !refName) continue
    refs.set(refName, sha.toLowerCase())
  }

  if (refs.size === 0) return null
  if (cleanRef === 'HEAD') {
    return refs.get('HEAD') ?? (headSymref ? refs.get(headSymref) ?? null : null)
  }
  return (
    refs.get(cleanRef)
    ?? refs.get(`refs/heads/${cleanRef}`)
    ?? refs.get(`refs/tags/${cleanRef}^{}`)
    ?? refs.get(`refs/tags/${cleanRef}`)
    ?? null
  )
}

/**
 * Lightweight GitHub ref commit probe using Git Smart HTTP (`info/refs`).
 * Avoids GitHub REST API rate limits and requires no local `git` executable.
 * Returns `null` on any unsupported/unreachable response so callers fall back to archive fetch.
 */
export async function probeGitHubRefCommitSha(input: {
  readonly repository: string
  readonly ref?: string
  readonly fetchPort?: FetchPort
  readonly signal?: AbortSignal
}): Promise<string | null> {
  const ref = input.ref?.trim() || 'HEAD'
  if (COMMIT_SHA_RE.test(ref)) return ref.toLowerCase()
  const refSegments = ref.split('/')
  if (refSegments.some(part => !part || part === '.' || part === '..')) return null

  const fetchPort = input.fetchPort ?? createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
  try {
    const url = new URL(`https://github.com/${input.repository}.git/info/refs?service=git-upload-pack`)
    const response = await sourceResponse(url, fetchPort, input.signal, {
      method: 'GET',
      accept: 'application/x-git-upload-pack-advertisement',
    })
    const bytes = await readBoundedResponseBytes(response, MAX_GIT_REFS_BYTES, input.signal)
    const payload = new TextDecoder('utf-8').decode(bytes)
    return parseGitUploadPackRefs(payload, ref)
  } catch {
    return null
  }
}

/**
 * Lightweight conditional HTTP HEAD probe for remote archive URLs.
 * Returns `notModified: true` only when the remote explicitly confirms `304` or an identical ETag.
 */
export async function probeRemoteArchiveNotModified(input: {
  readonly url: string
  readonly etag: string
  readonly fetchPort?: FetchPort
  readonly signal?: AbortSignal
}): Promise<{ readonly notModified: boolean; readonly etag?: string }> {
  const expectedEtag = normalizeHttpEtag(input.etag)
  if (!expectedEtag) return { notModified: false }
  const fetchPort = input.fetchPort ?? createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
  try {
    const response = await sourceResponse(new URL(input.url), fetchPort, input.signal, {
      method: 'HEAD',
      ifNoneMatch: expectedEtag,
      allowNotModified: true,
    })
    await response.body?.cancel().catch(() => undefined)
    const observedEtag = normalizeHttpEtag(response.headers.get('etag'))
    if (response.status === 304) {
      return { notModified: true, etag: observedEtag ?? expectedEtag }
    }
    if (observedEtag && observedEtag === expectedEtag) {
      return { notModified: true, etag: observedEtag }
    }
    return { notModified: false, ...(observedEtag ? { etag: observedEtag } : {}) }
  } catch {
    return { notModified: false }
  }
}

async function readBoundedResponseBytes(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel()
      throw new Error('skill_archive_too_large')
    }
  }
  if (!response.body) {
    const raw = new Uint8Array(await response.arrayBuffer())
    if (raw.byteLength > maxBytes) throw new Error('skill_archive_too_large')
    return raw
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('skill_archive_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function assertSafeArchiveEntryPath(normalizedPath: string): string {
  if (normalizedPath.includes('\\')) throw new Error('skill_archive_invalid_path')
  const validated = extensionRelativePath(normalizedPath)
  for (const segment of validated.split('/')) {
    if (/[.\s]$/u.test(segment) || WINDOWS_RESERVED_SEGMENT_RE.test(segment)) {
      throw new Error('skill_archive_invalid_path')
    }
  }
  return validated
}

function normalizeArchiveEntry(rawName: string): { path: string; isDir: boolean } | null {
  if (rawName.includes('\\')) throw new Error('skill_archive_invalid_path')
  const isDir = rawName.endsWith('/')
  const cleaned = rawName.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  if (!cleaned) return null
  const parts = cleaned.split('/')
  if (parts.some(part => part === '__MACOSX')) return null
  if (!isDir && isIgnoredBundleJunkName(parts[parts.length - 1] ?? '')) return null
  return { path: cleaned, isDir }
}

/** Inspect ZIP attributes before decoding: archive links/special files must not become regular files. */
function validateZipEntries(
  bytes: Uint8Array,
  options: { subdirectory?: string; skipSymlinks?: boolean; diagnostics?: ExtensionDiagnostic[] } = {},
): { wrapperPrefix: string; normSubdir?: string; skippedRawNames: Set<string> } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  while (
    end >= Math.max(0, bytes.length - 65_557)
    && (
      view.getUint32(end, true) !== 0x06054b50
      || end + 22 + view.getUint16(end + 20, true) !== bytes.length
    )
  ) {
    end--
  }
  if (end < 0 || end < bytes.length - 65_557) throw new Error('skill_archive_invalid')
  let count = view.getUint16(end + 10, true), offset = view.getUint32(end + 16, true)
  if (count === 0xffff || offset === 0xffffffff) {
    if (end < 20 || view.getUint32(end - 20, true) !== 0x07064b50) throw new Error('skill_archive_invalid')
    const zip64 = Number(view.getBigUint64(end - 12, true))
    if (!Number.isSafeInteger(zip64) || zip64 + 56 > bytes.length || view.getUint32(zip64, true) !== 0x06064b50) throw new Error('skill_archive_invalid')
    count = Number(view.getBigUint64(zip64 + 32, true)); offset = Number(view.getBigUint64(zip64 + 48, true))
  }
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(offset)) throw new Error('skill_archive_invalid')
  if (count > MAX_ARCHIVE_ENTRIES) throw new Error('skill_archive_too_many_entries')

  const decoder = new TextDecoder('utf-8')
  const parsedEntries: {
    rawName: string
    path: string
    isDir: boolean
    creatorOs: number
    posixType: number
    compressedSize: number
    uncompressedSize: number
  }[] = []
  for (let index = 0; index < count; index++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) throw new Error('skill_archive_invalid')
    const creatorOs = (view.getUint16(offset + 4, true) >>> 8) & 0xff
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    const posixType = (view.getUint32(offset + 38, true) >>> 16) & 0xf000
    const nextOffset = offset + 46 + nameLen + extraLen + commentLen
    if (nextOffset > bytes.length) throw new Error('skill_archive_invalid')
    const rawName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen))
    const normalized = normalizeArchiveEntry(rawName)
    if (normalized) {
      parsedEntries.push({ rawName, ...normalized, creatorOs, posixType, compressedSize, uncompressedSize })
    }
    offset = nextOffset
  }

  let wrapperPrefix = ''
  if (parsedEntries.length > 0) {
    const firstSegs = new Set(parsedEntries.map(entry => entry.path.split('/')[0]))
    const candidateRoot = [...firstSegs][0]
    const allUnderWrapper = firstSegs.size === 1
      && candidateRoot
      && !NON_WRAPPER_ROOT_DIRS.has(candidateRoot)
      && parsedEntries.every(entry => entry.path.includes('/') || entry.isDir)
    if (allUnderWrapper) {
      wrapperPrefix = candidateRoot
    }
  }

  const normSubdir = options.subdirectory ? skillResourcePath(options.subdirectory) : undefined
  const skippedRawNames = new Set<string>()
  let totalUncompressedBytes = 0
  for (const entry of parsedEntries) {
    const isUnixSpecial = (entry.creatorOs === 3 || entry.creatorOs === 19) && ![0, 0x8000, 0x4000].includes(entry.posixType)
    const isUnixSymlink = (entry.creatorOs === 3 || entry.creatorOs === 19) && entry.posixType === 0xa000
    if (normSubdir !== undefined) {
      const inner = wrapperPrefix
        ? (entry.path === wrapperPrefix ? '' : entry.path.slice(wrapperPrefix.length + 1))
        : entry.path
      if (!inner) continue
      const inSubdir = inner === normSubdir || inner.startsWith(`${normSubdir}/`)
      const isRootLicense = !entry.isDir && ROOT_LICENSE_NAMES.has(inner.toLowerCase()) && !isUnixSpecial
      if (!inSubdir && !isRootLicense) {
        if (isUnixSpecial) skippedRawNames.add(entry.rawName)
        continue
      }
    }
    if (isUnixSpecial) {
      if (options.skipSymlinks) {
        skippedRawNames.add(entry.rawName)
        options.diagnostics?.push({
          component: 'bundle',
          severity: 'warning',
          code: isUnixSymlink ? 'skipped_symlink' : 'skipped_special_file',
          message: isUnixSymlink
            ? `Skipped symbolic link "${entry.path}" while extracting plugin archive.`
            : `Skipped unsupported archive entry "${entry.path}" while extracting plugin archive.`,
        })
        continue
      }
      throw new Error('skill_archive_link_or_special_file')
    }
    assertSafeArchiveEntryPath(entry.path)
    if (!entry.isDir) {
      totalUncompressedBytes += entry.uncompressedSize
      if (totalUncompressedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new Error('skill_archive_too_large')
      }
      if (
        entry.uncompressedSize >= MIN_RATIO_CHECK_UNCOMPRESSED_BYTES
        && (entry.compressedSize === 0 || entry.uncompressedSize / entry.compressedSize > MAX_ARCHIVE_COMPRESSION_RATIO)
      ) {
        throw new Error('skill_archive_compression_ratio_exceeded')
      }
    }
  }

  return { wrapperPrefix, normSubdir, skippedRawNames }
}

export async function extractPackageArchive(
  bytes: Uint8Array,
  destination: string,
  signalOrOptions?: AbortSignal | {
    signal?: AbortSignal
    subdirectory?: string
    skipSymlinks?: boolean
    diagnostics?: ExtensionDiagnostic[]
  },
): Promise<string> {
  const signal = signalOrOptions instanceof AbortSignal ? signalOrOptions : signalOrOptions?.signal
  const subdirectory = signalOrOptions instanceof AbortSignal ? undefined : signalOrOptions?.subdirectory
  const skipSymlinks = signalOrOptions instanceof AbortSignal ? false : signalOrOptions?.skipSymlinks === true
  const diagnostics = signalOrOptions instanceof AbortSignal ? undefined : signalOrOptions?.diagnostics
  signal?.throwIfAborted()
  const { wrapperPrefix, normSubdir, skippedRawNames } = validateZipEntries(bytes, {
    subdirectory,
    skipSymlinks,
    diagnostics,
  })
  const seen = new Set<string>()
  const normalizedNameMap = new Map<string, string>()
  let extractedBytes = 0

  const entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    let stop: (() => void) | undefined
    const abort = () => { stop?.(); reject(signal?.reason ?? new Error('skill_install_cancelled')) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      stop = unzip(bytes, {
        filter: entry => {
          if (skippedRawNames.has(entry.name)) return false
          const normalized = normalizeArchiveEntry(entry.name)
          if (!normalized || normalized.isDir) return false
          if (normSubdir !== undefined) {
            const inner = wrapperPrefix
              ? (normalized.path === wrapperPrefix ? '' : normalized.path.slice(wrapperPrefix.length + 1))
              : normalized.path
            if (!inner) return false
            const inSubdir = inner === normSubdir || inner.startsWith(`${normSubdir}/`)
            const isRootLicense = ROOT_LICENSE_NAMES.has(inner.toLowerCase())
            if (!inSubdir && !isRootLicense) return false
          }
          assertSafeArchiveEntryPath(normalized.path)
          extractedBytes += entry.originalSize
          if (extractedBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw new Error('skill_archive_too_large')
          }
          if (
            entry.originalSize >= MIN_RATIO_CHECK_UNCOMPRESSED_BYTES
            && (entry.size === 0 || entry.originalSize / entry.size > MAX_ARCHIVE_COMPRESSION_RATIO)
          ) {
            throw new Error('skill_archive_compression_ratio_exceeded')
          }
          const key = process.platform === 'win32' ? normalized.path.toLowerCase() : normalized.path
          if (seen.has(key)) throw new Error('skill_archive_duplicate_path')
          seen.add(key)
          normalizedNameMap.set(entry.name, normalized.path)
          return true
        },
      }, (error, files) => {
        signal?.removeEventListener('abort', abort)
        error ? reject(error) : resolve(files)
      })
      if (signal?.aborted) abort()
    } catch (error) {
      signal?.removeEventListener('abort', abort)
      reject(error)
    }
  })

  await ensureExtensionDirectory(destination)
  let writtenBytes = 0
  for (const [rawName, content] of Object.entries(entries)) {
    signal?.throwIfAborted()
    writtenBytes += content.byteLength
    if (writtenBytes > MAX_ARCHIVE_UNCOMPRESSED_BYTES) throw new Error('skill_archive_too_large')
    const cleanPath = normalizedNameMap.get(rawName) ?? normalizeArchiveEntry(rawName)?.path
    if (!cleanPath) continue
    const file = path.join(destination, ...assertSafeArchiveEntryPath(cleanPath).split('/'))
    await ensureExtensionDirectory(path.dirname(file))
    await fs.writeFile(file, content, { flag: 'wx' })
  }
  if (normSubdir !== undefined) {
    return wrapperPrefix ? path.join(destination, wrapperPrefix) : destination
  }
  const children = await fs.readdir(destination, { withFileTypes: true })
  return children.length === 1 && children[0].isDirectory() && !NON_WRAPPER_ROOT_DIRS.has(children[0].name)
    ? path.join(destination, children[0].name)
    : destination
}

/** Shared source preparation for complete plugins and selected skills; no package code executes. */
export async function preparePackageSource(input: {
  source: SkillPackageSource
  stagingRoot: string
  signal?: AbortSignal
  fetchPort?: FetchPort
  assertLocalRead?: (path: string) => void
  skipSymlinks?: boolean
  diagnostics?: ExtensionDiagnostic[]
}) {
  await ensureExtensionDirectory(input.stagingRoot)
  const temporary = path.join(input.stagingRoot, randomUUID())
  await ensureExtensionDirectory(temporary)
  const cleanup = () => removeExtensionPackageDirectory(input.stagingRoot, temporary)
  const fetchPort = input.fetchPort ?? createPinnedHttpFetch(defaultRemoteMcpDnsResolver)
  let source = input.source, repositoryRoot: string, resolvedRevision: string | undefined, etag: string | undefined
  try {
    if (source.kind === 'local') {
      if (!path.isAbsolute(source.path)) throw new Error('skill_source_absolute_path_required')
      repositoryRoot = await requireExtensionDirectory(source.path)
      input.assertLocalRead?.(repositoryRoot)
      source = { kind: 'local', path: repositoryRoot }
    } else {
      let url: URL
      if (source.kind === 'github') {
        // Public archive delivery does not require GitHub's rate-limited metadata API.
        // A branch/HEAD snapshot is identified by its received bytes, never called a commit SHA.
        const ref = source.ref ?? 'HEAD'
        const refSegments = ref.split('/')
        if (refSegments.some(part => !part || part === '.' || part === '..')) throw new Error('skill_source_invalid')
        if (/^[a-f0-9]{40}$/iu.test(ref)) resolvedRevision = ref.toLowerCase()
        const encodedRef = refSegments.map(part => encodeURIComponent(part)).join('/')
        url = new URL(`https://codeload.github.com/${source.repository}/zip/${encodedRef}`)
      } else {
        url = new URL(source.url)
      }
      const response = await sourceResponse(url, fetchPort, input.signal)
      etag = normalizeHttpEtag(response.headers.get('etag'))
      const bytes = await readBoundedResponseBytes(response, MAX_ARCHIVE_DOWNLOAD_BYTES, input.signal)
      resolvedRevision ??= `sha256:${createHash('sha256').update(bytes).digest('hex')}`
      if (source.kind === 'https' && source.sha256 && resolvedRevision !== `sha256:${source.sha256}`) throw new Error('扩展包 SHA-256 校验失败。')
      repositoryRoot = await extractPackageArchive(bytes, path.join(temporary, 'download'), {
        signal: input.signal,
        subdirectory: source.subdirectory,
        skipSymlinks: input.skipSymlinks,
        diagnostics: input.diagnostics,
      })
    }
    const base = source.kind !== 'local' && source.subdirectory
      ? path.join(repositoryRoot, ...skillResourcePath(source.subdirectory).split('/'))
      : repositoryRoot
    await requireExtensionDirectory(base)
    return { source, repositoryRoot, base, temporary, resolvedRevision, ...(etag ? { etag } : {}), cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
