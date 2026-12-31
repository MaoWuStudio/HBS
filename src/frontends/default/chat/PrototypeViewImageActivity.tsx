// SPDX-License-Identifier: MPL-2.0
import { TimelineImage, useTimelineThumbnail } from '@/features/chat/attachments/TimelineImage'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import {
  getCachedAssistantToolImagePreview,
  historyImageCrossOrigin,
  readAssistantToolImagePreview,
  useToolCallImageOwners,
  type ToolCallImageOwnerEntry,
} from '@/features/chat/attachments/historyImageReadback'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreviewByKey,
  loadCachedWorkspaceImagePreview,
  recordWorkspaceImageDimensions,
} from '@/features/chat/attachments/workspaceImagePreviewCache'
import type { WorkbenchMediaLightboxItem } from '@/features/chat/attachments/WorkbenchMediaLightbox'
import { buildWorkspaceImageLightboxItem } from '@/features/chat/attachments/workspaceImageLightboxBridge'
import { parseToolResultRecord, readStreamingToolArguments, isRunningToolCall } from '@/features/chat/message-list/toolCallPresentation'
import {
  buildImageCanvasAssetKey,
  openImageCanvasSurface,
  syncCanvasAssetsToComposerDraft,
  type ImageCanvasAsset,
} from '@/features/image-canvas/imageCanvasState'
import { resolveRegisteredWorkspaceSystemPathRequest } from '@/features/workspace/workspaceSystemPathRequest'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { useWorkbenchStore } from '@/store'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import './PrototypeViewImageActivity.css'

const WorkbenchMediaLightbox = lazy(() =>
  import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({
    default: module.WorkbenchMediaLightbox,
  })),
)

function SvgCropImage({
  owner, crop, href,
  width,
  height,
  onError,
  onPendingChange,
}: {
  owner: ToolCall
  crop: ResolvedPixelCrop
  href: string
  width: number
  height: number
  onError: () => void
  onPendingChange?: (pending: boolean) => void
}) {
  const thumbnail = useTimelineThumbnail<SVGImageElement>(owner, href, crop)
  const imageRef = thumbnail.node
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onPendingRef = useRef(onPendingChange)
  onPendingRef.current = onPendingChange
  useEffect(() => {
    onPendingRef.current?.(thumbnail.pending)
  }, [thumbnail.pending])
  useEffect(() => {
    const node = imageRef.current
    if (!node) return
    const handleError = () => {
      onErrorRef.current()
    }
    node.addEventListener('error', handleError)
    return () => {
      node.removeEventListener('error', handleError)
    }
  }, [href])
  return (
    <image
      ref={imageRef}
      href={thumbnail.src}
      x={thumbnail.derived ? crop.x : 0}
      y={thumbnail.derived ? crop.y : 0}
      crossOrigin={historyImageCrossOrigin(href)}
      {...{ decoding: 'async' }}
      width={thumbnail.derived ? crop.width : width}
      height={thumbnail.derived ? crop.height : height}
      preserveAspectRatio="none"
    />
  )
}

const MAX_STRIP_TILE_WIDTH = 278
const MAX_STRIP_TILE_HEIGHT = 86

interface ViewImageCropSpec {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly unit: 'px' | 'normalized'
}

interface ResolvedPixelCrop {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly sourceWidth: number
  readonly sourceHeight: number
}

interface ParsedViewImageMetadata {
  readonly byteLength?: number
  readonly width?: number
  readonly height?: number
  readonly sourceWidth?: number
  readonly sourceHeight?: number
  readonly crop?: ViewImageCropSpec
  readonly mediaType?: string
}

interface CandidateSourceEntry {
  readonly source: ChatAttachmentSource
  readonly cacheKey: string
  readonly revision?: number | undefined
}

interface ViewImageEntry {
  readonly call: ToolCall
  readonly rawPath: string
  readonly displayName: string
  readonly requestedCrop: ViewImageCropSpec | null
  readonly metadata: ParsedViewImageMetadata
  readonly candidateSources: readonly CandidateSourceEntry[]
  readonly owner?: ToolCallImageOwnerEntry | undefined
  readonly preferHistorySnapshot: boolean
  readonly previewKey: string
}

interface LoadedViewImagePreview {
  readonly src: string
  readonly thumbnailSrc?: string
  readonly cacheKey: string
  readonly source: ChatAttachmentSource | null
  readonly revision?: number | undefined
  readonly byteLength?: number
  readonly mimeType?: string
  readonly naturalWidth?: number
  readonly naturalHeight?: number
  readonly warm?: boolean
  readonly alreadyCropped?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseCropObject(raw: unknown, defaultUnit: 'px' | 'normalized' = 'normalized'): ViewImageCropSpec | null {
  if (!isRecord(raw)) return null
  const x = typeof raw.x === 'number' && Number.isFinite(raw.x) ? raw.x : undefined
  const y = typeof raw.y === 'number' && Number.isFinite(raw.y) ? raw.y : undefined
  const width = typeof raw.width === 'number' && Number.isFinite(raw.width) ? raw.width : undefined
  const height = typeof raw.height === 'number' && Number.isFinite(raw.height) ? raw.height : undefined
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null
  if (width <= 0 || height <= 0 || x < 0 || y < 0) return null
  const unit = raw.unit === 'px' ? 'px' : raw.unit === 'normalized' ? 'normalized' : defaultUnit
  return { x, y, width, height, unit }
}

function parseViewImageMetadata(call: ToolCall): ParsedViewImageMetadata {
  const parsed = parseToolResultRecord(call)
  if (!parsed) return {}
  let cur: Record<string, unknown> = parsed
  for (let depth = 0; depth < 2; depth += 1) {
    if (isRecord(cur.data)) cur = cur.data
    else break
  }
  const crop = parseCropObject(cur.crop, 'px')
  return {
    ...(typeof cur.byteLength === 'number' && cur.byteLength > 0 ? { byteLength: cur.byteLength } : {}),
    ...(typeof cur.width === 'number' && cur.width > 0 ? { width: cur.width } : {}),
    ...(typeof cur.height === 'number' && cur.height > 0 ? { height: cur.height } : {}),
    ...(typeof cur.sourceWidth === 'number' && cur.sourceWidth > 0 ? { sourceWidth: cur.sourceWidth } : {}),
    ...(typeof cur.sourceHeight === 'number' && cur.sourceHeight > 0 ? { sourceHeight: cur.sourceHeight } : {}),
    ...(crop ? { crop } : {}),
    ...(typeof cur.mediaType === 'string' && cur.mediaType.trim() ? { mediaType: cur.mediaType.trim() } : {}),
  }
}

function extractCallArguments(call: ToolCall): Record<string, unknown> {
  return call.arguments && Object.keys(call.arguments).length > 0
    ? call.arguments
    : readStreamingToolArguments(call) ?? {}
}

function extractRequestedPath(args: Record<string, unknown>): string {
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function resolvePixelCrop(
  crop: ViewImageCropSpec | undefined | null,
  sourceWidth: number | undefined,
  sourceHeight: number | undefined,
): ResolvedPixelCrop | null {
  if (!crop || !sourceWidth || !sourceHeight || sourceWidth <= 0 || sourceHeight <= 0) return null
  const rawLeft = crop.unit === 'normalized' ? Math.floor((crop.x / 1000) * sourceWidth) : Math.floor(crop.x)
  const rawTop = crop.unit === 'normalized' ? Math.floor((crop.y / 1000) * sourceHeight) : Math.floor(crop.y)
  const rawWidth = crop.unit === 'normalized' ? Math.round((crop.width / 1000) * sourceWidth) : Math.round(crop.width)
  const rawHeight = crop.unit === 'normalized' ? Math.round((crop.height / 1000) * sourceHeight) : Math.round(crop.height)
  const left = Math.max(0, Math.min(sourceWidth - 1, rawLeft))
  const top = Math.max(0, Math.min(sourceHeight - 1, rawTop))
  const width = Math.max(1, Math.min(sourceWidth - left, rawWidth))
  const height = Math.max(1, Math.min(sourceHeight - top, rawHeight))
  return { x: left, y: top, width, height, sourceWidth, sourceHeight }
}

function resolveCropTileSize(crop: ResolvedPixelCrop): { width: number; height: number } {
  const scale = Math.min(1, MAX_STRIP_TILE_WIDTH / crop.width, MAX_STRIP_TILE_HEIGHT / crop.height)
  return {
    width: Math.max(24, Math.round(crop.width * scale)),
    height: Math.max(24, Math.round(crop.height * scale)),
  }
}

function basenameOf(filePath: string): string {
  return filePath.split(/[/\\]/u).filter(Boolean).pop() ?? filePath
}

function isLikelyAbsolutePath(filePath: string): boolean {
  return /^[a-zA-Z]:[\\/]/u.test(filePath) || filePath.startsWith('\\\\') || filePath.startsWith('/')
}

function buildCandidateSources(
  rawPath: string,
  workspaceRoot: string | undefined,
  workspaces: readonly { readonly path: string }[],
  worktrees: Readonly<Record<string, { readonly path: string }>>,
  revision?: number | undefined,
): CandidateSourceEntry[] {
  if (!rawPath) return []
  const candidates: CandidateSourceEntry[] = []
  const seen = new Set<string>()
  const pushSource = (source: ChatAttachmentSource) => {
    const cacheKey = buildWorkspaceImageCacheKey(source.workspacePath, source.relativePath, revision)
    if (seen.has(cacheKey)) return
    seen.add(cacheKey)
    candidates.push({ source, cacheKey, ...(revision !== undefined ? { revision } : {}) })
  }

  const allRoots = [
    ...(workspaceRoot ? [{ path: workspaceRoot }] : []),
    ...workspaces,
    ...Object.values(worktrees),
  ]
  const resolved = resolveRegisteredWorkspaceSystemPathRequest(allRoots, rawPath)
  if (resolved) {
    pushSource({ workspacePath: resolved.folderPath, relativePath: resolved.relativePath })
  }

  if (!isLikelyAbsolutePath(rawPath)) {
    const cleanedRelative = rawPath.replace(/^(?:\.[\\/])+/u, '').replace(/^[\\/]+/u, '')
    if (cleanedRelative && !cleanedRelative.split(/[/\\]/u).includes('..')) {
      if (workspaceRoot) {
        pushSource({ workspacePath: workspaceRoot, relativePath: cleanedRelative })
      }
      const orderedWorkspaces = [...workspaces].sort((left, right) => {
        const leftDefault = /default workspace$/iu.test(left.path.replace(/[\\/]+$/u, '')) ? 0 : 1
        const rightDefault = /default workspace$/iu.test(right.path.replace(/[\\/]+$/u, '')) ? 0 : 1
        return leftDefault - rightDefault
      })
      for (const ws of orderedWorkspaces) {
        pushSource({ workspacePath: ws.path, relativePath: cleanedRelative })
      }
    }
  }
  return candidates
}

function resolveSyncStoredPreview(
  entry: ViewImageEntry,
  sessionId: string | undefined,
): LoadedViewImagePreview | undefined {
  if (!sessionId || !entry.owner?.messageId) return undefined
  const stored = getCachedAssistantToolImagePreview({
    sessionId,
    messageId: entry.owner.messageId,
    toolCallId: entry.call.id,
    liveUnpersisted: entry.owner.liveUnpersisted,
    expectedByteLength: entry.metadata.byteLength,
    fallbackIndex: entry.owner.imageCallOrdinal,
  })
  if (!stored) return undefined
  const isCrop = Boolean(entry.metadata.crop || entry.requestedCrop)
  return {
    src: stored.src,
    thumbnailSrc: stored.thumbnailSrc,
    cacheKey: '',
    source: entry.candidateSources[0]?.source ?? null,
    byteLength: stored.byteLength,
    mimeType: stored.mimeType,
    naturalWidth: stored.width ?? entry.metadata.width,
    naturalHeight: stored.height ?? entry.metadata.height,
    warm: true,
    alreadyCropped: isCrop,
  }
}

function resolveSyncCachedPreview(
  entry: ViewImageEntry,
  sessionId: string | undefined,
): LoadedViewImagePreview | undefined {
  if (entry.preferHistorySnapshot) {
    const storedFirst = resolveSyncStoredPreview(entry, sessionId)
    if (storedFirst) return storedFirst
  }
  for (const candidate of entry.candidateSources) {
    const cached = getCachedWorkspaceImagePreview(candidate.cacheKey)
    if (cached) {
      return {
        src: cached.src,
        cacheKey: candidate.cacheKey,
        source: candidate.source,
        revision: candidate.revision,
        byteLength: cached.byteLength,
        mimeType: cached.mimeType,
        naturalWidth: cached.naturalWidth,
        naturalHeight: cached.naturalHeight,
        warm: true,
      }
    }
  }
  return resolveSyncStoredPreview(entry, sessionId)
}

function resolveComposerTarget(sessionId: string | undefined) {
  if (!sessionId) return undefined
  return {
    scope: (useWorkbenchStore.getState().currentSessionId === sessionId ? 'main' : 'side') as 'main' | 'side',
    sessionId,
  }
}

export function PrototypeViewImageStrip({
  calls,
  workspaceRoot,
  sessionId,
}: {
  readonly calls: readonly ToolCall[]
  readonly workspaceRoot?: string | undefined
  readonly sessionId?: string | undefined
}) {
  const uiText = usePrototypeText()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const toolCallOwners = useToolCallImageOwners()
  const retriedKeysRef = useRef(new Set<string>())
  const [loaded, setLoaded] = useState<Record<string, LoadedViewImagePreview>>({})
  const [dimensions, setDimensions] = useState<Record<string, { width: number; height: number }>>({})
  const [failedKeys, setFailedKeys] = useState<Record<string, true>>({})
  const [pendingTiles, setPendingTiles] = useState<Record<string, true>>({})
  const [lightboxOpenIndex, setLightboxOpenIndex] = useState<number | null>(null)

  const entries = useMemo<readonly ViewImageEntry[]>(() => {
    const byteLengthsByTarget = new Map<string, Set<number>>()
    for (const call of calls) {
      const args = extractCallArguments(call)
      const rawPath = extractRequestedPath(args)
      if (!rawPath) continue
      const requestedCrop = parseCropObject(args.crop)
      const metadata = parseViewImageMetadata(call)
      const effectiveCropSig = metadata.crop
        ? `px:${metadata.crop.x},${metadata.crop.y},${metadata.crop.width},${metadata.crop.height}`
        : requestedCrop
          ? `${requestedCrop.unit}:${requestedCrop.x},${requestedCrop.y},${requestedCrop.width},${requestedCrop.height}`
          : 'full'
      const targetKey = `${rawPath.replace(/\\/gu, '/').toLowerCase()}#${effectiveCropSig}`
      if (metadata.byteLength !== undefined) {
        const set = byteLengthsByTarget.get(targetKey) ?? new Set<number>()
        set.add(metadata.byteLength)
        byteLengthsByTarget.set(targetKey, set)
      }
    }

    const result: ViewImageEntry[] = []
    const seenKeys = new Set<string>()
    for (const call of calls) {
      const args = extractCallArguments(call)
      const rawPath = extractRequestedPath(args)
      const requestedCrop = parseCropObject(args.crop)
      const metadata = parseViewImageMetadata(call)
      const effectiveCropSig = metadata.crop
        ? `px:${metadata.crop.x},${metadata.crop.y},${metadata.crop.width},${metadata.crop.height}`
        : requestedCrop
          ? `${requestedCrop.unit}:${requestedCrop.x},${requestedCrop.y},${requestedCrop.width},${requestedCrop.height}`
          : 'full'
      const targetKey = rawPath ? `${rawPath.replace(/\\/gu, '/').toLowerCase()}#${effectiveCropSig}` : ''
      const owner = toolCallOwners?.get(call.id)
      const hasMultipleRevisions = Boolean(
        owner?.hasMultipleRevisionsForTarget
        || (targetKey && (byteLengthsByTarget.get(targetKey)?.size ?? 0) > 1),
      )
      const dedupeKey = rawPath
        ? hasMultipleRevisions && metadata.byteLength !== undefined
          ? `path:${rawPath.replace(/\\/gu, '/')}#${effectiveCropSig}@${metadata.byteLength}`
          : `path:${rawPath.replace(/\\/gu, '/')}#${effectiveCropSig}`
        : `call:${call.id}`
      if (rawPath && seenKeys.has(dedupeKey)) continue
      if (rawPath) seenKeys.add(dedupeKey)
      const displayName = rawPath ? basenameOf(rawPath) : uiText('图像')
      const uncroppedByteLength = !metadata.crop && !requestedCrop ? metadata.byteLength : undefined
      const candidateSources = buildCandidateSources(rawPath, workspaceRoot, workspaces, worktrees, uncroppedByteLength)
      result.push({
        call,
        rawPath,
        displayName,
        requestedCrop,
        metadata,
        candidateSources,
        owner,
        preferHistorySnapshot: Boolean(owner),
        previewKey: JSON.stringify([call.id, rawPath, effectiveCropSig, metadata.byteLength ?? null, workspaceRoot, call.status]),
      })
    }
    return result
  }, [calls, toolCallOwners, uiText, workspaceRoot, workspaces, worktrees])

  const loadFromHistorySnapshot = useCallback(
    async (entry: ViewImageEntry): Promise<LoadedViewImagePreview | null> => {
      if (!sessionId || !entry.owner?.messageId) return null
      const stored = await readAssistantToolImagePreview({
        sessionId,
        messageId: entry.owner.messageId,
        toolCallId: entry.call.id,
        liveUnpersisted: entry.owner.liveUnpersisted,
        expectedByteLength: entry.metadata.byteLength,
        fallbackIndex: entry.owner.imageCallOrdinal,
      })
      if (!stored) return null
      const isCrop = Boolean(entry.metadata.crop || entry.requestedCrop)
      return {
        src: stored.src,
        thumbnailSrc: stored.thumbnailSrc,
        cacheKey: '',
        source: entry.candidateSources[0]?.source ?? null,
        byteLength: stored.byteLength,
        mimeType: stored.mimeType,
        naturalWidth: stored.width ?? entry.metadata.width,
        naturalHeight: stored.height ?? entry.metadata.height,
        alreadyCropped: isCrop,
      }
    },
    [sessionId],
  )

  useEffect(() => {
    let cancelled = false
    const canReadWorkspace = typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function'
    const canReadHistory = typeof window !== 'undefined' && typeof window.workbench?.readHistoryImagePreviews === 'function'
    if (!canReadWorkspace && !canReadHistory) {
      return
    }
    const state = useWorkbenchStore.getState()
    const session = state.sessions.find((item) => item.id === sessionId)
    void Promise.all(
      entries.map(async (entry) => {
        if (entry.candidateSources.length === 0 && !entry.owner?.messageId) return
        const syncHit = resolveSyncCachedPreview(entry, sessionId)
        if (syncHit) {
          setLoaded((prev) => (prev[entry.previewKey]?.src === syncHit.src ? prev : { ...prev, [entry.previewKey]: syncHit }))
          return
        }
        if (entry.preferHistorySnapshot && canReadHistory) {
          const snapshotPreview = await loadFromHistorySnapshot(entry)
          if (cancelled) return
          if (snapshotPreview) {
            setLoaded((prev) => (prev[entry.previewKey]?.src === snapshotPreview.src ? prev : { ...prev, [entry.previewKey]: snapshotPreview }))
            return
          }
        }
        if (canReadWorkspace) {
          for (const candidate of entry.candidateSources) {
            const { source, cacheKey, revision } = candidate
            const workspace = [...workspaces, ...Object.values(worktrees)].find(
              (ws) =>
                ws.path.replace(/\\/gu, '/').toLowerCase()
                === source.workspacePath.replace(/\\/gu, '/').toLowerCase(),
            )
            const context = buildWorkspaceFileOperationContext({
              session,
              sessionId,
              workspace,
              workspaceRoot: source.workspacePath,
              source: 'chat',
              actor: 'user',
            })
            try {
              const cachedResult = await loadCachedWorkspaceImagePreview({
                workspacePath: source.workspacePath,
                relativePath: source.relativePath,
                revision,
                context,
              })
              if (cancelled) return
              if (cachedResult?.src) {
                setLoaded((prev) =>
                  prev[entry.previewKey]?.src === cachedResult.src
                    ? prev
                    : {
                        ...prev,
                        [entry.previewKey]: {
                          src: cachedResult.src,
                          cacheKey,
                          source,
                          revision,
                          byteLength: cachedResult.byteLength,
                          mimeType: cachedResult.mimeType,
                          naturalWidth: cachedResult.naturalWidth,
                          naturalHeight: cachedResult.naturalHeight,
                        },
                      },
                )
                return
              }
            } catch {
              // Try next candidate workspace root or persisted history snapshot fallback.
            }
          }
        }
        if (canReadHistory && entry.owner?.messageId) {
          const snapshotPreview = await loadFromHistorySnapshot(entry)
          if (cancelled) return
          if (snapshotPreview) {
            setLoaded((prev) => (prev[entry.previewKey]?.src === snapshotPreview.src ? prev : { ...prev, [entry.previewKey]: snapshotPreview }))
            return
          }
        }
        if (!cancelled && !isRunningToolCall(entry.call)) {
          setFailedKeys((prev) => (prev[entry.previewKey] ? prev : { ...prev, [entry.previewKey]: true }))
        }
      }),
    )
    return () => {
      cancelled = true
    }
  }, [entries, loadFromHistorySnapshot, sessionId, workspaces, worktrees])

  const resolveEntryPreview = useCallback(
    (entry: ViewImageEntry): LoadedViewImagePreview | undefined =>
      failedKeys[entry.previewKey] ? undefined : (loaded[entry.previewKey] ?? resolveSyncCachedPreview(entry, sessionId)),
    [failedKeys, loaded, sessionId],
  )

  const handlePreviewError = useCallback(
    (entry: ViewImageEntry, preview: LoadedViewImagePreview) => {
      const retryIdentity = entry.previewKey
      const markUnavailable = () => {
        if (preview.cacheKey) invalidateWorkspaceImagePreviewByKey(preview.cacheKey)
        for (const candidate of entry.candidateSources) {
          invalidateWorkspaceImagePreviewByKey(candidate.cacheKey)
        }
        setLoaded((prev) => {
          if (!(entry.previewKey in prev)) return prev
          const next = { ...prev }
          delete next[entry.previewKey]
          return next
        })
        setFailedKeys((prev) => (prev[entry.previewKey] ? prev : { ...prev, [entry.previewKey]: true }))
      }
      if (retriedKeysRef.current.has(retryIdentity)) {
        markUnavailable()
        return
      }
      retriedKeysRef.current.add(retryIdentity)
      if (preview.cacheKey) {
        invalidateWorkspaceImagePreviewByKey(preview.cacheKey)
      }
      for (const candidate of entry.candidateSources) {
        invalidateWorkspaceImagePreviewByKey(candidate.cacheKey)
      }
      const state = useWorkbenchStore.getState()
      const session = state.sessions.find((item) => item.id === sessionId)
      void (async () => {
        if (entry.preferHistorySnapshot) {
          const snapshotFirst = await loadFromHistorySnapshot(entry)
          if (snapshotFirst && snapshotFirst.src !== preview.src) {
            setLoaded((prev) => ({ ...prev, [entry.previewKey]: snapshotFirst }))
            return
          }
        }
        if (preview.source && typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function') {
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (ws) =>
              ws.path.replace(/\\/gu, '/').toLowerCase()
              === preview.source!.workspacePath.replace(/\\/gu, '/').toLowerCase(),
          )
          const context = buildWorkspaceFileOperationContext({
            session,
            sessionId,
            workspace,
            workspaceRoot: preview.source.workspacePath,
            source: 'chat',
            actor: 'user',
          })
          try {
            const refreshed = await loadCachedWorkspaceImagePreview({
              workspacePath: preview.source.workspacePath,
              relativePath: preview.source.relativePath,
              revision: preview.revision,
              context,
              forceRefresh: true,
            })
            if (refreshed?.src) {
              setLoaded((prev) => ({
                ...prev,
                [entry.previewKey]: {
                  ...preview,
                  src: refreshed.src,
                  byteLength: refreshed.byteLength,
                  mimeType: refreshed.mimeType,
                  naturalWidth: refreshed.naturalWidth,
                  naturalHeight: refreshed.naturalHeight,
                },
              }))
              return
            }
          } catch {
            // Fall back to persisted tool snapshot when the workspace file was removed.
          }
        }
        const snapshotFallback = await loadFromHistorySnapshot(entry)
        if (snapshotFallback && snapshotFallback.src !== preview.src) {
          setLoaded((prev) => ({ ...prev, [entry.previewKey]: snapshotFallback }))
          return
        }
        markUnavailable()
      })()
    },
    [loadFromHistorySnapshot, sessionId, workspaces, worktrees],
  )

  const openableEntries = useMemo(
    () =>
      entries.flatMap((entry) => {
        const preview = resolveEntryPreview(entry)
        return preview ? [{ entry, preview }] : []
      }),
    [entries, resolveEntryPreview],
  )

  const openEntryInCanvas = useCallback(
    (entry: ViewImageEntry, preview: LoadedViewImagePreview) => {
      const target = resolveComposerTarget(sessionId)
      const effectiveWorkspacePath = preview.source?.workspacePath ?? workspaceRoot
      const artifactPath = preview.source
        ? `${preview.source.workspacePath.replace(/[\\/]+$/u, '')}/${preview.source.relativePath.replace(/^[\\/]+/u, '')}`
        : entry.rawPath || entry.displayName
      const canvasKey = buildImageCanvasAssetKey(effectiveWorkspacePath, artifactPath, entry.call.id)
      const artifact: ChatDeliveredArtifact = {
        id: `view-image:${entry.call.id}`,
        kind: 'image',
        name: entry.displayName,
        path: artifactPath,
        ...(effectiveWorkspacePath ? { workspacePath: effectiveWorkspacePath } : {}),
        ...(preview.byteLength ?? entry.metadata.byteLength
          ? { byteLength: preview.byteLength ?? entry.metadata.byteLength }
          : {}),
      }
      const sourceW = entry.metadata.sourceWidth ?? entry.metadata.width ?? preview.naturalWidth
      const sourceH = entry.metadata.sourceHeight ?? entry.metadata.height ?? preview.naturalHeight
      const ratio =
        sourceW && sourceH && sourceH > 0
          ? Math.min(2.4, Math.max(0.5, sourceW / sourceH))
          : 1
      const canvasAsset: ImageCanvasAsset = {
        key: canvasKey,
        artifact,
        callId: entry.call.id,
        messageId: entry.owner?.messageId ?? '',
        timestamp: Date.now(),
        title: entry.displayName,
        aspectRatioHint: ratio,
        transparentHint: false,
        source: preview.source,
      }
      openImageCanvasSurface({
        sessionId,
        focusAssetKey: canvasKey,
        viewMode: 'focus',
      })
      void syncCanvasAssetsToComposerDraft({
        assets: [canvasAsset],
        previews: { [canvasKey]: preview.src },
        sessionId,
        scope: target?.scope ?? 'main',
      })
    },
    [sessionId, workspaceRoot],
  )

  const lightboxItems = useMemo<readonly WorkbenchMediaLightboxItem[]>(
    () =>
      openableEntries.map(({ entry, preview }) => {
        const effectiveWorkspacePath = preview.source?.workspacePath ?? workspaceRoot
        const artifactPath = preview.source
          ? `${preview.source.workspacePath.replace(/[\\/]+$/u, '')}/${preview.source.relativePath.replace(/^[\\/]+/u, '')}`
          : entry.rawPath || entry.displayName
        const canvasKey = buildImageCanvasAssetKey(effectiveWorkspacePath, artifactPath, entry.call.id)
        const dim = dimensions[entry.previewKey]
        const sourceW = entry.metadata.sourceWidth ?? dim?.width ?? preview.naturalWidth ?? entry.metadata.width
        const sourceH = entry.metadata.sourceHeight ?? dim?.height ?? preview.naturalHeight ?? entry.metadata.height
        const crop = resolvePixelCrop(entry.metadata.crop ?? entry.requestedCrop, sourceW, sourceH)
        const titleSuffix = crop
          ? ` (${crop.x}, ${crop.y}, ${crop.width}×${crop.height})`
          : ''
        const artifact: ChatDeliveredArtifact = {
          id: `view-image:${entry.call.id}`,
          kind: 'image',
          name: `${entry.displayName}${titleSuffix}`,
          path: artifactPath,
          ...(effectiveWorkspacePath ? { workspacePath: effectiveWorkspacePath } : {}),
          ...(preview.byteLength ?? entry.metadata.byteLength
            ? { byteLength: preview.byteLength ?? entry.metadata.byteLength }
            : {}),
        }
        return buildWorkspaceImageLightboxItem({
          id: `${entry.call.id}:${entry.rawPath || entry.displayName}${titleSuffix}`,
          artifact,
          source: preview.alreadyCropped ? null : preview.source,
          previewUrl: preview.src,
          callId: entry.call.id,
          canvasAssetKey: canvasKey,
          onOpenInCanvas: () => openEntryInCanvas(entry, preview),
          onPreviewError: () => handlePreviewError(entry, preview),
          composerTarget: resolveComposerTarget(sessionId),
        })
      }),
    [dimensions, handlePreviewError, openEntryInCanvas, openableEntries, sessionId, workspaceRoot],
  )

  if (entries.length === 0) return null

  const imageIcon = PROTOTYPE_ICONS.image
  const canReadFiles = typeof window !== 'undefined' && (
    typeof window.workbench?.readWorkspaceFile === 'function'
    || typeof window.workbench?.readHistoryImagePreviews === 'function'
  )

  return (
    <>
      <div className="hbs-view-image-strip" role="list" data-hbs-view-image-strip={entries.length}>
        {entries.map((entry) => {
          const preview = resolveEntryPreview(entry)
          const lightboxIndex = preview
            ? openableEntries.findIndex((candidate) => candidate.entry.previewKey === entry.previewKey)
            : -1
          if (preview && lightboxIndex >= 0) {
            const dim = dimensions[entry.previewKey]
            const sourceW = entry.metadata.sourceWidth
              ?? dim?.width
              ?? preview.naturalWidth
              ?? (!entry.metadata.crop && !entry.requestedCrop ? entry.metadata.width : undefined)
            const sourceH = entry.metadata.sourceHeight
              ?? dim?.height
              ?? preview.naturalHeight
              ?? (!entry.metadata.crop && !entry.requestedCrop ? entry.metadata.height : undefined)
            const resolvedCrop = resolvePixelCrop(entry.metadata.crop ?? entry.requestedCrop, sourceW, sourceH)
            const cropLabel = resolvedCrop
              ? ` · ${resolvedCrop.width}×${resolvedCrop.height}`
              : ''
            const tileTitle = `${entry.rawPath || entry.displayName}${cropLabel}`

            if (resolvedCrop) {
              const cropTileSize = resolveCropTileSize(resolvedCrop)
              const cropPending = Boolean(pendingTiles[entry.previewKey])
              return (
                <button
                  key={entry.previewKey}
                  type="button"
                  role="listitem"
                  className={`hbs-view-image-tile hbs-view-image-tile--crop${cropPending ? ' hbs-view-image-tile--loading' : ''}`}
                  data-hbs-view-image-crop={`${resolvedCrop.x},${resolvedCrop.y},${resolvedCrop.width},${resolvedCrop.height}`}
                  title={tileTitle}
                  aria-label={`${uiText('查看图像')} ${entry.displayName}${cropLabel}`}
                  onClick={() => setLightboxOpenIndex(lightboxIndex)}
                >
                  {preview.alreadyCropped ? (
                    <TimelineImage owner={entry.call}
                      className="hbs-view-image-tile__img"
                      src={preview.thumbnailSrc ?? preview.src}
                      crossOrigin={historyImageCrossOrigin(preview.thumbnailSrc ?? preview.src)}
                      alt={entry.displayName}
                      width={cropTileSize.width}
                      height={cropTileSize.height}
                      loading={preview.warm ? 'eager' : 'lazy'}
                      decoding="async"
                      draggable={false}
                      style={{ width: `${cropTileSize.width}px`, height: `${cropTileSize.height}px`, objectFit: 'cover' }}
                      onError={() => handlePreviewError(entry, preview)}
                    />
                  ) : (
                    <svg
                      className="hbs-view-image-tile__crop-svg"
                      width={cropTileSize.width}
                      height={cropTileSize.height}
                      viewBox={`${resolvedCrop.x} ${resolvedCrop.y} ${resolvedCrop.width} ${resolvedCrop.height}`}
                      aria-hidden="true"
                    >
                      <SvgCropImage
                        owner={entry.call}
                        crop={resolvedCrop}
                        href={preview.thumbnailSrc ?? preview.src}
                        width={resolvedCrop.sourceWidth}
                        height={resolvedCrop.sourceHeight}
                        onPendingChange={(isPending) => {
                          setPendingTiles((prev) => {
                            if (Boolean(prev[entry.previewKey]) === isPending) return prev
                            if (isPending) return { ...prev, [entry.previewKey]: true }
                            const next = { ...prev }
                            delete next[entry.previewKey]
                            return next
                          })
                        }}
                        onError={() => handlePreviewError(entry, preview)}
                      />
                    </svg>
                  )}
                </button>
              )
            }

            return (
              <button
                key={entry.previewKey}
                type="button"
                role="listitem"
                className="hbs-view-image-tile"
                title={tileTitle}
                aria-label={`${uiText('查看图像')} ${entry.displayName}`}
                onClick={() => setLightboxOpenIndex(lightboxIndex)}
              >
                <TimelineImage owner={entry.call}
                  className="hbs-view-image-tile__img"
                  src={preview.thumbnailSrc ?? preview.src}
                  crossOrigin={historyImageCrossOrigin(preview.thumbnailSrc ?? preview.src)}
                  alt={entry.displayName}
                  width={preview.naturalWidth}
                  height={preview.naturalHeight}
                  loading={preview.warm ? 'eager' : 'lazy'}
                  decoding="async"
                  draggable={false}
                  onDimensions={(width, height) => {
                    if (!preview.thumbnailSrc && width > 0 && height > 0) {
                      if (preview.cacheKey) {
                        recordWorkspaceImageDimensions(preview.cacheKey, width, height)
                      }
                      setDimensions((prev) =>
                        prev[entry.previewKey]?.width === width
                        && prev[entry.previewKey]?.height === height
                          ? prev
                          : { ...prev, [entry.previewKey]: { width, height } },
                      )
                    }
                  }}
                  onError={() => handlePreviewError(entry, preview)}
                />
              </button>
            )
          }

          const isUnavailable = Boolean(failedKeys[entry.previewKey])
          const isLoading = isRunningToolCall(entry.call)
            || (canReadFiles && (entry.candidateSources.length > 0 || Boolean(entry.owner?.messageId)) && !isUnavailable)
          return (
            <div
              key={entry.previewKey}
              role="listitem"
              data-hbs-view-image-unavailable={isUnavailable ? '1' : undefined}
              className={`hbs-view-image-tile hbs-view-image-tile--placeholder${isLoading ? ' hbs-view-image-tile--loading' : ''}${isUnavailable ? ' hbs-view-image-tile--unavailable' : ''}`}
              title={isUnavailable ? `${entry.rawPath || entry.displayName} · ${uiText('原文件已清理或不可用')}` : (entry.rawPath || entry.displayName)}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ flex: 'none' }}
                aria-hidden="true"
              >
                <path d={imageIcon[0]} />
                <path d={imageIcon[1]} />
              </svg>
              <span className="hbs-view-image-tile__name">{entry.displayName}</span>
              {isUnavailable && <span className="hbs-view-image-tile__status">{uiText('不可用')}</span>}
            </div>
          )
        })}
      </div>
      {lightboxOpenIndex !== null && lightboxItems.length > 0 && (
        <Suspense fallback={null}>
          <WorkbenchMediaLightbox
            items={lightboxItems}
            initialIndex={Math.min(lightboxOpenIndex, lightboxItems.length - 1)}
            screenLabel={uiText('查看图像预览')}
            onClose={() => setLightboxOpenIndex(null)}
          />
        </Suspense>
      )}
    </>
  )
}
