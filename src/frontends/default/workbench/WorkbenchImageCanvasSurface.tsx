// SPDX-License-Identifier: MPL-2.0
import { contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import type { ImageAnnotationTool } from '@/features/chat/attachments/imageAnnotationOps'
import {
  getCachedAssistantToolImagePreview,
  historyImageCrossOrigin,
  readAssistantToolImagePreview,
} from '@/features/chat/attachments/historyImageReadback'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  loadCachedWorkspaceImagePreview,
} from '@/features/chat/attachments/workspaceImagePreviewCache'
import { useLiveImageGenerationPreview } from '@/features/chat/attachments/liveImageGenerationPreviews'
import { installToolbarRovingFallback } from '@/features/chat/attachments/WorkbenchLightboxImageStageEditor'
import type { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { ImageCanvasPipChat } from '@/features/image-canvas/ImageCanvasPipChat'
import {
  clearImageCanvasSelection,
  collectSessionImageBatches,
  ensureImageCanvasSessionScope,
  selectImageCanvasAsset,
  setImageCanvasBackdropTone,
  setImageCanvasMultiSelect,
  setImageCanvasViewMode,
  syncCanvasAssetsToComposerDraft,
  useImageCanvasState,
  type ImageCanvasAsset,
  type SessionImageCanvasCollection,
  type ImageCanvasBackdropTone,
} from '@/features/image-canvas/imageCanvasState'
import {
  findSpatialFocusCandidate,
  type SpatialArrowKey,
} from '@/features/image-canvas/imageEraseMaskOverlay'
import { WorkbenchImageFocusEditor } from '@/features/image-canvas/WorkbenchImageFocusEditor'
import { useSessionMessageSnapshot } from '@/features/chat/history/useSessionMessageSnapshot'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { focusOnPointerDownWithoutScroll } from '@/lib/localScrollAlignment'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchFileActionsOptional } from './WorkbenchFileActions'
import './WorkbenchImageCanvasSurface.css'

const EMPTY_COLLECTION = { batches: [], allAssets: [], runningCalls: [] } as const
const ZOOM_PRESETS: readonly (readonly [number | null, string])[] = [
  [null, '适应'],
  [0.5, '50%'],
  [0.75, '75%'],
  [1, '100%'],
  [1.5, '150%'],
  [2, '200%'],
]

const MIN_BOARD_SCALE = 0.2
const MAX_BOARD_SCALE = 3
const BOARD_CARD_HEIGHT = 248
// A 2K card can hold 16 MiB of decoded pixels even at overview scale.
const MAX_BOARD_FULL_SIZE_IMAGES = 12

function clampBoardScale(value: number): number {
  return Math.min(MAX_BOARD_SCALE, Math.max(MIN_BOARD_SCALE, value))
}

function LiveRunningCanvasTile({ sessionId, callId }: { sessionId: string | null; callId: string }) {
  const uiText = usePrototypeText()
  const livePreview = useLiveImageGenerationPreview(sessionId ?? undefined, callId)
  return (
    <div className="hbs-img-canvas-running-tile" role="status" aria-label={uiText('正在生成新图片')}>
      <div className="hbs-img-canvas-running-dots" aria-hidden="true" />
      {livePreview && (
        <img
          src={livePreview}
          alt=""
          aria-hidden="true"
          className="hbs-img-canvas-running-preview"
          decoding="async"
        />
      )}
      <span className="hbs-img-canvas-running-badge">{uiText('生成中…')}</span>
    </div>
  )
}

export interface WorkbenchImageCanvasSurfaceProps {
  readonly visible: boolean
  readonly expanded: boolean
  readonly sessionId: string | null
  readonly workspaceRoot?: string | undefined
  readonly composerOptions?: ComponentProps<typeof PrototypeComposer> | undefined
}

export function WorkbenchImageCanvasSurface({
  visible,
  expanded,
  sessionId,
  workspaceRoot,
  composerOptions,
}: WorkbenchImageCanvasSurfaceProps) {
  const uiText = usePrototypeText()
  const { locale } = useI18n()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const fileActions = useWorkbenchFileActionsOptional()
  const canvasState = useImageCanvasState()

  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const { messages } = useSessionMessageSnapshot(sessionId, visible && Boolean(sessionId))
  const isGenerating = useMemo(() => messages.some(
    message => message.role === 'assistant' && message.isComplete === false,
  ), [messages])

  const session = useWorkbenchStore(state => selectSessionById(state, sessionId) ?? null)
  const sessionTitle = session?.title || uiText('新对话')

  const displayed = useRef<{ sessionId: string | null; collection: SessionImageCanvasCollection } | undefined>(undefined)
  const collection = useMemo(() => {
    if (!visible) return displayed.current?.sessionId === sessionId ? displayed.current.collection : EMPTY_COLLECTION
    return collectSessionImageBatches({ messages, workspaceRoot, workspaces, worktrees, locale })
  }, [visible, locale, messages, sessionId, workspaceRoot, workspaces, worktrees])
  useLayoutEffect(() => {
    if (visible) displayed.current = { sessionId, collection }
  }, [collection, sessionId, visible])
  const { batches, allAssets, runningCalls } = collection
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const [naturalRatios, setNaturalRatios] = useState<Record<string, number>>({})

  // Board pan & zoom
  const boardViewportRef = useRef<HTMLDivElement>(null)
  const boardContentRef = useRef<HTMLDivElement>(null)
  const navIslandRef = useRef<HTMLDivElement>(null)
  const viewIslandRef = useRef<HTMLDivElement>(null)
  const boardToolsRef = useRef<HTMLDivElement>(null)
  const zoomMenuRef = useRef<HTMLDivElement>(null)
  const zoomTriggerId = useId()

  const [boardZoom, setBoardZoom] = useState<number | null>(null)
  const [boardFitScale, setBoardFitScale] = useState(0.85)
  const [boardPan, setBoardPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [boardDragging, setBoardDragging] = useState(false)
  const boardDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    baseX: number
    baseY: number
    moved: boolean
  } | null>(null)

  // Focus view zoom & initial tool request
  const [focusZoom, setFocusZoom] = useState<number | null>(null)
  const [focusEffectivePercent, setFocusEffectivePercent] = useState(100)
  const [focusToolRequest, setFocusToolRequest] = useState<{
    readonly tool: ImageAnnotationTool
    readonly nonce: number
  } | null>(null)
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false)

  // Keep session scope & fallback focused key aligned
  const latestAssetKey = allAssets.length > 0 ? allAssets[allAssets.length - 1]!.key : null
  useEffect(() => {
    if (visible) ensureImageCanvasSessionScope(sessionId, latestAssetKey)
  }, [visible, latestAssetKey, sessionId])

  // Measure auto-fit scale for the 2D board
  useLayoutEffect(() => {
    if (!visible || canvasState.viewMode !== 'board') return
    const viewport = boardViewportRef.current
    const content = boardContentRef.current
    if (!viewport || !content) return
    const measure = () => {
      const vr = viewport.getBoundingClientRect()
      const cw = content.scrollWidth || content.offsetWidth
      const ch = content.scrollHeight || content.offsetHeight
      if (vr.width <= 0 || vr.height <= 0 || cw <= 0 || ch <= 0) return
      const safeW = Math.max(180, vr.width - 48)
      const safeH = Math.max(160, vr.height - 132)
      const nextFit = Math.min(1, safeW / cw, safeH / ch)
      setBoardFitScale(clampBoardScale(nextFit))
    }
    measure()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure)
      ro.observe(viewport)
      ro.observe(content)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [allAssets.length, canvasState.viewMode, visible])

  // Install roving tabindex fallbacks on toolbars
  useEffect(() => installToolbarRovingFallback(navIslandRef.current), [canvasState.viewMode])
  useEffect(() => installToolbarRovingFallback(viewIslandRef.current), [canvasState.viewMode])
  useEffect(() => installToolbarRovingFallback(boardToolsRef.current), [canvasState.viewMode, canvasState.multiSelect, canvasState.selectedKeys.length])

  // Close zoom menu on outside click / Escape
  useEffect(() => {
    if (!zoomMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        event.target instanceof Element
        && (zoomMenuRef.current?.contains(event.target) || event.target.closest(`[id="${zoomTriggerId}"]`))
      ) {
        return
      }
      setZoomMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setZoomMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [zoomMenuOpen, zoomTriggerId])

  const activeAsset = useMemo<ImageCanvasAsset | null>(() => {
    if (!allAssets.length) return null
    if (canvasState.focusedKey) {
      const found = allAssets.find((item) => item.key === canvasState.focusedKey)
      if (found) return found
    }
    return allAssets[allAssets.length - 1] ?? null
  }, [allAssets, canvasState.focusedKey])

  const [visibleBoardKeys, setVisibleBoardKeys] = useState<ReadonlySet<string> | null>(null)
  useLayoutEffect(() => {
    const viewport = boardViewportRef.current
    if (!visible || canvasState.viewMode !== 'board' || !viewport || typeof IntersectionObserver !== 'function') return
    const keys = new Set<string>()
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.hbsCanvasCard
        if (!key) continue
        if (entry.isIntersecting) keys.add(key)
        else keys.delete(key)
      }
      setVisibleBoardKeys(new Set(keys))
    }, { root: viewport })
    for (const card of viewport.querySelectorAll('[data-hbs-canvas-card]')) observer.observe(card)
    return () => observer.disconnect()
  }, [allAssets, canvasState.viewMode, visible])

  const previewAssets = useMemo(() => {
    if (!visible) return []
    if (canvasState.viewMode === 'focus') return activeAsset ? [activeAsset] : []
    const onBoard = typeof IntersectionObserver === 'function'
      ? allAssets.filter((asset) => visibleBoardKeys?.has(asset.key))
      : allAssets
    const picks = onBoard.slice(0, MAX_BOARD_FULL_SIZE_IMAGES)
    if (activeAsset && onBoard.includes(activeAsset) && !picks.includes(activeAsset)) {
      picks[picks.length - 1] = activeAsset
    }
    return picks
  }, [activeAsset, allAssets, canvasState.viewMode, visible, visibleBoardKeys])

  useEffect(() => {
    let current = true
    const cachedUrls: Record<string, string> = {}
    for (const asset of previewAssets) {
      const readSyncStored = () => (sessionId && asset.messageId
        ? getCachedAssistantToolImagePreview({
            sessionId,
            messageId: asset.messageId,
            expectedRevision: asset.artifact.revision,
            expectedByteLength: asset.artifact.byteLength,
          })
        : undefined)
      const loadStoredFallback = () => {
        if (!sessionId || !asset.messageId) return
        const syncStored = readSyncStored()
        if (syncStored) {
          if (current) setPreviews((prev) => (prev[asset.key] === syncStored.src ? prev : { ...prev, [asset.key]: syncStored.src }))
          return
        }
        void readAssistantToolImagePreview({
          sessionId,
          messageId: asset.messageId,
          expectedRevision: asset.artifact.revision,
          expectedByteLength: asset.artifact.byteLength,
        })
          .then((stored) => {
            if (current && stored?.src) {
              setPreviews((prev) => (prev[asset.key] === stored.src ? prev : { ...prev, [asset.key]: stored.src }))
            }
          })
          .catch(() => { /* Keep the named card usable when its file is unavailable. */ })
      }
      if (!asset.source) {
        const syncStored = readSyncStored()
        if (syncStored) cachedUrls[asset.key] = syncStored.src
        else loadStoredFallback()
        continue
      }
      const { workspacePath, relativePath } = asset.source
      const revision = asset.artifact.revision
      const cached = getCachedWorkspaceImagePreview(buildWorkspaceImageCacheKey(workspacePath, relativePath, revision))
      const cachedMismatched = Boolean(
        cached
        && asset.artifact.byteLength !== undefined
        && cached.byteLength !== undefined
        && cached.byteLength !== asset.artifact.byteLength,
      )
      if (cached && !cachedMismatched) {
        cachedUrls[asset.key] = cached.src
        continue
      }
      const workspace = [...workspaces, ...Object.values(worktrees)].find((candidate) =>
        candidate.path.replace(/\\/gu, '/').toLowerCase() === workspacePath.replace(/\\/gu, '/').toLowerCase(),
      )
      const context = buildWorkspaceFileOperationContext({
        session: session ?? undefined, sessionId: sessionId ?? undefined,
        workspace, workspaceRoot: workspacePath, source: 'chat', actor: 'user',
      })
      void loadCachedWorkspaceImagePreview({ workspacePath, relativePath, revision, context })
        .then(async (preview) => {
          if (!current) return
          if (preview) {
            const overwritten = asset.artifact.byteLength !== undefined
              && preview.byteLength !== undefined
              && preview.byteLength !== asset.artifact.byteLength
            if (overwritten && sessionId && asset.messageId) {
              const stored = readSyncStored() ?? await readAssistantToolImagePreview({
                sessionId,
                messageId: asset.messageId,
                expectedRevision: asset.artifact.revision,
                expectedByteLength: asset.artifact.byteLength,
              })
              if (!current) return
              if (stored?.src) {
                setPreviews((prev) => (prev[asset.key] === stored.src ? prev : { ...prev, [asset.key]: stored.src }))
                return
              }
            }
            setPreviews((prev) => ({ ...prev, [asset.key]: preview.src }))
            return
          }
          loadStoredFallback()
        })
        .catch(() => {
          loadStoredFallback()
        })
    }
    setPreviews(cachedUrls)
    return () => { current = false }
  }, [previewAssets, session, sessionId, workspaces, worktrees])

  const syncKeysToComposer = useCallback(
    (keys: readonly string[]) => {
      const byKey = new Map(allAssets.map((item) => [item.key, item]))
      const picked = keys
        .map((k) => byKey.get(k))
        .filter((item): item is ImageCanvasAsset => Boolean(item))
      void syncCanvasAssetsToComposerDraft({
        assets: picked,
        previews,
        sessionId,
        scope: 'main',
      })
    },
    [allAssets, previews, sessionId],
  )

  const handleSelectCard = useCallback(
    (asset: ImageCanvasAsset) => {
      const nextSelected = selectImageCanvasAsset(asset.key, { sessionId })
      syncKeysToComposer(nextSelected)
    },
    [sessionId, syncKeysToComposer],
  )

  const handleEnterFocus = useCallback(
    (asset: ImageCanvasAsset, tool?: ImageAnnotationTool) => {
      const nextSelected = selectImageCanvasAsset(asset.key, { toggleInMultiSelect: false, sessionId })
      syncKeysToComposer(nextSelected)
      setFocusZoom(null)
      if (tool) {
        setFocusToolRequest((prev) => ({ tool, nonce: (prev?.nonce ?? 0) + 1 }))
      }
      setImageCanvasViewMode('focus')
    },
    [sessionId, syncKeysToComposer],
  )

  const handleToggleMultiSelect = () => {
    const nextEnabled = !canvasState.multiSelect
    setImageCanvasMultiSelect(nextEnabled)
    if (!nextEnabled) {
      const single = activeAsset ? [activeAsset.key] : []
      syncKeysToComposer(single)
    }
  }

  const handleClearSelection = () => {
    clearImageCanvasSelection()
    syncKeysToComposer([])
  }

  const handleContextMenu = (asset: ImageCanvasAsset, event: ReactMouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) => {
    if (!asset.source || !fileActions) return
    if ('key' in event && !isContextMenuKey(event)) return
    event.preventDefault()
    fileActions.openMenu(
      asset.source,
      'key' in event ? event.currentTarget : contextMenuAnchor(event, event.currentTarget),
      { target: { scope: 'main', sessionId } },
    )
  }

  const handleSaveActive = () => {
    if (!activeAsset?.source) return
    if (fileActions) {
      void fileActions.external(activeAsset.source, 'save-as')
      return
    }
    if (typeof window.workbench?.workspaceUserFileAction === 'function') {
      void window.workbench
        .workspaceUserFileAction({
          action: 'save-as',
          folderPath: activeAsset.source.workspacePath,
          relativePath: activeAsset.source.relativePath,
        })
        .then((res) => {
          if (!res.ok) addToast({ type: 'error', message: res.message || uiText('另存为未完成。') })
        })
    }
  }

  const handleOpenExternal = () => {
    if (!activeAsset?.source || typeof window.workbench?.openPathInSystem !== 'function') return
    void window.workbench.openPathInSystem({
      folderPath: activeAsset.source.workspacePath,
      relativePath: activeAsset.source.relativePath,
    })
  }

  // Board 2D pan & wheel zoom
  const effectiveBoardScale = boardZoom !== null ? clampBoardScale(boardZoom) : boardFitScale
  const zoomPercentText =
    canvasState.viewMode === 'focus'
      ? `${focusEffectivePercent}%`
      : `${Math.round(effectiveBoardScale * 100)}%`

  const handleBoardWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
    const nextScale = clampBoardScale(effectiveBoardScale * factor)
    if (Math.abs(nextScale - effectiveBoardScale) < 0.001) return
    const rect = event.currentTarget.getBoundingClientRect()
    const cursorX = event.clientX - (rect.left + 24)
    const cursorY = event.clientY - (rect.top + 60)
    const ratio = nextScale / effectiveBoardScale
    setBoardPan((prev) => ({
      x: cursorX - (cursorX - prev.x) * ratio,
      y: cursorY - (cursorY - prev.y) * ratio,
    }))
    setBoardZoom(nextScale)
  }

  const handleBoardPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return
    if ((event.target as HTMLElement).closest('button, a, input, aside, [role="toolbar"], [role="menu"]')) return
    event.currentTarget.setPointerCapture(event.pointerId)
    boardDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: boardPan.x,
      baseY: boardPan.y,
      moved: false,
    }
    setBoardDragging(true)
  }

  const handleBoardPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = boardDragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (Math.hypot(dx, dy) > 4) active.moved = true
    setBoardPan({ x: active.baseX + dx, y: active.baseY + dy })
  }

  const handleBoardPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = boardDragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    const clickedBlank = !active.moved && event.button === 0
    boardDragRef.current = null
    setBoardDragging(false)
    if (clickedBlank && canvasState.selectedKeys.length > 0) {
      handleClearSelection()
    }
  }

  // Spatial arrow-key navigation across 2D asset board (`spatial-navigation` guide)
  const handleBoardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return
    const target = event.nativeEvent.composedPath()[0]
    if (!(target instanceof HTMLElement) || !target.matches('[data-hbs-canvas-card]')) return

    if (event.key === 'Enter') {
      const key = target.getAttribute('data-hbs-canvas-card')
      const found = allAssets.find((a) => a.key === key)
      if (found) {
        event.preventDefault()
        handleEnterFocus(found)
      }
      return
    }

    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    const container = boardContentRef.current
    if (!container) return
    const candidate = findSpatialFocusCandidate(
      container,
      target,
      event.key as SpatialArrowKey,
      '[data-hbs-canvas-card]',
    )
    if (!candidate) return
    event.preventDefault()
    const nextKey = candidate.getAttribute('data-hbs-canvas-card')
    if (nextKey) {
      const found = allAssets.find((a) => a.key === nextKey)
      if (found && !canvasState.multiSelect) {
        handleSelectCard(found)
      } else if (found) {
        // In multi-select mode, moving focus updates roving tab stop without toggling checkmarks until Space/Click
        ensureImageCanvasSessionScope(sessionId, found.key)
      }
    }
    candidate.focus({ preventScroll: true })
    const viewport = boardViewportRef.current
    if (viewport) {
      const vpRect = viewport.getBoundingClientRect()
      const cardRect = candidate.getBoundingClientRect()
      if (vpRect.width > 0 && vpRect.height > 0 && (cardRect.width > 0 || cardRect.height > 0)) {
        let dx = 0
        let dy = 0
        if (cardRect.left < vpRect.left + 24) dx = vpRect.left + 24 - cardRect.left
        else if (cardRect.right > vpRect.right - 24) dx = vpRect.right - 24 - cardRect.right
        if (cardRect.top < vpRect.top + 56) dy = vpRect.top + 56 - cardRect.top
        else if (cardRect.bottom > vpRect.bottom - 72) dy = vpRect.bottom - 72 - cardRect.bottom
        if (dx !== 0 || dy !== 0) {
          setBoardPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }))
        }
      }
    }
  }

  const activeZoomSetting = canvasState.viewMode === 'focus' ? focusZoom : boardZoom
  const applyZoomPreset = (preset: number | null) => {
    setZoomMenuOpen(false)
    if (canvasState.viewMode === 'focus') {
      setFocusZoom(preset)
    } else {
      setBoardZoom(preset)
      if (preset === null) setBoardPan({ x: 0, y: 0 })
    }
  }

  const isFocusMode = canvasState.viewMode === 'focus' && activeAsset !== null

  return (
    <div
      className="hbs-img-canvas-surface"
      data-hbs-image-canvas=""
      data-view-mode={isFocusMode ? 'focus' : 'board'}
      data-expanded={expanded ? 'true' : undefined}
    >
      {/* Top-Left Navigation Floating Island (Q3c + Codex view switcher) */}
      <div
        ref={navIslandRef}
        role="toolbar"
        aria-label={uiText('画布视图切换')}
        className="hbs-img-canvas-island hbs-img-canvas-island--nav"
        {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
      >
        <span className="hbs-img-canvas-brand">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="13.5" cy="6.5" r=".5" fill="currentColor" />
            <circle cx="17.5" cy="10.5" r=".5" fill="currentColor" />
            <circle cx="8.5" cy="7.5" r=".5" fill="currentColor" />
            <circle cx="6.5" cy="12.5" r=".5" fill="currentColor" />
            <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2Z" />
          </svg>
          <span>{uiText('图像')}</span>
          {allAssets.length > 0 && (
            <span className="hbs-img-canvas-count" aria-hidden="true">{allAssets.length}</span>
          )}
        </span>

        {allAssets.length > 0 && (
          <>
            <span role="separator" aria-orientation="vertical" className="hbs-img-canvas-sep" />
            <div role="group" aria-label={uiText('视图模式')} className="hbs-img-canvas-seg">
              <button
                type="button"
                className="hbs-img-canvas-seg__btn"
                aria-pressed={isFocusMode}
                aria-label={uiText('单图聚焦视图')}
                data-hbs-tooltip={uiText('单图聚焦视图')}
                onClick={() => setImageCanvasViewMode('focus')}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="4" y="4" width="16" height="16" rx="3" />
                </svg>
                {!isFocusMode && <span>{uiText('单图')}</span>}
              </button>
              <button
                type="button"
                className="hbs-img-canvas-seg__btn"
                aria-pressed={!isFocusMode}
                aria-label={uiText('画布视图')}
                data-hbs-tooltip={uiText('全部图像画布')}
                onClick={() => setImageCanvasViewMode('board')}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="7" height="7" rx="1.5" />
                  <rect x="14" y="3" width="7" height="7" rx="1.5" />
                  <rect x="3" y="14" width="7" height="7" rx="1.5" />
                  <rect x="14" y="14" width="7" height="7" rx="1.5" />
                </svg>
                {isFocusMode && <span>{uiText('画布')}</span>}
              </button>
            </div>
          </>
        )}
      </div>

      {/* Top-Right View & Actions Floating Island */}
      {allAssets.length > 0 && (
        <div
          ref={viewIslandRef}
          role="toolbar"
          aria-label={uiText('画布视图控制')}
          className="hbs-img-canvas-island hbs-img-canvas-island--view"
          {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
        >
          {isFocusMode && (
            <>
              <div role="group" aria-label={uiText('画布底色')} className="hbs-img-canvas-seg">
                {([
                  ['checker', '棋盘'],
                  ['light', '浅'],
                  ['dark', '深'],
                ] as const satisfies readonly (readonly [ImageCanvasBackdropTone, string])[]).map(([tone, label]) => {
                  const effectiveTone =
                    canvasState.backdropTone === 'auto'
                      ? activeAsset?.transparentHint
                        ? 'checker'
                        : 'light'
                      : canvasState.backdropTone
                  return (
                    <button
                      key={tone}
                      type="button"
                      className="hbs-img-canvas-seg__btn hbs-img-canvas-seg__btn--compact"
                      aria-pressed={effectiveTone === tone}
                      onClick={() => setImageCanvasBackdropTone(tone)}
                    >
                      {uiText(label)}
                    </button>
                  )
                })}
              </div>
              <span role="separator" aria-orientation="vertical" className="hbs-img-canvas-sep" />
            </>
          )}

          <div className="hbs-img-canvas-menu-anchor">
            <button
              id={zoomTriggerId}
              type="button"
              className="hbs-img-canvas-btn hbs-img-canvas-btn--tabular"
              aria-haspopup="menu"
              aria-expanded={zoomMenuOpen}
              aria-label={uiText('缩放比例')}
              onClick={() => setZoomMenuOpen((prev) => !prev)}
            >
              <span>{zoomPercentText}</span>
              <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            {zoomMenuOpen && (
              <div
                ref={zoomMenuRef}
                role="menu"
                aria-labelledby={zoomTriggerId}
                className="hbs-img-canvas-popup hbs-img-canvas-popup--down"
              >
                {ZOOM_PRESETS.map(([val, label]) => {
                  const checked = activeZoomSetting === val
                  return (
                    <button
                      key={label}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      className="hbs-img-canvas-popup__item"
                      onClick={() => applyZoomPreset(val)}
                    >
                      <span className="hbs-img-canvas-popup__check" aria-hidden="true">
                        {checked ? '✓' : ''}
                      </span>
                      <span>{uiText(label)}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {!isFocusMode && (boardZoom !== null || boardPan.x !== 0 || boardPan.y !== 0) && (
            <button
              type="button"
              className="hbs-img-canvas-btn"
              data-hbs-tooltip={uiText('重置视图')}
              onClick={() => {
                setBoardZoom(null)
                setBoardPan({ x: 0, y: 0 })
              }}
            >
              {uiText('居中')}
            </button>
          )}

          {isFocusMode && activeAsset?.source && (
            <>
              {typeof window.workbench?.openPathInSystem === 'function' && (
                <button
                  type="button"
                  className="hbs-img-canvas-btn"
                  data-hbs-tooltip={uiText('用系统默认应用打开')}
                  aria-label={uiText('外部打开')}
                  onClick={handleOpenExternal}
                >
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                    <polyline points="15 3 21 3 21 9" />
                    <line x1="10" y1="14" x2="21" y2="3" />
                  </svg>
                  <span>{uiText('打开')}</span>
                </button>
              )}
              <button
                type="button"
                className="hbs-img-canvas-btn hbs-img-canvas-btn--icon"
                data-hbs-tooltip={uiText('另存为')}
                aria-label={uiText('另存为')}
                onClick={handleSaveActive}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </>
          )}
        </div>
      )}

      {/* Main Stage: Empty State, Focus View, or 2D Pannable Batch Board */}
      {allAssets.length === 0 && runningCalls.length === 0 ? (
        <div className="hbs-img-canvas-empty">
          <div className="hbs-img-canvas-empty__icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="3" />
              <circle cx="9" cy="9" r="2" />
              <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
            </svg>
          </div>
          <div className="hbs-img-canvas-empty__title">{uiText('当前会话暂无生成图像')}</div>
          <div className="hbs-img-canvas-empty__desc">
            {uiText('在对话中生成或编辑图片后，所有批次结果都会自动汇总到这里，支持跨轮横向比稿、多选引用与单图精修。')}
          </div>
        </div>
      ) : isFocusMode && activeAsset ? (
        <WorkbenchImageFocusEditor
          asset={activeAsset}
          previewUrl={visible ? previews[activeAsset.key] : undefined}
          sessionId={sessionId}
          backdropTone={canvasState.backdropTone}
          zoomOverride={focusZoom}
          onZoomChange={setFocusZoom}
          onEffectivePercentChange={setFocusEffectivePercent}
          initialToolRequest={focusToolRequest}
        />
      ) : (
        <div
          ref={boardViewportRef}
          className="hbs-img-canvas-board"
          onWheel={handleBoardWheel}
          onPointerDown={handleBoardPointerDown}
          onPointerMove={handleBoardPointerMove}
          onPointerUp={handleBoardPointerUp}
          onPointerCancel={handleBoardPointerUp}
          style={{ cursor: boardDragging ? 'grabbing' : 'grab' }}
        >
          <div
            ref={boardContentRef}
            role="listbox"
            aria-label={uiText('会话生成图像画板')}
            aria-multiselectable={canvasState.multiSelect ? 'true' : undefined}
            className="hbs-img-canvas-board__plane"
            onKeyDown={handleBoardKeyDown}
            style={{
              transform: `translate3d(${boardPan.x}px, ${boardPan.y}px, 0) scale(${effectiveBoardScale})`,
            }}
          >
            {batches.map((batch) => (
              <div key={batch.id} className="hbs-img-canvas-batch">
                {batch.label && (
                  <div className="hbs-img-canvas-batch__time" aria-hidden="true">
                    {batch.label}
                  </div>
                )}
                <div className="hbs-img-canvas-batch__row">
                  {batch.items.map((asset) => {
                    const isSelected = canvasState.selectedKeys.includes(asset.key)
                    const isFocused = activeAsset?.key === asset.key
                    const ratio = naturalRatios[asset.key] ?? asset.aspectRatioHint
                    const cardWidth = Math.max(132, Math.min(440, Math.round(BOARD_CARD_HEIGHT * ratio)))
                    const url = visible ? previews[asset.key] : undefined
                    return (
                      <button
                        key={asset.key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        tabIndex={isFocused ? 0 : -1}
                        data-hbs-canvas-card={asset.key}
                        data-selected={isSelected ? 'true' : undefined}
                        aria-label={asset.title}
                        title={`${asset.title}（双击进入单图精修）`}
                        className={`hbs-img-canvas-card${asset.transparentHint ? ' hbs-img-canvas-card--checker' : ''}`}
                        style={{ width: `${cardWidth}px`, height: `${BOARD_CARD_HEIGHT}px` }}
                        onMouseDown={focusOnPointerDownWithoutScroll}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleSelectCard(asset)
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation()
                          handleEnterFocus(asset)
                        }}
                        onContextMenu={(e) => handleContextMenu(asset, e)}
                        onKeyDown={(e) => handleContextMenu(asset, e)}
                      >
                        {url ? (
                          <img
                            crossOrigin={historyImageCrossOrigin(url)}
                            src={url}
                            alt={asset.title}
                            width={cardWidth}
                            height={BOARD_CARD_HEIGHT}
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                            className="hbs-img-canvas-card__img"
                            onLoad={(event) => {
                              const img = event.currentTarget
                              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                                const nextR = Math.min(2.4, Math.max(0.5, img.naturalWidth / img.naturalHeight))
                                setNaturalRatios((prev) =>
                                  prev[asset.key] === nextR ? prev : { ...prev, [asset.key]: nextR },
                                )
                              }
                            }}
                          />
                        ) : (
                          <span className="hbs-img-canvas-card__placeholder">{asset.title}</span>
                        )}

                        {(canvasState.multiSelect || canvasState.selectedKeys.length > 1) && isSelected && (
                          <span className="hbs-img-canvas-card__check" aria-hidden="true">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}

            {runningCalls.length > 0 && (
              <div className="hbs-img-canvas-batch">
                <div className="hbs-img-canvas-batch__row">
                  <LiveRunningCanvasTile sessionId={sessionId} callId={runningCalls[runningCalls.length - 1]!.id} />
                </div>
              </div>
            )}
          </div>

          {/* Bottom-Center Floating Tool Island (Board View: Comment, Multi-Select, Focus Edit) */}
          <div className="hbs-img-canvas-dock-wrap">
            <div
              ref={boardToolsRef}
              role="toolbar"
              aria-label={uiText('画板操作')}
              className="hbs-img-canvas-island hbs-img-canvas-island--tools"
              {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
            >
              <button
                type="button"
                className="hbs-img-canvas-btn"
                aria-disabled={!activeAsset ? 'true' : undefined}
                onClick={() => {
                  if (activeAsset) handleEnterFocus(activeAsset, '评论')
                }}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v8M8 12h8" />
                </svg>
                <span>{uiText('评论')}</span>
              </button>

              <button
                type="button"
                className="hbs-img-canvas-btn"
                aria-pressed={canvasState.multiSelect}
                onClick={handleToggleMultiSelect}
              >
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 9V5a1 1 0 0 1 1-1h4" />
                  <path d="M15 4h4a1 1 0 0 1 1 1v4" />
                  <path d="M20 15v4a1 1 0 0 1-1 1h-4" />
                  <path d="M9 20H5a1 1 0 0 1-1-1v-4" />
                  <polyline points="9 12 11 14 15 10" />
                </svg>
                <span>{uiText('多选')}</span>
                {canvasState.selectedKeys.length > 1 && (
                  <span className="hbs-img-canvas-count" aria-hidden="true">
                    {canvasState.selectedKeys.length}
                  </span>
                )}
              </button>

              {activeAsset && (
                <button
                  type="button"
                  className="hbs-img-canvas-btn"
                  onClick={() => handleEnterFocus(activeAsset)}
                >
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                  </svg>
                  <span>{uiText('精修')}</span>
                </button>
              )}

              {canvasState.selectedKeys.length > 1 && (
                <>
                  <span role="separator" aria-orientation="vertical" className="hbs-img-canvas-sep" />
                  <button
                    type="button"
                    className="hbs-img-canvas-btn"
                    onClick={handleClearSelection}
                  >
                    {uiText('清空已选')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen 3-State Floating PiP Mini-Chat (Codex Screenshots 3, 5, 6, 7, 8) */}
      {expanded && composerOptions && (
        <ImageCanvasPipChat
          sessionId={sessionId}
          sessionTitle={sessionTitle}
          selectedCount={canvasState.selectedKeys.length}
          isGenerating={isGenerating}
          pipMode={canvasState.pipMode}
          composerOptions={composerOptions}
        />
      )}
    </div>
  )
}
