// SPDX-License-Identifier: MPL-2.0
import { projectSourceFavicon } from '@shared/runtime/readback/webSources'
import type { WorkspaceFileContent, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { resolveSafeChatImagePreview } from './chatImagePreview'

export interface CachedWorkspaceImagePreview {
  readonly src: string
  readonly byteLength?: number
  readonly mimeType?: string
  readonly lastModifiedAt?: number
  readonly naturalWidth?: number
  readonly naturalHeight?: number
  readonly cachedAt: number
}

type ReadWorkspaceFileFn = (
  folderPath: string,
  relativePath: string,
  context?: WorkspaceFileOperationContext | null,
  fullText?: boolean,
  revision?: string,
) => Promise<WorkspaceFileContent>

const MAX_WORKSPACE_PREVIEW_ENTRIES = 96
// Stay safely under Electron Main's 30-minute `PREVIEW_TOKEN_TTL_MS` capability lease.
const PREVIEW_CACHE_TTL_MS = 20 * 60 * 1_000

interface ScopedPreviewStore {
  readonly entries: Map<string, CachedWorkspaceImagePreview>
  readonly inflight: Map<string, Promise<CachedWorkspaceImagePreview | null>>
}

const storesByReader = new WeakMap<ReadWorkspaceFileFn, ScopedPreviewStore>()
function normalizePathSegment(value: string): string {
  return value.replace(/\\/gu, '/').replace(/\/+$/u, '').trim().toLowerCase()
}

export function buildWorkspaceImageCacheKey(
  workspacePath: string,
  relativePath: string,
  revision?: string | number | null,
): string {
  const ws = normalizePathSegment(workspacePath)
  const rel = relativePath.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '').trim().toLowerCase()
  const rev = revision !== undefined && revision !== null && String(revision).length > 0 ? String(revision) : ''
  return `${ws}::${rel}::${rev}`
}

function currentReader(): ReadWorkspaceFileFn | null {
  if (typeof window === 'undefined') return null
  const fn = window.workbench?.readWorkspaceFile
  return typeof fn === 'function' ? fn : null
}

function getActiveStore(reader: ReadWorkspaceFileFn | null = currentReader()): ScopedPreviewStore | null {
  if (!reader) return null
  let store = storesByReader.get(reader)
  if (!store) {
    store = {
      entries: new Map(),
      inflight: new Map(),
    }
    storesByReader.set(reader, store)
  }
  return store
}

function touchEntry(
  entries: Map<string, CachedWorkspaceImagePreview>,
  key: string,
  entry: CachedWorkspaceImagePreview,
): void {
  entries.delete(key)
  entries.set(key, entry)
  while (entries.size > MAX_WORKSPACE_PREVIEW_ENTRIES) {
    const oldestKey = entries.keys().next().value
    if (typeof oldestKey !== 'string') break
    entries.delete(oldestKey)
  }
}

/**
 * Synchronous lookup used during component render so virtualized chat rows
 * remount with their resolved image URL and intrinsic dimensions on frame 0
 * instead of flashing a blank placeholder and re-issuing IPC file reads.
 */
export function getCachedWorkspaceImagePreview(
  cacheKey: string,
  now = Date.now(),
): CachedWorkspaceImagePreview | undefined {
  const store = getActiveStore()
  if (!store) return undefined
  const existing = store.entries.get(cacheKey)
  if (!existing) return undefined
  if (now - existing.cachedAt > PREVIEW_CACHE_TTL_MS) {
    store.entries.delete(cacheKey)
    return undefined
  }
  store.entries.delete(cacheKey)
  store.entries.set(cacheKey, existing)
  return existing
}

export function recordWorkspaceImageDimensions(
  cacheKey: string,
  naturalWidth: number,
  naturalHeight: number,
): void {
  if (!(naturalWidth > 0 && naturalHeight > 0)) return
  const store = getActiveStore()
  if (!store) return
  const existing = store.entries.get(cacheKey)
  if (!existing) return
  if (
    existing.naturalWidth === naturalWidth
    && existing.naturalHeight === naturalHeight
  ) {
    return
  }
  store.entries.set(cacheKey, {
    ...existing,
    naturalWidth,
    naturalHeight,
  })
}

export function seedWorkspaceImagePreviewCache(input: {
  readonly workspacePath: string
  readonly relativePath: string
  readonly revision?: string | number | null
  readonly src: string
  readonly byteLength?: number
  readonly mimeType?: string
  readonly lastModifiedAt?: number
  readonly naturalWidth?: number
  readonly naturalHeight?: number
}): void {
  if (!input.src || !input.workspacePath || !input.relativePath) return
  const store = getActiveStore()
  if (!store) return
  const cacheKey = buildWorkspaceImageCacheKey(
    input.workspacePath,
    input.relativePath,
    input.revision,
  )
  const previous = store.entries.get(cacheKey)
  const hasNewDims = Boolean(
    input.naturalWidth && input.naturalWidth > 0
    && input.naturalHeight && input.naturalHeight > 0,
  )
  const keepPrevDims = Boolean(
    !hasNewDims
    && previous?.src === input.src
    && previous.naturalWidth
    && previous.naturalHeight,
  )
  const value: CachedWorkspaceImagePreview = {
    src: input.src,
    ...(input.byteLength !== undefined
      ? { byteLength: input.byteLength }
      : previous?.byteLength !== undefined && previous.src === input.src
        ? { byteLength: previous.byteLength }
        : {}),
    ...(input.mimeType
      ? { mimeType: input.mimeType }
      : previous?.mimeType && previous.src === input.src
        ? { mimeType: previous.mimeType }
        : {}),
    ...(input.lastModifiedAt !== undefined
      ? { lastModifiedAt: input.lastModifiedAt }
      : previous?.lastModifiedAt !== undefined && previous.src === input.src
        ? { lastModifiedAt: previous.lastModifiedAt }
        : {}),
    ...(hasNewDims
      ? { naturalWidth: input.naturalWidth, naturalHeight: input.naturalHeight }
      : keepPrevDims
        ? {
            naturalWidth: previous!.naturalWidth,
            naturalHeight: previous!.naturalHeight,
          }
        : {}),
    cachedAt: Date.now(),
  }
  touchEntry(store.entries, cacheKey, value)
}

export function invalidateWorkspaceImagePreview(
  workspacePath: string,
  relativePath?: string,
): void {
  const store = getActiveStore()
  if (!store) return
  const wsPrefix = `${normalizePathSegment(workspacePath)}::`
  const exactPrefix = relativePath !== undefined
    ? `${wsPrefix}${relativePath.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '').trim().toLowerCase()}::`
    : wsPrefix
  for (const key of store.entries.keys()) {
    if (key.startsWith(exactPrefix)) {
      store.entries.delete(key)
    }
  }
  for (const key of store.inflight.keys()) {
    if (key.startsWith(exactPrefix)) {
      store.inflight.delete(key)
    }
  }
}

export function invalidateWorkspaceImagePreviewByKey(cacheKey: string): void {
  const store = getActiveStore()
  if (!store) return
  store.entries.delete(cacheKey)
  store.inflight.delete(cacheKey)
}

export async function loadCachedWorkspaceImagePreview(input: {
  readonly workspacePath: string
  readonly relativePath: string
  readonly revision?: string | number | null
  readonly context?: WorkspaceFileOperationContext | null | undefined
  readonly forceRefresh?: boolean
  readonly expectedFileRevision?: string
}): Promise<CachedWorkspaceImagePreview | null> {
  const reader = currentReader()
  const store = getActiveStore(reader)
  if (!reader || !store) return null

  const cacheKey = buildWorkspaceImageCacheKey(
    input.workspacePath,
    input.relativePath,
    input.revision,
  )
  if (!input.forceRefresh) {
    const cached = getCachedWorkspaceImagePreview(cacheKey)
    if (cached) return cached
    const pending = store.inflight.get(cacheKey)
    if (pending) return pending
  }

  const task = (async (): Promise<CachedWorkspaceImagePreview | null> => {
    try {
      const file = input.expectedFileRevision
        ? await reader(input.workspacePath, input.relativePath, input.context ?? undefined, false, input.expectedFileRevision)
        : await reader(input.workspacePath, input.relativePath, input.context ?? undefined)
      const src =
        projectSourceFavicon(file.previewUrl)
        ?? resolveSafeChatImagePreview({
          content: file.previewContentBase64,
          mimeType: file.mimeType,
        })
      if (!src) return null

      const previous = store.entries.get(cacheKey)
      const value: CachedWorkspaceImagePreview = {
        src,
        ...(file.byteLength !== undefined ? { byteLength: file.byteLength } : {}),
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        ...(file.lastModifiedAt !== undefined ? { lastModifiedAt: file.lastModifiedAt } : {}),
        ...(previous?.naturalWidth && previous.naturalHeight && previous.src === src
          ? {
              naturalWidth: previous.naturalWidth,
              naturalHeight: previous.naturalHeight,
            }
          : {}),
        cachedAt: Date.now(),
      }
      touchEntry(store.entries, cacheKey, value)
      return value
    } finally {
      store.inflight.delete(cacheKey)
    }
  })()

  store.inflight.set(cacheKey, task)
  return task
}

export function resetWorkspaceImagePreviewCacheForTests(): void {
  const store = getActiveStore()
  store?.entries.clear()
  store?.inflight.clear()
}
