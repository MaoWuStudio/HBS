// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  createWorkbenchMediaUrl,
  inferPreviewMimeTypeFromPath,
  parseWorkbenchMediaUrl,
} from '@shared/workspace/mediaPreview'

const MAX_PREVIEW_TOKENS = 512
const PREVIEW_TOKEN_TTL_MS = 30 * 60 * 1_000

type FileSnapshot = Readonly<{
  dev: bigint
  ino: bigint
  nlink: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}>

type PreviewEntry = Readonly<{
  absolutePath: string
  snapshot: FileSnapshot
  expiresAt: number
  displayName?: string
  mimeType?: string
  isCurrent?: () => boolean
}>

export type OpenedWorkbenchMediaPreview = Readonly<{
  descriptor: number
  absolutePath: string
  byteLength: number
  mimeType: string
  displayName?: string
}>

type MemoryPreview = { readonly read: () => Buffer | undefined; readonly expiresAt: number; readonly mimeType: string }
const previews = new Map<string, PreviewEntry | MemoryPreview>()

export function issueMemoryMediaPreviewUrl(mimeType: string, read: MemoryPreview['read']) {
  const now = Date.now()
  prune(now)
  const token = randomUUID()
  previews.set(token, { read, mimeType, expiresAt: now + PREVIEW_TOKEN_TTL_MS })
  return createWorkbenchMediaUrl(token)
}

export function resolveMemoryMediaPreview(url: string) {
  const token = parseWorkbenchMediaUrl(url)
  if (!token) return
  const entry = previews.get(token)
  if (!entry || !('read' in entry)) return
  const bytes = entry.expiresAt > Date.now() ? entry.read() : undefined
  if (bytes) return { bytes, byteLength: bytes.byteLength, mimeType: entry.mimeType, displayName: undefined }
  previews.delete(token)
}

function normalizePathForComparison(value: string) {
  const normalized = path.resolve(value)
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function snapshot(stats: fs.BigIntStats): FileSnapshot | null {
  if (
    !stats.isFile()
    || stats.dev <= 0n
    || stats.ino <= 0n
    || stats.nlink <= 0n
    || stats.size < 0n
    || stats.size > BigInt(Number.MAX_SAFE_INTEGER)
  ) return null
  return Object.freeze({
    dev: stats.dev,
    ino: stats.ino,
    nlink: stats.nlink,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  })
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
}

function prune(now: number) {
  for (const [token, entry] of previews) {
    if (entry.expiresAt <= now) previews.delete(token)
  }
  while (previews.size >= MAX_PREVIEW_TOKENS) {
    const oldest = previews.keys().next().value
    if (typeof oldest !== 'string') break
    previews.delete(oldest)
  }
}

/**
 * Issues a bounded, opaque preview capability from a descriptor that was
 * already opened through the Main-owned workspace/Plan read boundary.
 */
export function issueWorkbenchMediaPreviewUrl(input: {
  descriptor: number
  absolutePath: string
  now?: number
  displayName?: string
  mimeType?: string
  isCurrent?: () => boolean
}): string {
  const absolutePath = path.resolve(input.absolutePath)
  const canonicalPath = fs.realpathSync.native(absolutePath)
  if (normalizePathForComparison(canonicalPath) !== normalizePathForComparison(absolutePath)) {
    throw new Error('workbench_media_path_alias_rejected')
  }
  const pathStats = fs.lstatSync(absolutePath, { bigint: true })
  const descriptorStats = fs.fstatSync(input.descriptor, { bigint: true })
  const pathSnapshot = snapshot(pathStats)
  const descriptorSnapshot = snapshot(descriptorStats)
  if (
    pathStats.isSymbolicLink()
    || !pathSnapshot
    || !descriptorSnapshot
    || !sameSnapshot(pathSnapshot, descriptorSnapshot)
  ) {
    throw new Error('workbench_media_snapshot_invalid')
  }

  const now = input.now ?? Date.now()
  prune(now)
  const token = randomUUID()
  previews.set(token, Object.freeze({
    absolutePath,
    snapshot: descriptorSnapshot,
    expiresAt: now + PREVIEW_TOKEN_TTL_MS,
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
    ...(input.displayName ? { displayName: path.basename(input.displayName) } : {}),
  }))
  return createWorkbenchMediaUrl(token, input.displayName ? path.basename(input.displayName) : undefined)
}

const openFile = promisify(fs.open)
const statDescriptor = promisify(fs.fstat)
const closeFile = promisify(fs.close)

export async function openIssuedWorkbenchMediaPreview(
  requestUrl: string,
  now = Date.now(),
): Promise<OpenedWorkbenchMediaPreview | null> {
  const token = parseWorkbenchMediaUrl(requestUrl)
  if (!token) return null
  const entry = previews.get(token)
  if (!entry || entry.expiresAt <= now) {
    previews.delete(token)
    return null
  }
  if ('read' in entry) return null
  // The optional filename is presentation only; the opaque token still owns access.
  if (entry.displayName && new URL(requestUrl).pathname !== new URL(createWorkbenchMediaUrl(token, entry.displayName)).pathname) return null

  let descriptor: number | undefined
  let issued = false
  try {
    if (entry.isCurrent && !entry.isCurrent()) { previews.delete(token); return null }
    descriptor = await openFile(entry.absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const current = snapshot(await statDescriptor(descriptor, { bigint: true }))
    const pathCurrent = snapshot(await fs.promises.lstat(entry.absolutePath, { bigint: true }))
    if (previews.get(token) !== entry || (entry.isCurrent && !entry.isCurrent())
        || !current || !pathCurrent || !sameSnapshot(entry.snapshot, current) || !sameSnapshot(current, pathCurrent)) {
      previews.delete(token)
      return null
    }
    const opened = Object.freeze({
      descriptor,
      absolutePath: entry.absolutePath,
      byteLength: Number(current.size),
      mimeType: entry.mimeType ?? inferPreviewMimeTypeFromPath(entry.absolutePath),
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
    })
    issued = true
    return opened
  } catch {
    previews.delete(token)
    return null
  } finally {
    if (!issued && descriptor !== undefined) await closeFile(descriptor)
  }
}

export function resetWorkbenchMediaPreviewRegistryForTests() {
  previews.clear()
}
