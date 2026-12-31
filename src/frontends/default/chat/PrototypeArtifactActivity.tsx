// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { readChatArtifactDeliveryResult, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import {
  getCachedAssistantToolImagePreview,
  historyImageCrossOrigin,
  readAssistantToolImagePreview,
  useToolCallImageOwners,
  type ToolCallImageOwnerEntry,
} from '@/features/chat/attachments/historyImageReadback'
import { useLiveImageGenerationPreview } from '@/features/chat/attachments/liveImageGenerationPreviews'
import { useGenerationAction } from '../content/GenerationDetails'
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
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon'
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
import { PrototypeArtifactList } from '../content/PrototypeArtifacts'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import { useWorkbenchFileActionsOptional } from '../workbench/WorkbenchFileActions'
import './PrototypeViewImageActivity.css'

const WorkbenchMediaLightbox = lazy(() =>
  import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({
    default: module.WorkbenchMediaLightbox,
  })),
)

interface ArtifactImageEntry {
  readonly call: ToolCall
  readonly artifact?: ChatDeliveredArtifact | undefined
  readonly displayName: string
  readonly modelName?: string | undefined
  readonly source: ChatAttachmentSource | null
  readonly cacheKey: string
  readonly owner?: ToolCallImageOwnerEntry | undefined
  readonly preferHistorySnapshot: boolean
  readonly previewKey: string
}

interface LoadedArtifactImagePreview {
  readonly thumbnailSrc?: string
  readonly src: string
  readonly cacheKey: string
  readonly source: ChatAttachmentSource | null
  readonly byteLength?: number
  readonly mimeType?: string
  readonly naturalWidth?: number
  readonly naturalHeight?: number
  readonly warm?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function extractEffectiveCallArgs(call: ToolCall): Record<string, unknown> {
  return call.arguments && Object.keys(call.arguments).length > 0
    ? call.arguments
    : readStreamingToolArguments(call) ?? {}
}

function extractModelName(call: ToolCall, args: Record<string, unknown>): string | undefined {
  let cur = parseToolResultRecord(call)
  for (let depth = 0; cur && depth <= 2; depth += 1) {
    if (typeof cur.model === 'string' && cur.model.trim()) return cur.model.trim()
    cur = isRecord(cur.data) ? cur.data : null
  }
  return typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
}

function formatCompactBytes(bytes: number | undefined): string {
  if (bytes === undefined || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function hasWorkspaceByteMismatch(
  loadedByteLength: number | undefined,
  expectedByteLength: number | undefined,
): boolean {
  return expectedByteLength !== undefined
    && loadedByteLength !== undefined
    && loadedByteLength !== expectedByteLength
}

function resolveComposerTarget(sessionId: string | undefined) {
  if (!sessionId) return undefined
  return {
    scope: (useWorkbenchStore.getState().currentSessionId === sessionId ? 'main' : 'side') as 'main' | 'side',
    sessionId,
  }
}

function resolveSyncStoredPreview(
  entry: ArtifactImageEntry,
  sessionId: string | undefined,
): LoadedArtifactImagePreview | undefined {
  if (!sessionId || !entry.owner?.messageId || !entry.artifact) return undefined
  if (entry.artifact.path.toLowerCase().endsWith('.svg')) return undefined
  const stored = getCachedAssistantToolImagePreview({
    sessionId,
    messageId: entry.owner.messageId,
    toolCallId: entry.call.id,
    liveUnpersisted: entry.owner.liveUnpersisted,
    expectedRevision: entry.artifact.revision,
    expectedByteLength: entry.artifact.byteLength,
    fallbackIndex: entry.owner.imageCallOrdinal,
  })
  if (!stored) return undefined
  return {
    src: stored.src,
    thumbnailSrc: stored.thumbnailSrc,
    naturalWidth: stored.width,
    naturalHeight: stored.height,
    cacheKey: '',
    source: entry.source,
    byteLength: stored.byteLength,
    mimeType: stored.mimeType,
    warm: true,
  }
}

function resolveSyncCachedPreview(
  entry: ArtifactImageEntry,
  sessionId: string | undefined,
): LoadedArtifactImagePreview | undefined {
  if (!entry.artifact) return undefined
  if (entry.preferHistorySnapshot) {
    const storedFirst = resolveSyncStoredPreview(entry, sessionId)
    if (storedFirst) return storedFirst
  }
  if (entry.cacheKey && !entry.preferHistorySnapshot) {
    const cached = getCachedWorkspaceImagePreview(entry.cacheKey)
    if (cached && !hasWorkspaceByteMismatch(cached.byteLength, entry.artifact.byteLength)) {
      return {
        src: cached.src,
        cacheKey: entry.cacheKey,
        source: entry.source,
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

function RunningGeneratedImageTile({
  callId,
  sessionId,
  displayName,
}: {
  readonly callId: string
  readonly sessionId?: string | undefined
  readonly displayName: string
}) {
  const livePreviewUrl = useLiveImageGenerationPreview(sessionId, callId)
  const imageIcon = PROTOTYPE_ICONS.image
  if (livePreviewUrl) {
    return (
      <div role="listitem" className="hbs-view-image-tile" title={displayName}>
        <img
          className="hbs-view-image-tile__img"
          src={livePreviewUrl}
          alt={displayName}
          decoding="async"
          draggable={false}
        />
      </div>
    )
  }
  return (
    <div
      role="listitem"
      className="hbs-view-image-tile hbs-view-image-tile--placeholder hbs-view-image-tile--loading"
      title={displayName}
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
        aria-hidden="true"
      >
        <path d={imageIcon[0]} />
        <path d={imageIcon[1]} />
      </svg>
      <span className="hbs-view-image-tile__name">{displayName}</span>
    </div>
  )
}

function FallbackArtifactRows({
  artifacts,
  workspaceRoot,
}: {
  readonly artifacts: readonly ChatDeliveredArtifact[]
  readonly workspaceRoot?: string | undefined
}) {
  const uiText = usePrototypeText()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  return (
    <div data-hbs-artifact-fallback-list={artifacts.length}>
      {artifacts.map((artifact, index) => {
        const meta = artifact.kind === 'web'
          ? (() => { try { return new URL(artifact.path).host } catch { return artifact.path } })()
          : [
              formatCompactBytes(artifact.byteLength),
              artifact.lineCount === undefined ? '' : artifact.lineCount === 1 ? uiText('1 行') : uiText('{{count}} 行', { count: artifact.lineCount }),
            ].filter(Boolean).join(' · ')
        const roots = [
          ...(artifact.workspacePath ? [{ path: artifact.workspacePath }] : []),
          ...(workspaceRoot && workspaceRoot !== artifact.workspacePath ? [{ path: workspaceRoot }] : []),
          ...workspaces,
          ...Object.values(worktrees),
        ]
        const resolved = artifact.kind === 'web'
          ? null
          : resolveRegisteredWorkspaceSystemPathRequest(roots, artifact.path)
        const safeHref = artifact.kind === 'web' && /^https?:\/\//iu.test(artifact.path) ? artifact.path : undefined
        const open = () => {
          if (resolved) {
            useWorkbenchStore.getState().openWorkbenchSurface('files', {
              workspacePath: resolved.folderPath,
              path: resolved.relativePath,
            })
          }
        }
        return (
          <div
            key={`${artifact.id}:${index}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              minHeight: '26px',
              padding: '0 8px',
              marginLeft: '-8px',
              borderRadius: '7px',
              fontSize: '11.5px',
              color: 'var(--text-secondary)',
            }}
          >
            {safeHref ? (
              <a
                href={safeHref}
                target="_blank"
                rel="noreferrer noopener"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  minWidth: 0,
                  color: 'var(--text-secondary)',
                  textDecoration: 'none',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{artifact.name}</span>
              </a>
            ) : resolved ? (
              <button
                type="button"
                onClick={open}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  minWidth: 0,
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                  font: 'inherit',
                }}
              >
                <FileTypeIcon path={artifact.path} size={12} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{artifact.name}</span>
              </button>
            ) : (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 }}>
                <FileTypeIcon path={artifact.path} size={12} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{artifact.name}</span>
              </span>
            )}
            {meta && (
              <span
                style={{
                  flex: '1',
                  minWidth: 0,
                  textAlign: 'right',
                  fontSize: '11px',
                  color: 'var(--text-faint)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {meta}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function PrototypeArtifactActivityPreview({
  calls,
  workspaceRoot,
  sessionId,
}: {
  readonly calls: readonly ToolCall[]
  readonly workspaceRoot?: string | undefined
  readonly sessionId?: string | undefined
}) {
  const uiText = usePrototypeText()
  const fileActions = useWorkbenchFileActionsOptional()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const toolCallOwners = useToolCallImageOwners()
  const generation = useGenerationAction()
  const retriedKeysRef = useRef(new Set<string>())
  const [loaded, setLoaded] = useState<Record<string, LoadedArtifactImagePreview>>({})
  const [failedKeys, setFailedKeys] = useState<Record<string, true>>({})
  const [lightboxOpenIndex, setLightboxOpenIndex] = useState<number | null>(null)

  const { imageEntries, nonImageArtifacts } = useMemo(() => {
    const rawImages: Array<{
      readonly call: ToolCall
      readonly artifact?: ChatDeliveredArtifact | undefined
      readonly args: Record<string, unknown>
      readonly modelName?: string | undefined
    }> = []
    const nonImages: ChatDeliveredArtifact[] = []
    const seenNonImageIds = new Set<string>()

    for (const call of calls) {
      const args = extractEffectiveCallArgs(call)
      const artifact = readChatArtifactDeliveryResult(parseToolResultRecord(call))?.artifact
      if (artifact) {
        if (artifact.kind === 'image') {
          rawImages.push({ call, artifact, args, modelName: extractModelName(call, args) })
        } else if (!seenNonImageIds.has(artifact.id)) {
          seenNonImageIds.add(artifact.id)
          nonImages.push(artifact)
        }
        continue
      }
      const isGenerateImage = call.name === GENERATE_IMAGE_TOOL_NAME || resolveBuiltinToolLogicalName(call.name) === 'generate_image'
      if (isGenerateImage && isRunningToolCall(call)) {
        rawImages.push({ call, args, modelName: extractModelName(call, args) })
      }
    }

    const lastIndexByPath = new Map<string, number>()
    rawImages.forEach((item, index) => {
      if (!item.artifact) return
      const norm = item.artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
      if (norm) lastIndexByPath.set(norm, index)
    })

    const resolvedImages: ArtifactImageEntry[] = rawImages.map((item, index) => {
      const { call, artifact, args, modelName } = item
      const requestedTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : ''
      const displayName = artifact?.name || requestedTitle || uiText('正在生成图片')
      const owner = toolCallOwners?.get(call.id)
      let source: ChatAttachmentSource | null = null
      let cacheKey = ''
      if (artifact) {
        const capturedRoot = artifact.workspacePath || workspaceRoot
        const roots = [
          ...(capturedRoot ? [{ path: capturedRoot }] : []),
          ...(workspaceRoot && workspaceRoot !== capturedRoot ? [{ path: workspaceRoot }] : []),
          ...workspaces,
          ...Object.values(worktrees),
        ]
        const resolved = resolveRegisteredWorkspaceSystemPathRequest(roots, artifact.path)
        if (resolved) {
          source = { workspacePath: resolved.folderPath, relativePath: resolved.relativePath }
          cacheKey = buildWorkspaceImageCacheKey(source.workspacePath, source.relativePath, artifact.revision)
        }
      }
      const normPath = artifact ? artifact.path.replace(/\\/gu, '/').trim().toLowerCase() : ''
      const overwrittenLater = Boolean(normPath && lastIndexByPath.get(normPath) !== index)
      return {
        call,
        artifact,
        displayName,
        modelName,
        source,
        cacheKey,
        owner,
        preferHistorySnapshot: Boolean(overwrittenLater && owner?.messageId),
        previewKey: JSON.stringify([call.id, artifact?.id ?? '', artifact?.path ?? '', artifact?.revision ?? '', artifact?.byteLength ?? null, call.status]),
      }
    })

    return { imageEntries: resolvedImages, nonImageArtifacts: nonImages }
  }, [calls, toolCallOwners, uiText, workspaceRoot, workspaces, worktrees])

  const loadFromHistorySnapshot = useCallback(
    async (entry: ArtifactImageEntry): Promise<LoadedArtifactImagePreview | null> => {
      if (!sessionId || !entry.owner?.messageId || !entry.artifact) return null
      if (entry.artifact.path.toLowerCase().endsWith('.svg')) return null
      const stored = await readAssistantToolImagePreview({
        sessionId,
        messageId: entry.owner.messageId,
        toolCallId: entry.call.id,
        liveUnpersisted: entry.owner.liveUnpersisted,
        expectedRevision: entry.artifact.revision,
        expectedByteLength: entry.artifact.byteLength,
        fallbackIndex: entry.owner.imageCallOrdinal,
      })
      if (!stored) return null
      return {
        src: stored.src,
        thumbnailSrc: stored.thumbnailSrc,
        naturalWidth: stored.width,
        naturalHeight: stored.height,
        cacheKey: '',
        source: entry.source,
        byteLength: stored.byteLength,
        mimeType: stored.mimeType,
      }
    },
    [sessionId],
  )

  useEffect(() => {
    let cancelled = false
    const canReadWorkspace = typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function'
    const canReadHistory = typeof window !== 'undefined' && typeof window.workbench?.readHistoryImagePreviews === 'function'
    if (!canReadWorkspace && !canReadHistory) return

    const state = useWorkbenchStore.getState()
    const session = state.sessions.find((item) => item.id === sessionId)
    void Promise.all(
      imageEntries.map(async (entry) => {
        if (!entry.artifact) return
        const syncHit = resolveSyncCachedPreview(entry, sessionId)
        if (syncHit) {
          setLoaded((prev) => (prev[entry.previewKey]?.src === syncHit.src ? prev : { ...prev, [entry.previewKey]: syncHit }))
          return
        }
        if (entry.preferHistorySnapshot && canReadHistory) {
          const snapshot = await loadFromHistorySnapshot(entry)
          if (cancelled) return
          if (snapshot) {
            setLoaded((prev) => (prev[entry.previewKey]?.src === snapshot.src ? prev : { ...prev, [entry.previewKey]: snapshot }))
            return
          }
        }
        if (canReadWorkspace && entry.source && entry.cacheKey) {
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (ws) =>
              ws.path.replace(/\\/gu, '/').toLowerCase()
              === entry.source!.workspacePath.replace(/\\/gu, '/').toLowerCase(),
          )
          const context = buildWorkspaceFileOperationContext({
            session,
            sessionId,
            workspace,
            workspaceRoot: entry.source.workspacePath,
            source: 'chat',
            actor: 'user',
          })
          try {
            const cachedResult = await loadCachedWorkspaceImagePreview({
              workspacePath: entry.source.workspacePath,
              relativePath: entry.source.relativePath,
              revision: entry.artifact.revision,
              context,
            })
            if (cancelled) return
            if (cachedResult?.src) {
              if (hasWorkspaceByteMismatch(cachedResult.byteLength, entry.artifact.byteLength) && canReadHistory && entry.owner?.messageId) {
                const snapshot = await loadFromHistorySnapshot(entry)
                if (cancelled) return
                if (snapshot) {
                  setLoaded((prev) => (prev[entry.previewKey]?.src === snapshot.src ? prev : { ...prev, [entry.previewKey]: snapshot }))
                  return
                }
              }
              setLoaded((prev) =>
                prev[entry.previewKey]?.src === cachedResult.src
                  ? prev
                  : {
                      ...prev,
                      [entry.previewKey]: {
                        src: cachedResult.src,
                        cacheKey: entry.cacheKey,
                        source: entry.source,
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
            // Fall through to persisted history snapshot when a draft output was archived or deleted.
          }
        }
        if (canReadHistory && entry.owner?.messageId) {
          const snapshot = await loadFromHistorySnapshot(entry)
          if (cancelled) return
          if (snapshot) {
            setLoaded((prev) => (prev[entry.previewKey]?.src === snapshot.src ? prev : { ...prev, [entry.previewKey]: snapshot }))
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
  }, [imageEntries, loadFromHistorySnapshot, sessionId, workspaces, worktrees])

  const resolveEntryPreview = useCallback(
    (entry: ArtifactImageEntry): LoadedArtifactImagePreview | undefined =>
      failedKeys[entry.previewKey] ? undefined : (loaded[entry.previewKey] ?? resolveSyncCachedPreview(entry, sessionId)),
    [failedKeys, loaded, sessionId],
  )

  const handlePreviewError = useCallback(
    (entry: ArtifactImageEntry, preview: LoadedArtifactImagePreview) => {
      if (!entry.artifact) return
      const retryIdentity = preview.cacheKey || `entry:${entry.previewKey}`
      const markUnavailable = () => {
        if (preview.cacheKey) invalidateWorkspaceImagePreviewByKey(preview.cacheKey)
        if (entry.cacheKey) invalidateWorkspaceImagePreviewByKey(entry.cacheKey)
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
      if (entry.cacheKey) {
        invalidateWorkspaceImagePreviewByKey(entry.cacheKey)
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
        if (entry.source && entry.cacheKey && typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function') {
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (ws) =>
              ws.path.replace(/\\/gu, '/').toLowerCase()
              === entry.source!.workspacePath.replace(/\\/gu, '/').toLowerCase(),
          )
          const context = buildWorkspaceFileOperationContext({
            session,
            sessionId,
            workspace,
            workspaceRoot: entry.source.workspacePath,
            source: 'chat',
            actor: 'user',
          })
          try {
            const refreshed = await loadCachedWorkspaceImagePreview({
              workspacePath: entry.source.workspacePath,
              relativePath: entry.source.relativePath,
              revision: entry.artifact!.revision,
              context,
              forceRefresh: true,
            })
            if (refreshed?.src) {
              if (hasWorkspaceByteMismatch(refreshed.byteLength, entry.artifact!.byteLength)) {
                const snapshot = await loadFromHistorySnapshot(entry)
                if (snapshot) {
                  setLoaded((prev) => ({ ...prev, [entry.previewKey]: snapshot }))
                  return
                }
              }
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
            // Fall through to persisted history snapshot.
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
      imageEntries.flatMap((entry) => {
        if (!entry.artifact) return []
        const preview = resolveEntryPreview(entry)
        return preview ? [{ entry, artifact: entry.artifact, preview }] : []
      }),
    [imageEntries, resolveEntryPreview],
  )

  const openEntryInCanvas = useCallback(
    (entry: ArtifactImageEntry, artifact: ChatDeliveredArtifact, preview: LoadedArtifactImagePreview) => {
      const target = resolveComposerTarget(sessionId)
      const effectiveWorkspacePath = artifact.workspacePath || preview.source?.workspacePath || workspaceRoot
      const canvasKey = buildImageCanvasAssetKey(effectiveWorkspacePath, artifact.path, entry.call.id || artifact.id)
      const ratio =
        preview.naturalWidth && preview.naturalHeight && preview.naturalHeight > 0
          ? Math.min(2.4, Math.max(0.5, preview.naturalWidth / preview.naturalHeight))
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
        viewMode: 'board',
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
      openableEntries.map(({ entry, artifact, preview }) => {
        const effectiveWorkspacePath = artifact.workspacePath || preview.source?.workspacePath || workspaceRoot
        const canvasKey = buildImageCanvasAssetKey(effectiveWorkspacePath, artifact.path, entry.call.id || artifact.id)
        return buildWorkspaceImageLightboxItem({
          id: `${entry.call.id}:${artifact.id}`,
          artifact,
          source: preview.source,
          previewUrl: preview.src,
          callId: entry.call.id,
          canvasAssetKey: canvasKey,
          onOpenInCanvas: () => openEntryInCanvas(entry, artifact, preview),
          onPreviewError: () => handlePreviewError(entry, preview),
          composerTarget: resolveComposerTarget(sessionId),
        })
      }),
    [handlePreviewError, openEntryInCanvas, openableEntries, sessionId, workspaceRoot],
  )

  if (imageEntries.length === 0 && nonImageArtifacts.length === 0) return null

  const imageIcon = PROTOTYPE_ICONS.image
  const details = imageEntries.flatMap(entry => entry.artifact ? [entry.artifact] : []).map(generation).find(Boolean)
  const canReadFiles = typeof window !== 'undefined' && (
    typeof window.workbench?.readWorkspaceFile === 'function'
    || typeof window.workbench?.readHistoryImagePreviews === 'function'
  )

  return (
    <>
      {imageEntries.length > 0 && (
        <div className="hbs-view-image-strip" role="list" data-hbs-artifact-image-strip={imageEntries.length}>
          {imageEntries.map((entry) => {
            if (!entry.artifact && isRunningToolCall(entry.call)) {
              return (
                <RunningGeneratedImageTile
                  key={entry.previewKey}
                  callId={entry.call.id}
                  sessionId={sessionId}
                  displayName={entry.displayName}
                />
              )
            }
            const artifact = entry.artifact
            if (!artifact) return null
            const preview = resolveEntryPreview(entry)
            const lightboxIndex = preview
              ? openableEntries.findIndex((candidate) => candidate.entry.previewKey === entry.previewKey)
              : -1
            const byteSummary = formatCompactBytes(preview?.byteLength ?? artifact.byteLength)
            const tileTitle = [entry.displayName, byteSummary, entry.modelName].filter(Boolean).join(' · ')

            if (preview && lightboxIndex >= 0) {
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
                  <img
                    className="hbs-view-image-tile__img"
                    crossOrigin={historyImageCrossOrigin(preview.thumbnailSrc)}
                    src={preview.thumbnailSrc ?? preview.src}
                    width={preview.naturalWidth}
                    height={preview.naturalHeight}
                    alt={entry.displayName}
                    loading={preview.warm ? 'eager' : 'lazy'}
                    decoding="async"
                    draggable={false}
                    onLoad={(event) => {
                      const img = event.currentTarget
                      if (img.naturalWidth > 0 && img.naturalHeight > 0 && preview.cacheKey) {
                        recordWorkspaceImageDimensions(preview.cacheKey, img.naturalWidth, img.naturalHeight)
                      }
                    }}
                    onError={() => handlePreviewError(entry, preview)}
                  />
                </button>
              )
            }

            const loading = canReadFiles && !failedKeys[entry.previewKey] && (Boolean(entry.source) || Boolean(entry.owner?.messageId))
            return (
              <div
                key={entry.previewKey}
                role="listitem"
                className={`hbs-view-image-tile hbs-view-image-tile--placeholder${loading ? ' hbs-view-image-tile--loading' : ''}`}
                title={tileTitle}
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
                  aria-hidden="true"
                >
                  <path d={imageIcon[0]} />
                  <path d={imageIcon[1]} />
                </svg>
                <span className="hbs-view-image-tile__name">{entry.displayName}</span>
              </div>
            )
          })}
        </div>
      )}
      {details && <button type="button" className="hbs-generation-link" onClick={details.click}>{details.label}</button>}
      {nonImageArtifacts.length > 0 && (
        <div style={imageEntries.length > 0 ? { marginTop: 6 } : undefined}>
          {fileActions ? (
            <PrototypeArtifactList artifacts={nonImageArtifacts} workspaceRoot={workspaceRoot} sessionId={sessionId} />
          ) : (
            <FallbackArtifactRows artifacts={nonImageArtifacts} workspaceRoot={workspaceRoot} />
          )}
        </div>
      )}
      {lightboxOpenIndex !== null && lightboxItems[lightboxOpenIndex] && (
        <Suspense fallback={null}>
          <WorkbenchMediaLightbox
            key={lightboxItems[lightboxOpenIndex].id}
            items={lightboxItems}
            initialIndex={lightboxOpenIndex}
            screenLabel={uiText('图片产出物预览')}
            onClose={() => setLightboxOpenIndex(null)}
          />
        </Suspense>
      )}
    </>
  )
}
