// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import { TimelineImage } from '@/features/chat/attachments/TimelineImage'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type SyntheticEvent,
} from 'react'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { readToolCallDisplayProgress } from '@shared/runtime/readback/toolCallDisplay'
import type { ChatRenderPart } from '@/features/chat/activity/chatRenderParts'
import { clearLiveImageGenerationPreview, useLiveImageGenerationPreview } from '@/features/chat/attachments/liveImageGenerationPreviews'
import {
  getCachedAssistantToolImagePreview,
  historyImageCrossOrigin,
  type CachedAssistantToolImagePreview,
  readAssistantToolImagePreview,
  useToolCallImageOwners,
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
import { readStreamingToolArguments, isRunningToolCall } from '@/features/chat/message-list/toolCallPresentation'
import {
  buildImageCanvasAssetKey,
  openImageCanvasSurface,
  syncCanvasAssetsToComposerDraft,
  type ImageCanvasAsset,
} from '@/features/image-canvas/imageCanvasState'
import { resolveRegisteredWorkspaceSystemPathRequest } from '@/features/workspace/workspaceSystemPathRequest'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { focusOnPointerDownWithoutScroll } from '@/lib/localScrollAlignment'
import { useWorkbenchStore } from '@/store'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { useWorkbenchFileActionsOptional } from '../workbench/WorkbenchFileActions'
import { MediaFilmstrip, useTurnMediaGallery } from './TurnMediaGallery'
import { useGenerationAction } from './GenerationDetails'

export interface EntryImageGenerationItem {
  readonly call: ToolCall
  readonly artifact?: ChatDeliveredArtifact | undefined
  readonly messageId?: string | undefined
  readonly deliveryOrigin?: 'generate_image' | 'deliver_artifact' | undefined
  readonly ownerCallId?: string | undefined
}

const generatedCallsByPart = new WeakMap<ChatRenderPart, readonly ToolCall[]>()

function generatedImageCalls(part: ChatRenderPart) {
  const cached = generatedCallsByPart.get(part)
  if (cached) return cached
  const calls = part.type === 'activity-timeline' ? part.items.flatMap(item => {
    const group = item.type === 'tool-call' ? [item.toolCall]
      : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : []
    return group.filter(call => call.name === GENERATE_IMAGE_TOOL_NAME && call.arguments?.delivery !== 'file_only')
  }) : []
  generatedCallsByPart.set(part, calls)
  return calls
}

export function collectEntryImageGenerationItems(
  part: ChatRenderPart,
  imageDeliveriesByCallId: ReadonlyMap<string, ChatDeliveredArtifact>,
  ownerMessageId?: string | ReadonlyMap<string, string> | undefined,
): EntryImageGenerationItem[] {
  const items: EntryImageGenerationItem[] = []
  const seen = new Set<string>()
  for (const call of generatedImageCalls(part)) {
    if (seen.has(call.id)) continue
    const artifact = imageDeliveriesByCallId.get(call.id)
    if (isRunningToolCall(call) || (call.status === 'completed' && artifact)) {
      seen.add(call.id)
      const messageId = typeof ownerMessageId === 'string' ? ownerMessageId : ownerMessageId?.get(call.id)
      items.push({ call, artifact, ...(messageId ? { messageId } : {}) })
    }
  }
  return items
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 1
  return Math.min(2.4, Math.max(0.5, ratio))
}

function resolveRequestedCanvasGeometry(args: Record<string, unknown>): {
  ratio: number
  explicitRatio: boolean
  transparentHint: boolean
} {
  const transparentHint = typeof args.background === 'string' && args.background.trim().toLowerCase() === 'transparent'
  const rawAspect = typeof args.aspectRatio === 'string' ? args.aspectRatio.trim() : ''
  const aspectMatch = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/u.exec(rawAspect)
  if (aspectMatch) {
    const w = Number(aspectMatch[1])
    const h = Number(aspectMatch[2])
    if (w > 0 && h > 0) {
      return { ratio: clampRatio(w / h), explicitRatio: true, transparentHint }
    }
  }
  const rawSize = typeof args.size === 'string' ? args.size.trim() : ''
  const sizeMatch = /^(\d+)\s*[xX×]\s*(\d+)$/u.exec(rawSize)
  if (sizeMatch) {
    const w = Number(sizeMatch[1])
    const h = Number(sizeMatch[2])
    if (w > 0 && h > 0) {
      return { ratio: clampRatio(w / h), explicitRatio: true, transparentHint }
    }
  }
  return { ratio: 1, explicitRatio: false, transparentHint }
}

function resolveFramelessDimensions(ratio: number): { width: number; height: number } {
  const maxHeight = 420
  const maxWidth = ratio > 1.15 ? 420 : ratio < 0.88 ? 296 : 360
  let width = maxWidth
  let height = Math.round(width / ratio)
  if (height > maxHeight) {
    height = maxHeight
    width = Math.max(140, Math.round(height * ratio))
  }
  if (height < 132) {
    height = 132
    width = Math.min(maxWidth, Math.round(height * ratio))
  }
  return { width, height }
}

function formatArtifactBytes(artifact: ChatDeliveredArtifact, uiText: PrototypeText): string {
  const parts: string[] = []
  if (artifact.byteLength !== undefined) {
    parts.push(
      artifact.byteLength < 1024
        ? `${artifact.byteLength} B`
        : artifact.byteLength < 1024 * 1024
          ? `${(artifact.byteLength / 1024).toFixed(1)} KB`
          : `${(artifact.byteLength / (1024 * 1024)).toFixed(2)} MB`,
    )
  }
  if (artifact.lineCount !== undefined) {
    parts.push(artifact.lineCount === 1 ? uiText('1 行') : uiText('{{count}} 行', { count: artifact.lineCount }))
  }
  return parts.join(' · ')
}

function menuTarget(sessionId?: string) {
  if (!sessionId) return undefined
  return {
    scope: (useWorkbenchStore.getState().currentSessionId === sessionId ? 'main' : 'side') as 'main' | 'side',
    sessionId,
  }
}

function extractEffectiveCallArgs(call: ToolCall): Record<string, unknown> {
  if (call.arguments && Object.keys(call.arguments).length > 0) return call.arguments
  return readStreamingToolArguments(call) ?? {}
}

function PrototypeImageGenerationInFlightCard({
  activeCall,
  completedCount,
  totalCount,
  sessionId,
}: {
  activeCall: ToolCall
  completedCount: number
  totalCount: number
  sessionId?: string | undefined
}) {
  const { t } = useI18n()
  const [paused, setPaused] = useState(false)
  const livePreviewUrl = useLiveImageGenerationPreview(sessionId, activeCall.id)
  const progress = readToolCallDisplayProgress(activeCall.displayJson)
  const imageProgress = progress?.kind === 'image_generation' ? progress : undefined

  const statusLabel = useMemo(() => {
    if (activeCall.status === 'pending') return t('prototype.chat.imageGenComposingPrompt')
    if (imageProgress?.phase === 'saving') return t('prototype.chat.imageGenSaving')
    if (imageProgress?.phase === 'partial_image' || Boolean(livePreviewUrl)) {
      if (imageProgress?.partialImageIndex !== undefined && imageProgress.totalPartialImages !== undefined) {
        return t('prototype.chat.imageGenRefiningStep', {
          current: Math.min(imageProgress.totalPartialImages, imageProgress.partialImageIndex + 1),
          total: imageProgress.totalPartialImages,
        })
      }
      return t('prototype.chat.imageGenRefiningDetails')
    }
    return t('prototype.chat.imageGenGeneratingDraft')
  }, [activeCall.status, imageProgress, livePreviewUrl, t])

  const determinateStep = imageProgress?.phase === 'partial_image'
    && imageProgress.partialImageIndex !== undefined
    && imageProgress.totalPartialImages !== undefined
    ? {
        value: Math.min(imageProgress.totalPartialImages, imageProgress.partialImageIndex + 1),
        max: imageProgress.totalPartialImages + 1,
      }
    : totalCount > 1
      ? { value: Math.min(totalCount, completedCount + 1), max: totalCount }
      : undefined

  const batchPill = totalCount > 1
    ? `${Math.min(totalCount, completedCount + 1)} / ${totalCount}`
    : determinateStep
      ? `${Math.round((determinateStep.value / determinateStep.max) * 100)}%`
      : null

  return (
    <div
      className="hbs-img-gen-inflight"
      data-hbs-image-gen={activeCall.id}
      data-hbs-image-gen-state={activeCall.status}
      data-paused={paused ? 'true' : undefined}
    >
      <div className="hbs-img-gen-status-row">
        <progress
          className="hbs-img-gen-sr-progress"
          aria-label={statusLabel}
          {...(determinateStep ? { value: determinateStep.value, max: determinateStep.max } : {})}
        />
        <span className="hbs-img-gen-status-label">{statusLabel}</span>
        <button
          type="button"
          className="hbs-img-gen-motion-btn"
          aria-label={paused ? t('prototype.chat.imageGenResumeAnimation') : t('prototype.chat.imageGenPauseAnimation')}
          onClick={() => setPaused((prev) => !prev)}
        >
          {paused ? (
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
              <path d="M8 6v12l10-6z" />
            </svg>
          ) : (
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
              <rect x="7" y="6" width="3.2" height="12" rx="1" />
              <rect x="13.8" y="6" width="3.2" height="12" rx="1" />
            </svg>
          )}
        </button>
      </div>
      <div className="hbs-img-gen-inflight__box">
        <div
          className="hbs-img-gen-dots-fade"
          data-dimmed={Boolean(livePreviewUrl) ? 'true' : undefined}
          aria-hidden="true"
        >
          <div className="hbs-img-gen-dots-grid">
            <div className="hbs-img-gen-dots-base" />
            <div className="hbs-img-gen-dots-wave" />
          </div>
        </div>
        {livePreviewUrl && (
          <>
            <img
              src={livePreviewUrl}
              alt=""
              aria-hidden="true"
              width={192}
              height={192}
              decoding="async"
              className="hbs-img-gen-preview hbs-img-gen-preview--partial"
            />
            <div className="hbs-img-gen-partial-veil" aria-hidden="true" />
          </>
        )}
        {batchPill && (
          <span className="hbs-img-gen-inflight__pill" aria-hidden="true">
            {batchPill}
          </span>
        )}
      </div>
    </div>
  )
}

interface ResolvedCompletedEntry {
  readonly call: ToolCall
  readonly artifact: ChatDeliveredArtifact
  readonly source: ChatAttachmentSource | null
  readonly args: Record<string, unknown>
  readonly previewKey: string
  readonly cacheKey: string
  readonly canvasKey: string
  readonly deliveryOrigin: 'generate_image' | 'deliver_artifact'
  readonly preferHistorySnapshot: boolean
  readonly canvasMessageId?: string | undefined
  readonly ownerMessageId?: string | undefined
  readonly ownerOrdinal?: number | undefined
}

type GalleryPreview = Pick<CachedAssistantToolImagePreview, 'src'> & Partial<Pick<CachedAssistantToolImagePreview, 'thumbnailSrc' | 'width' | 'height'>>

interface GalleryEntryMemory {
  preview?: GalleryPreview
  naturalRatio?: number
  confirmedDisk?: boolean
}

const MAX_GALLERY_ENTRY_MEMORY = 256
const galleryEntryMemory = new BoundedLruMap<string, GalleryEntryMemory>(MAX_GALLERY_ENTRY_MEMORY)

function galleryMemoryKey(sessionId: string | undefined, previewKey: string): string {
  return `${sessionId ?? ''}\0${previewKey}`
}

function readGalleryMemory(sessionId: string | undefined, previewKey: string): GalleryEntryMemory | undefined {
  return galleryEntryMemory.get(galleryMemoryKey(sessionId, previewKey))
}

function writeGalleryMemory(
  sessionId: string | undefined,
  previewKey: string,
  patch: Partial<GalleryEntryMemory>,
): void {
  const key = galleryMemoryKey(sessionId, previewKey)
  const existing = galleryEntryMemory.get(key)
  galleryEntryMemory.set(key, existing ? { ...existing, ...patch } : { ...patch })
}

export function resetImageGenerationGalleryMemoryForTests(): void {
  galleryEntryMemory.clear()
}

function hasWorkspaceByteMismatch(
  loadedByteLength: number | undefined,
  expectedByteLength: number | undefined,
): boolean {
  return expectedByteLength !== undefined
    && loadedByteLength !== undefined
    && loadedByteLength !== expectedByteLength
}

function resolveMatchingWorkspaceCache(entry: ResolvedCompletedEntry) {
  if (!entry.cacheKey || entry.preferHistorySnapshot) return undefined
  const cached = getCachedWorkspaceImagePreview(entry.cacheKey)
  if (!cached || hasWorkspaceByteMismatch(cached.byteLength, entry.artifact.byteLength)) {
    return undefined
  }
  return cached
}

function PrototypeImageGenerationGallery({
  items,
  workspaceRoot,
  sessionId,
}: {
  items: readonly (EntryImageGenerationItem & { readonly artifact: ChatDeliveredArtifact })[]
  workspaceRoot?: string | undefined
  sessionId?: string | undefined
}) {
  const uiText = usePrototypeText()
  const { notify } = usePrototypeUi()
  const fileActions = useWorkbenchFileActionsOptional()
  const generation = useGenerationAction()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const toolCallOwners = useToolCallImageOwners()
  const retriedCacheKeysRef = useRef(new Set<string>())
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [previews, setPreviews] = useState<Record<string, GalleryPreview>>({})
  const rememberPreview = useCallback((key: string, preview: GalleryPreview) => {
    writeGalleryMemory(sessionId, key, { preview })
    setPreviews(previous => previous[key]?.src === preview.src && previous[key]?.thumbnailSrc === preview.thumbnailSrc ? previous : { ...previous, [key]: preview })
  }, [sessionId])
  const [naturalRatios, setNaturalRatios] = useState<Record<string, number>>({})
  const rememberNaturalRatio = useCallback((key: string, ratio: number) => {
    writeGalleryMemory(sessionId, key, { naturalRatio: ratio })
    setNaturalRatios((prev) => (prev[key] === ratio ? prev : { ...prev, [key]: ratio }))
  }, [sessionId])
  const [confirmedDiskKeys, setConfirmedDiskKeys] = useState<Record<string, boolean>>({})
  const rememberConfirmedDisk = useCallback((key: string, confirmed: boolean) => {
    writeGalleryMemory(sessionId, key, { confirmedDisk: confirmed })
    setConfirmedDiskKeys((prev) => (prev[key] === confirmed ? prev : { ...prev, [key]: confirmed }))
  }, [sessionId])

  const canProbeWorkspaceFiles = typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function'
  const hasExplicitDeliveredImages = useMemo(
    () => items.some((item) => item.deliveryOrigin === 'deliver_artifact'),
    [items],
  )

  const resolvedEntries = useMemo<readonly ResolvedCompletedEntry[]>(
    () => {
      const lastIndexByPath = new Map<string, number>()
      items.forEach((item, index) => {
        const normalizedPath = item.artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
        if (normalizedPath) lastIndexByPath.set(normalizedPath, index)
      })
      return items.map((item, index) => {
        const { artifact, call } = item
        const deliveryOrigin = item.deliveryOrigin ?? (call.name === GENERATE_IMAGE_TOOL_NAME ? 'generate_image' : 'deliver_artifact')
        const owner = toolCallOwners?.get(item.ownerCallId ?? call.id)
        const canvasMessageId = owner?.messageId ?? item.messageId
        // Only generate_image outputs (or deduplicated same-bytes deliveries) own persisted session_image_blobs.
        const ownerMessageId = deliveryOrigin === 'deliver_artifact' && !item.ownerCallId
          ? undefined
          : canvasMessageId
        const capturedRoot = artifact.workspacePath || workspaceRoot
        const roots = capturedRoot ? [{ path: capturedRoot }] : [...workspaces, ...Object.values(worktrees)]
        const target = artifact.kind === 'web' ? null : resolveRegisteredWorkspaceSystemPathRequest(roots, artifact.path)
        const source: ChatAttachmentSource | null = target
          ? { workspacePath: target.folderPath, relativePath: target.relativePath }
          : null
        const cacheKey = source && artifact.kind === 'image'
          ? buildWorkspaceImageCacheKey(source.workspacePath, target!.relativePath, artifact.revision)
          : ''
        const normalizedPath = artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
        const overwrittenLaterInGallery = Boolean(
          normalizedPath && lastIndexByPath.get(normalizedPath) !== index,
        )
        return {
          call,
          artifact,
          source,
          args: extractEffectiveCallArgs(call),
          previewKey: JSON.stringify([call.id, artifact.id, artifact.path, capturedRoot, artifact.revision, ownerMessageId ?? '']),
          cacheKey,
          canvasKey: buildImageCanvasAssetKey(capturedRoot, artifact.path, call.id || artifact.id),
          deliveryOrigin,
          preferHistorySnapshot: overwrittenLaterInGallery && Boolean(ownerMessageId),
          ...(canvasMessageId ? { canvasMessageId } : {}),
          ...(ownerMessageId ? { ownerMessageId } : {}),
          ...(ownerMessageId && owner?.imageCallOrdinal !== undefined ? { ownerOrdinal: owner.imageCallOrdinal } : {}),
        }
      })
    },
    [items, toolCallOwners, workspaceRoot, workspaces, worktrees],
  )

  const visibleEntries = useMemo<readonly ResolvedCompletedEntry[]>(
    () => {
      if (!hasExplicitDeliveredImages || !canProbeWorkspaceFiles) return resolvedEntries
      // B1: when a turn also has explicit deliver_artifact(image) deliverables, keep
      // generated images whose workspace files still exist on disk and hide archived/deleted intermediates.
      return resolvedEntries.filter((entry) => {
        if (entry.deliveryOrigin !== 'generate_image') return true
        const rememberedDisk = confirmedDiskKeys[entry.previewKey] ?? readGalleryMemory(sessionId, entry.previewKey)?.confirmedDisk
        return Boolean(rememberedDisk || resolveMatchingWorkspaceCache(entry))
      })
    },
    [canProbeWorkspaceFiles, confirmedDiskKeys, hasExplicitDeliveredImages, resolvedEntries, sessionId],
  )

  const clampedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, visibleEntries.length - 1)))

  const loadFromStoredSnapshot = useCallback(
    async (entry: ResolvedCompletedEntry): Promise<CachedAssistantToolImagePreview | null> => {
      if (!sessionId || !entry.ownerMessageId || entry.artifact.path.toLowerCase().endsWith('.svg')) return null
      const stored = await readAssistantToolImagePreview({
        sessionId,
        messageId: entry.ownerMessageId,
        expectedRevision: entry.artifact.revision,
        expectedByteLength: entry.artifact.byteLength,
        fallbackIndex: entry.ownerOrdinal,
      })
      return stored
    },
    [sessionId],
  )

  useEffect(() => {
    let stale = false
    const state = useWorkbenchStore.getState()
    const session = state.sessions.find((item) => item.id === sessionId)
    void Promise.all(
      resolvedEntries.map(async (entry) => {
        if (entry.artifact.kind !== 'image') return
        const isSecondaryGeneratedWithExplicitDeliverables =
          hasExplicitDeliveredImages && canProbeWorkspaceFiles && entry.deliveryOrigin === 'generate_image'
        const readSyncStored = () => (entry.ownerMessageId
          ? getCachedAssistantToolImagePreview({
              sessionId,
              messageId: entry.ownerMessageId,
              expectedRevision: entry.artifact.revision,
              expectedByteLength: entry.artifact.byteLength,
              fallbackIndex: entry.ownerOrdinal,
            })
          : undefined)
        if (entry.ownerMessageId && (!hasExplicitDeliveredImages || entry.preferHistorySnapshot) && !isSecondaryGeneratedWithExplicitDeliverables) {
          const syncStored = readSyncStored()
          if (syncStored) {
            rememberPreview(entry.previewKey, syncStored)
            clearLiveImageGenerationPreview(sessionId, entry.call.id)
            return
          }
          const storedPreview = await loadFromStoredSnapshot(entry)
          if (stale) return
          if (storedPreview) {
            rememberPreview(entry.previewKey, storedPreview)
            clearLiveImageGenerationPreview(sessionId, entry.call.id)
            return
          }
        }
        const cached = resolveMatchingWorkspaceCache(entry)
        if (cached) {
          if (isSecondaryGeneratedWithExplicitDeliverables) {
            rememberConfirmedDisk(entry.previewKey, true)
          }
          rememberPreview(entry.previewKey, cached)
          if (cached.naturalWidth && cached.naturalHeight) {
            const ratio = clampRatio(cached.naturalWidth / cached.naturalHeight)
            rememberNaturalRatio(entry.previewKey, ratio)
          }
          clearLiveImageGenerationPreview(sessionId, entry.call.id)
          return
        }
        if (entry.source && entry.cacheKey && canProbeWorkspaceFiles) {
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (candidate) =>
              candidate.path.replace(/\\/gu, '/').toLowerCase()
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
            const loaded = await loadCachedWorkspaceImagePreview({
              workspacePath: entry.source.workspacePath,
              relativePath: entry.source.relativePath,
              revision: entry.artifact.revision,
              context,
            })
            if (stale) return
            if (loaded) {
              if (isSecondaryGeneratedWithExplicitDeliverables) {
                rememberConfirmedDisk(entry.previewKey, true)
              }
              if (hasWorkspaceByteMismatch(loaded.byteLength, entry.artifact.byteLength)) {
                const storedPreview = readSyncStored() ?? await loadFromStoredSnapshot(entry)
                if (stale) return
                if (storedPreview) {
                  rememberPreview(entry.previewKey, storedPreview)
                  clearLiveImageGenerationPreview(sessionId, entry.call.id)
                  return
                }
              }
              rememberPreview(entry.previewKey, loaded)
              if (loaded.naturalWidth && loaded.naturalHeight) {
                const ratio = clampRatio(loaded.naturalWidth / loaded.naturalHeight)
                rememberNaturalRatio(entry.previewKey, ratio)
              }
              clearLiveImageGenerationPreview(sessionId, entry.call.id)
              return
            }
          } catch {
            // Fall back to persisted session image blob when a temporary output file was removed.
          }
        }
        if (isSecondaryGeneratedWithExplicitDeliverables) {
          // Intermediate generated file was deleted/archived on disk while explicit image deliverables
          // are already present in this turn; keep it hidden from the settled gallery.
          rememberConfirmedDisk(entry.previewKey, false)
          clearLiveImageGenerationPreview(sessionId, entry.call.id)
          return
        }
        const syncStored = readSyncStored()
        if (syncStored) {
          rememberPreview(entry.previewKey, syncStored)
          clearLiveImageGenerationPreview(sessionId, entry.call.id)
          return
        }
        const storedPreview = await loadFromStoredSnapshot(entry)
        if (stale || !storedPreview) return
        rememberPreview(entry.previewKey, storedPreview)
        clearLiveImageGenerationPreview(sessionId, entry.call.id)
      }),
    )
    return () => {
      stale = true
    }
  }, [rememberConfirmedDisk, rememberNaturalRatio, rememberPreview, canProbeWorkspaceFiles, hasExplicitDeliveredImages, loadFromStoredSnapshot, resolvedEntries, sessionId, workspaces, worktrees])

  const resolveEntryPreviewUrl = useCallback(
    (entry: ResolvedCompletedEntry): string | undefined =>
      previews[entry.previewKey]?.src
      ?? readGalleryMemory(sessionId, entry.previewKey)?.preview?.src
      ?? resolveMatchingWorkspaceCache(entry)?.src
      ?? (entry.ownerMessageId
        ? getCachedAssistantToolImagePreview({
            sessionId,
            messageId: entry.ownerMessageId,
            expectedRevision: entry.artifact.revision,
            expectedByteLength: entry.artifact.byteLength,
            fallbackIndex: entry.ownerOrdinal,
          })?.src
        : undefined),
    [previews, sessionId],
  )

  const handlePreviewError = useCallback(
    (entry: ResolvedCompletedEntry) => {
      const retryKey = entry.cacheKey || `entry:${entry.previewKey}`
      if (retriedCacheKeysRef.current.has(retryKey)) return
      retriedCacheKeysRef.current.add(retryKey)
      if (entry.cacheKey) {
        invalidateWorkspaceImagePreviewByKey(entry.cacheKey)
      }
      const state = useWorkbenchStore.getState()
      const session = state.sessions.find((item) => item.id === sessionId)
      void (async () => {
        if (entry.preferHistorySnapshot) {
          const snapshotFirst = await loadFromStoredSnapshot(entry)
          if (snapshotFirst) {
            rememberPreview(entry.previewKey, snapshotFirst)
            return
          }
        }
        if (entry.source && entry.cacheKey && typeof window !== 'undefined' && typeof window.workbench?.readWorkspaceFile === 'function') {
          const workspace = [...workspaces, ...Object.values(worktrees)].find(
            (candidate) =>
              candidate.path.replace(/\\/gu, '/').toLowerCase()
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
              revision: entry.artifact.revision,
              context,
              forceRefresh: true,
            })
            if (refreshed) {
              if (hasWorkspaceByteMismatch(refreshed.byteLength, entry.artifact.byteLength)) {
                const storedPreview = await loadFromStoredSnapshot(entry)
                if (storedPreview) {
                  rememberPreview(entry.previewKey, storedPreview)
                  return
                }
              }
              rememberPreview(entry.previewKey, refreshed)
              return
            }
          } catch {
            // Fall back to persisted session image blob if workspace file was deleted.
          }
        }
        const storedPreview = await loadFromStoredSnapshot(entry)
        if (storedPreview) {
          rememberPreview(entry.previewKey, storedPreview)
        }
      })()
    },
    [loadFromStoredSnapshot, rememberPreview, sessionId, workspaces, worktrees],
  )

  const openEntryInCanvas = useCallback(
    (entry: ResolvedCompletedEntry) => {
      const target = menuTarget(sessionId)
      const entryGeo = resolveRequestedCanvasGeometry(entry.args)
      const canvasAsset: ImageCanvasAsset = {
        key: entry.canvasKey,
        artifact: entry.artifact,
        callId: entry.call.id,
        messageId: entry.canvasMessageId ?? '',
        timestamp: Date.now(),
        title:
          typeof entry.args.title === 'string' && entry.args.title.trim()
            ? entry.args.title.trim()
            : entry.artifact.name || uiText('生成的图片'),
        aspectRatioHint: entryGeo.ratio,
        transparentHint: entryGeo.transparentHint,
        source: entry.source,
      }
      const previewMap: Record<string, string> = {}
      const url = resolveEntryPreviewUrl(entry)
      if (url) previewMap[entry.canvasKey] = url
      openImageCanvasSurface({
        sessionId,
        focusAssetKey: entry.canvasKey,
        viewMode: 'board',
      })
      void syncCanvasAssetsToComposerDraft({
        assets: [canvasAsset],
        previews: previewMap,
        sessionId,
        scope: target?.scope ?? 'main',
      })
    },
    [resolveEntryPreviewUrl, sessionId, uiText],
  )

  const lightboxItems = useMemo<readonly WorkbenchMediaLightboxItem[]>(
    () =>
      visibleEntries.map((entry) =>
        buildWorkspaceImageLightboxItem({
          id: `${entry.call.id}:${entry.artifact.id}`,
          artifact: entry.artifact,
          source: entry.source,
          previewUrl: resolveEntryPreviewUrl(entry),
          callId: entry.call.id,
          canvasAssetKey: entry.canvasKey,
          onOpenInCanvas: () => openEntryInCanvas(entry),
          onPreviewError: () => handlePreviewError(entry),
          composerTarget: menuTarget(sessionId),
          onNotifyError: (msg) => notify(msg, 'error'),
        }),
      ),
    [handlePreviewError, notify, openEntryInCanvas, resolveEntryPreviewUrl, sessionId, visibleEntries],
  )

  const gallery = useTurnMediaGallery(() => lightboxItems, uiText('生成图片预览'))
  const activeEntry = visibleEntries[clampedIndex]
  if (!activeEntry) return null

  const activeCached = resolveMatchingWorkspaceCache(activeEntry)
  const activeStored = !activeCached?.src && sessionId && activeEntry.ownerMessageId
    ? getCachedAssistantToolImagePreview({
        sessionId,
        messageId: activeEntry.ownerMessageId,
        expectedRevision: activeEntry.artifact.revision,
        expectedByteLength: activeEntry.artifact.byteLength,
        fallbackIndex: activeEntry.ownerOrdinal,
      })
    : undefined
  const requestedGeometry = resolveRequestedCanvasGeometry(activeEntry.args)
  const activeMemory = readGalleryMemory(sessionId, activeEntry.previewKey)
  const selectedPreview = previews[activeEntry.previewKey] ?? activeMemory?.preview ?? activeStored
  const snapshotRatio = selectedPreview?.width && selectedPreview.height ? clampRatio(selectedPreview.width / selectedPreview.height) : undefined
  const cachedRatio = activeCached?.naturalWidth && activeCached.naturalHeight
    ? clampRatio(activeCached.naturalWidth / activeCached.naturalHeight)
    : undefined
  const effectiveRatio = snapshotRatio ?? naturalRatios[activeEntry.previewKey] ?? activeMemory?.naturalRatio ?? cachedRatio ?? requestedGeometry.ratio
  const { width: intrinsicWidth, height: intrinsicHeight } = resolveFramelessDimensions(effectiveRatio)
  const activePreviewUrl = selectedPreview?.thumbnailSrc ?? selectedPreview?.src ?? activeCached?.src

  const altText =
    typeof activeEntry.args.title === 'string' && activeEntry.args.title.trim()
      ? activeEntry.args.title.trim()
      : activeEntry.artifact.name || uiText('生成的图片')

  const byteText = formatArtifactBytes(activeEntry.artifact, uiText)
  const metaText = [
    visibleEntries.length > 1 ? `${clampedIndex + 1} / ${visibleEntries.length}` : '',
    byteText,
  ]
    .filter(Boolean)
    .join(' · ')

  const handleOpenPreview = (targetIdx: number) => {
    const candidate = visibleEntries[targetIdx]
    if (!candidate) return
    const previewUrl = resolveEntryPreviewUrl(candidate)
    if (previewUrl) {
      gallery.open(lightboxItems[targetIdx].id)
      return
    }
    if (candidate.source && fileActions) {
      fileActions.openFile(candidate.source)
    } else {
      notify(uiText('文件来源当前不可用：{{path}}', { path: candidate.artifact.path }), 'info')
    }
  }

  const menuOptions = (entry: ResolvedCompletedEntry) => {
    const action = generation(entry.artifact)
    return { target: menuTarget(sessionId), ...(action && { extra: [action] }) }
  }
  const openContextMenu = (entry: ResolvedCompletedEntry, event: MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) => {
    if (!entry.source || !fileActions) return
    if ('key' in event && !isContextMenuKey(event)) return
    event.preventDefault()
    fileActions.openMenu(
      entry.source,
      'key' in event ? event.currentTarget : contextMenuAnchor(event, event.currentTarget),
      menuOptions(entry),
    )
  }

  const openMoreMenu = (event: SyntheticEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (activeEntry.source && fileActions) {
      fileActions.openMenu(activeEntry.source, event.currentTarget, menuOptions(activeEntry))
    }
  }

  const openCanvasClick = (event: SyntheticEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    openEntryInCanvas(activeEntry)
  }

  return (
    <>
      <div
        className="hbs-img-gen-gallery"
        data-hbs-image-gen={activeEntry.call.id}
        data-hbs-image-gen-state="completed"
        data-hbs-image-gen-count={visibleEntries.length}
      >
        <div
          className="hbs-img-gen-card-wrap"
          data-hbs-file={activeEntry.artifact.path}
          style={{ width: `min(100%, ${intrinsicWidth}px)` }}
        >
          <button
            type="button"
            className="hbs-img-gen-open-btn"
            aria-label={`${activeEntry.artifact.name}${metaText ? ` · ${metaText}` : ''}`}
            title={`${activeEntry.artifact.name}${metaText ? ` · ${metaText}` : ''}`}
            onMouseDown={focusOnPointerDownWithoutScroll}
            onClick={() => handleOpenPreview(clampedIndex)}
            onContextMenu={(event) => openContextMenu(activeEntry, event)}
            onKeyDown={(event) => openContextMenu(activeEntry, event)}
          >
            <div
              className={`hbs-img-gen-stage${requestedGeometry.transparentHint ? ' hbs-img-gen-stage--checker' : ''}${activePreviewUrl ? ' hbs-img-gen-stage--ready' : ''}`}
              style={{ aspectRatio: `${intrinsicWidth} / ${intrinsicHeight}` }}
            >
              {activePreviewUrl && (
                <TimelineImage owner={activeEntry.call}
                  key={activeEntry.previewKey}
                  src={activePreviewUrl}
                  crossOrigin={historyImageCrossOrigin(activePreviewUrl)}
                  alt={altText}
                  width={intrinsicWidth}
                  height={intrinsicHeight}
                  decoding="async"
                  className="hbs-img-gen-preview hbs-img-gen-preview--final"
                  onDimensions={(width, height) => {
                    if (width > 0 && height > 0) {
                      if (!selectedPreview?.thumbnailSrc && activeEntry.cacheKey) {
                        recordWorkspaceImageDimensions(activeEntry.cacheKey, width, height)
                      }
                      const nextRatio = clampRatio(width / height)
                      rememberNaturalRatio(activeEntry.previewKey, nextRatio)
                    }
                  }}
                  onError={() => handlePreviewError(activeEntry)}
                />
              )}
            </div>
          </button>

          <div className="hbs-img-gen-overlay-actions">
            {Boolean(activeEntry.source && fileActions) && (
              <button
                type="button"
                className="hbs-img-gen-more-btn"
                aria-label={`${uiText('更多文件操作')} · ${activeEntry.artifact.name}`}
                data-hbs-tooltip={uiText('更多操作')}
                onClick={openMoreMenu}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <circle cx="5" cy="12" r="1" />
                  <circle cx="12" cy="12" r="1" />
                  <circle cx="19" cy="12" r="1" />
                </svg>
              </button>
            )}

            <button
              type="button"
              className="hbs-img-gen-canvas-btn"
              aria-label={`${uiText('画布')} · ${activeEntry.artifact.name}`}
              data-hbs-tooltip={uiText('在图像画布中打开')}
              onClick={openCanvasClick}
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
                <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
                <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
                <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
                <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2Z" />
              </svg>
              <span>{uiText('画布')}</span>
            </button>
          </div>
        </div>

        {visibleEntries.length > 1 && (
          <MediaFilmstrip label={uiText('生成图片列表')} selected={clampedIndex} imageHeight={intrinsicHeight}>
            {visibleEntries.map((entry, idx) => {
              const selected = idx === clampedIndex
              const cachedThumb = resolveMatchingWorkspaceCache(entry)
              const storedThumb = !cachedThumb?.src && sessionId && entry.ownerMessageId
                ? getCachedAssistantToolImagePreview({
                    sessionId,
                    messageId: entry.ownerMessageId,
                    expectedRevision: entry.artifact.revision,
                    expectedByteLength: entry.artifact.byteLength,
                    fallbackIndex: entry.ownerOrdinal,
                  })
                : undefined
              const thumb = previews[entry.previewKey] ?? readGalleryMemory(sessionId, entry.previewKey)?.preview ?? storedThumb
              const thumbUrl = thumb?.thumbnailSrc ?? thumb?.src ?? cachedThumb?.src
              const thumbWarm = Boolean(thumbUrl || cachedThumb?.src || storedThumb?.src)
              return (
                <button
                  key={entry.previewKey}
                  type="button"
                  className="hbs-img-gen-thumb-btn"
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  {...(selected ? ({ focusgroupstart: '' } as Record<string, unknown>) : {})}
                  aria-selected={selected}
                  aria-label={`${idx + 1}. ${entry.artifact.name}`}
                  title={entry.artifact.name}
                  onMouseDown={focusOnPointerDownWithoutScroll}
                  onClick={() => setSelectedIndex(idx)}
                  onDoubleClick={() => handleOpenPreview(idx)}
                  onContextMenu={(event) => openContextMenu(entry, event)}
                  onKeyDown={(event) => openContextMenu(entry, event)}
                >
                  {thumbUrl ? (
                    <TimelineImage owner={entry.call}
                      src={thumbUrl}
                      crossOrigin={historyImageCrossOrigin(thumbUrl)}
                      alt=""
                      className="hbs-img-gen-thumb-img"
                      loading={thumbWarm ? 'eager' : 'lazy'}
                      decoding="async"
                      draggable={false}
                      onError={() => handlePreviewError(entry)}
                    />
                  ) : (
                    <span className="hbs-img-gen-thumb-index" aria-hidden="true">
                      {idx + 1}
                    </span>
                  )}
                </button>
              )
            })}
          </MediaFilmstrip>
        )}
      </div>

      {gallery.viewer}
    </>
  )
}

export function PrototypeImageGenerationList({
  items,
  turnInFlight = false,
  workspaceRoot,
  sessionId,
}: {
  items: readonly EntryImageGenerationItem[]
  turnInFlight?: boolean | undefined
  workspaceRoot?: string | undefined
  sessionId?: string | undefined
}) {
  if (!items.length) return null

  const runningItems = items.filter((item) => isRunningToolCall(item.call) && !item.artifact)
  const completedItems = items.filter(
    (item): item is EntryImageGenerationItem & { readonly artifact: ChatDeliveredArtifact } =>
      Boolean(item.artifact),
  )

  if (runningItems.length > 0) {
    const activeItem =
      runningItems.find((item) => item.call.status === 'running')
      ?? runningItems[runningItems.length - 1]!
    return (
      <div className="hbs-img-gen-list">
        <PrototypeImageGenerationInFlightCard
          activeCall={activeItem.call}
          completedCount={completedItems.length}
          totalCount={items.length}
          sessionId={sessionId}
        />
      </div>
    )
  }

  if (turnInFlight || completedItems.length === 0) {
    return null
  }

  return (
    <div className="hbs-img-gen-list">
      <PrototypeImageGenerationGallery
        items={completedItems}
        workspaceRoot={workspaceRoot}
        sessionId={sessionId}
      />
    </div>
  )
}
