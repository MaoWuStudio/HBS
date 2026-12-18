// SPDX-License-Identifier: MPL-2.0
import { Box, Camera, Library, Columns2, GalleryHorizontal, MapPin, Play, Scan, Scissors } from 'lucide-react'
import { useI18n } from '@/i18n/I18nProvider'
import { captureDeliveryFrame, mediaTime, openDeliverySide, playDelivery, seekDelivery, useDeliveryPlayback, type DeliveryIdentity } from './deliveryPlayback'
import { LightboxTimeline } from './MediaTimeline'
import { MediaComparison, type ComparisonSource } from './MediaComparison'
import { FrameReview, VideoFrameMark, type FrozenFrame, type VideoReview } from './FrameReview'
import { previewThumbnail } from './previewThumbnail'
import { historyImageCrossOrigin } from './historyImageReadback'
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatStoredAttachmentPreview } from '@shared/workspace/chatStoredAttachmentPreview'
import type { ChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { ownsDialogKey, useNativeDialog } from '@/components/ui/useNativeDialog'
import {
  formatBytes,
  formatMediaDuration,
  resolveInlinePreviewSource,
} from '@/features/files/components/fileViewerFormatting'
import { MinimalMediaPlayerBar } from '@/features/files/components/MinimalMediaPlayerBar'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  loadCachedWorkspaceImagePreview,
  recordWorkspaceImageDimensions,
} from './workspaceImagePreviewCache'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { focusOnPointerDownWithoutScroll, revealElementWithinScroller } from '@/lib/localScrollAlignment'
import { useWorkbenchStore } from '@/store'
import { fullImageBox, type ImageAnnotationTool } from './imageAnnotationOps'
import type { PrototypeComposerDraft } from '../composer/prototypeComposerDraft'
import type { ImageEditRecord, ImageEditorSaveResult, ImageEditorSession } from '../composer/prototypeComposerImageEditor'
import {
  installToolbarRovingFallback,
  type WorkbenchLightboxStageEditorHeaderState,
} from './WorkbenchLightboxImageStageEditor'
import './WorkbenchMediaLightbox.css'

const LazyStageEditor = lazy(() =>
  import('./WorkbenchLightboxImageStageEditor').then((module) => ({
    default: module.WorkbenchLightboxImageStageEditor,
  })),
)

export interface WorkbenchMediaLightboxEditorBridge {
  readonly draft?: PrototypeComposerDraft
  readonly enablePins?: boolean
  readonly getSession: (attachmentId: string, initialTool?: ImageAnnotationTool) => ImageEditorSession | null
  readonly saveSession?: (result: ImageEditorSaveResult) => ImageEditRecord | null | undefined
  readonly commitSession: (attachmentId: string, record: ImageEditRecord | null) => void
}

export interface WorkbenchMediaTimeRangeQuote {
  readonly startSec: number
  readonly endSec?: number
  readonly label?: string
}

export interface WorkbenchMediaLightboxItem {
  readonly id: string
  readonly kind: 'image' | 'video' | 'audio' | 'scene'
  readonly renderScene?: (onThumbnail: (url: string) => void) => ReactNode
  readonly reviewFrame?: VideoReview
  readonly onCaptureFrame?: (png: string, seconds: number) => void
  readonly renderMediaEditor?: (props: {
    identity: DeliveryIdentity
    url: string
    duration: number
    clip?: { startSec: number; endSec: number }
    close: () => void
    dismissGallery: () => void
  }) => ReactNode
  readonly name: string
  readonly src?: string
  readonly imageRevision?: string
  readonly posterUrl?: string
  readonly durationSec?: number
  readonly markers?: readonly { readonly timeSec: number; readonly label: string }[]
  readonly storedSource?: ChatAttachmentPreviewSource
  readonly mimeType?: string
  readonly byteLength?: number
  readonly annotated?: boolean
  readonly workspaceSource?: ChatAttachmentSource
  readonly resolveBytes?: () => Promise<{ readonly base64: string; readonly mimeType: string } | null>
  readonly onAnnotate?: (tool?: ImageAnnotationTool) => void
  readonly onRemove?: () => void
  readonly delivery?: DeliveryIdentity
  readonly loadDelivery?: () => Promise<{ url: string; identity: DeliveryIdentity } | null>
  readonly validateDelivery?: (id: DeliveryIdentity) => Promise<boolean>
  readonly openStoredSide?: () => void
  readonly onQuoteToComposer?: (timeRange?: WorkbenchMediaTimeRangeQuote, identity?: DeliveryIdentity) => void
  readonly onOpenInCanvas?: () => void
  readonly onPreviewError?: (() => void) | undefined
}

export interface WorkbenchMediaLightboxProps {
  readonly items: readonly WorkbenchMediaLightboxItem[]
  readonly sessionItems?: () => readonly WorkbenchMediaLightboxItem[]
  readonly initialIndex?: number
  readonly screenLabel?: string
  readonly overlayZIndex?: number
  readonly editorBridge?: WorkbenchMediaLightboxEditorBridge
  readonly autoEnterEdit?: boolean
  readonly initialEditTool?: ImageAnnotationTool
  readonly closeOnSave?: boolean
  readonly hideOpenInWorkbench?: boolean
  readonly onActiveItemChange?: (item: WorkbenchMediaLightboxItem, index: number) => void
  readonly onClose: () => void
}

const MIN_SCALE = 0.1
const MAX_SCALE = 5
const MEDIA_BAR_IDLE_MS = 2200

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

function parseDataUrlBase64(url: string): { base64: string; mimeType: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/su.exec(url)
  if (!match?.[1] || !match[2]) return null
  return { mimeType: match[1], base64: match[2] }
}

function decodeBase64ImageElement(base64: string, mimeType: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Failed to decode image bytes'))
    img.src = `data:${mimeType || 'image/png'};base64,${base64}`
  })
}

function LightboxRailThumb({
  entry,
  itemIndex,
  thumbSrc,
  railRef,
  onResolveThumb,
}: {
  entry: WorkbenchMediaLightboxItem
  itemIndex: number
  thumbSrc?: string
  railRef: React.RefObject<HTMLDivElement | null>
  onResolveThumb: (id: string, url: string) => void
}) {
  const holderRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (entry.loadDelivery || thumbSrc || entry.kind !== 'image' || !entry.workspaceSource) return
    const ws = entry.workspaceSource
    const cacheKey = buildWorkspaceImageCacheKey(ws.workspacePath, ws.relativePath)
    const cached = getCachedWorkspaceImagePreview(cacheKey)
    if (cached?.src) {
      onResolveThumb(entry.id, cached.src)
      return
    }
    let cancelled = false
    const load = () => {
      void loadCachedWorkspaceImagePreview({
        workspacePath: ws.workspacePath,
        relativePath: ws.relativePath,

      }).then((preview) => {
        if (!cancelled && preview?.src) {
          onResolveThumb(entry.id, preview.src)
        }
      }).catch(() => { /* Keep fallback index badge if thumbnail fails. */ })
    }
    const holder = holderRef.current
    if (!holder || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          observer.disconnect()
          load()
        }
      },
      { root: railRef.current, rootMargin: '120px' },
    )
    observer.observe(holder)
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [entry.id, entry.kind, entry.workspaceSource, onResolveThumb, railRef, thumbSrc])

  if (thumbSrc) {
    return (
      <img
        crossOrigin={historyImageCrossOrigin(thumbSrc)}
        src={thumbSrc}
        alt=""
        className="hbs-media-lightbox__rail-thumb"
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => entry.onPreviewError?.()}
      />
    )
  }

  return (
    <span ref={holderRef} className="hbs-media-lightbox__rail-fallback" aria-hidden="true">
      {entry.kind === 'scene' ? <Box size={18} /> : entry.kind === 'video' ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      ) : entry.kind === 'audio' ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 18V5l12-2v13" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="18" cy="16" r="3" />
        </svg>
      ) : itemIndex + 1}
    </span>
  )
}

export function WorkbenchMediaLightbox({
  items: initialItems,
  sessionItems,
  initialIndex = 0,
  screenLabel,
  overlayZIndex,
  editorBridge,
  autoEnterEdit = false,
  initialEditTool,
  closeOnSave = false,
  hideOpenInWorkbench = false,
  onActiveItemChange,
  onClose,
}: WorkbenchMediaLightboxProps) {
  const uiText = usePrototypeText()
  const { locale, runtimeLocale } = useI18n()
  const editLabel = (runtimeLocale ?? locale).startsWith('zh') ? '编辑副本' : 'Edit a copy'
  const [frozen, setFrozen] = useState<FrozenFrame>()
  const regionLabel = (runtimeLocale ?? locale).startsWith('zh') ? '框选画面并批注' : 'Annotate a region'
  const [editingMedia, setEditingMedia] = useState(false)
  const uiTextRef = useRef(uiText)
  uiTextRef.current = uiText
  const addToast = useWorkbenchStore((state) => state.addToast)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const railClickIndexRef = useRef<number | null>(null)
  const previewImgRef = useRef<HTMLImageElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const dockShellRef = useRef<HTMLDivElement>(null)
  const previewDockRef = useRef<HTMLDivElement>(null)
  const gripRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const [sessionList, setSessionList] = useState<readonly WorkbenchMediaLightboxItem[]>()
  const [pin, setPin] = useState<ComparisonSource & { identity?: DeliveryIdentity }>()
  const baseline = pin?.item.id
  const [pair,setPair] = useState<[ComparisonSource, ComparisonSource]>()
  const comparisonTime = useRef(0)
  const [alternate, setAlternate] = useState<string>()
  const items = sessionList ?? initialItems
  const [index, setIndex] = useState(() => Math.max(0, Math.min(initialIndex, Math.max(0, items.length - 1))))
  useEffect(() => {
    if (items.length === 0) {
      onCloseRef.current()
      return
    }
    setIndex((current) => Math.max(0, Math.min(current, items.length - 1)))
  }, [items.length])

  const activeItem = items[Math.max(0, Math.min(index, items.length - 1))]
  const currentId = useRef(activeItem?.id)
  currentId.current = activeItem?.id
  const [quoteStartSec, setQuoteStartSec] = useState<number | null>(null)
  const [quoteEndSec, setQuoteEndSec] = useState<number | null>(null)
  useEffect(() => {
    setQuoteStartSec(null)
    setQuoteEndSec(null)
  }, [activeItem?.id])

  const [editingState, setEditingState] = useState<{
    itemId: string
    tool?: ImageAnnotationTool
    pinNumber?: number
    nonce: number
  } | null>(() => {
    const first = items[Math.max(0, Math.min(initialIndex, Math.max(0, items.length - 1)))]
    if ((autoEnterEdit || initialEditTool !== undefined) && first) {
      return {
        itemId: first.id,
        tool: initialEditTool,
        nonce: 1,
      }
    }
    return null
  })
  const [editorHeader, setEditorHeader] = useState<WorkbenchLightboxStageEditorHeaderState | null>(null)
  const [readyEditKey, setReadyEditKey] = useState<string | null>(null)
  const editingStateRef = useRef(editingState)
  editingStateRef.current = editingState
  useEffect(() => {
    if (!editingState) {
      setEditorHeader(null)
      setReadyEditKey(null)
    }
  }, [editingState])

  // Warm-preload the stage editor chunk when viewing an editable image so entering edit never flashes Suspense
  useEffect(() => {
    if (activeItem?.kind === 'image' && (editorBridge || activeItem.onAnnotate)) {
      void import('./WorkbenchLightboxImageStageEditor')
    }
  }, [activeItem?.kind, activeItem?.onAnnotate, editorBridge])

  // Floating dock position & accessibility state (`drag` guide)
  const [dockPos, setDockPos] = useState<{ left: number; top: number } | null>(null)
  const [dockDragging, setDockDragging] = useState(false)
  const [srAnnouncement, setSrAnnouncement] = useState('')
  const dockDragRef = useRef<{
    pointerId: number
    offsetX: number
    offsetY: number
    startX: number
    startY: number
    moved: boolean
  } | null>(null)

  const clampDockPosition = useCallback((left: number, top: number) => {
    const shell = dockShellRef.current
    const w = shell?.offsetWidth || 320
    const h = shell?.offsetHeight || 52
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    return {
      left: Math.max(8, Math.min(left, Math.max(8, vw - w - 8))),
      top: Math.max(56, Math.min(top, Math.max(56, vh - h - 8))),
    }
  }, [])

  const hasFreeDock = dockPos !== null
  useEffect(() => {
    if (!hasFreeDock) return
    const reclamp = () => {
      setDockPos((cur) => {
        if (!cur) return null
        const next = clampDockPosition(cur.left, cur.top)
        return next.left === cur.left && next.top === cur.top ? cur : next
      })
    }
    reclamp()
    window.addEventListener('resize', reclamp)
    return () => window.removeEventListener('resize', reclamp)
  }, [clampDockPosition, editingState, hasFreeDock])

  const handleGripPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const shell = dockShellRef.current
    if (!shell) return
    const rect = shell.getBoundingClientRect()
    dockDragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
  }

  const handleGripPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dockDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return
    drag.moved = true
    setDockDragging(true)
    setDockPos(clampDockPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY))
  }

  const handleGripPointerEnd = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dockDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const wasMoved = drag.moved
    dockDragRef.current = null
    setDockDragging(false)
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch { /* ignore */ }
    if (wasMoved) {
      setSrAnnouncement(uiText('工具栏已移动'))
    }
  }

  const handleGripClick = () => {
    if (dockPos) {
      setDockPos(null)
      setSrAnnouncement(uiText('工具栏已归位'))
    }
  }

  const handleGripKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = 16
    const delta =
      event.key === 'ArrowLeft' ? [-step, 0]
        : event.key === 'ArrowRight' ? [step, 0]
          : event.key === 'ArrowUp' ? [0, -step]
            : event.key === 'ArrowDown' ? [0, step]
              : null
    if (!delta) return
    event.preventDefault()
    event.stopPropagation()
    const shell = dockShellRef.current
    if (!shell) return
    const rect = shell.getBoundingClientRect()
    const baseLeft = dockPos ? dockPos.left : rect.left
    const baseTop = dockPos ? dockPos.top : rect.top
    setDockPos(clampDockPosition(baseLeft + delta[0]!, baseTop + delta[1]!))
    setSrAnnouncement(uiText('工具栏已移动'))
  }

  const renderDockGrip = () => (
    <button
      ref={gripRef}
      type="button"
      className="hbs-media-dock__grip"
      data-dragging={dockDragging ? '1' : undefined}
      aria-label={uiText('拖动工具栏（方向键移动，单击归位）')}
      data-hbs-tooltip={uiText('拖动工具栏（方向键移动，单击归位）')}
      onPointerDown={handleGripPointerDown}
      onPointerMove={handleGripPointerMove}
      onPointerUp={handleGripPointerEnd}
      onPointerCancel={handleGripPointerEnd}
      onClick={handleGripClick}
      onKeyDown={handleGripKeyDown}
    >
      <svg aria-hidden="true" width="12" height="14" viewBox="0 0 12 14" fill="currentColor">
        <circle cx="3.5" cy="3" r="1.15" />
        <circle cx="8.5" cy="3" r="1.15" />
        <circle cx="3.5" cy="7" r="1.15" />
        <circle cx="8.5" cy="7" r="1.15" />
        <circle cx="3.5" cy="11" r="1.15" />
        <circle cx="8.5" cy="11" r="1.15" />
      </svg>
    </button>
  )

  const [stageBounds, setStageBounds] = useState({ width: 960, height: 640 })
  const [naturalSize, setNaturalSize] = useState<{ key: string; width: number; height: number } | null>(null)
  const [zoomMode, setZoomMode] = useState<'fit' | number>('fit')
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [storedMedia, setStoredMedia] = useState<{ key: string; identity?: DeliveryIdentity; url?: string; byteLength?: number; error?: string } | null>(null)
  const [storedThumbs, setStoredThumbs] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [mediaMeta, setMediaMeta] = useState<{ key: string; width?: number; height?: number; duration?: number } | null>(null)
  const [playbackError, setPlaybackError] = useState<{ key: string; message: string } | null>(null)
  const [lightboxMediaEl, setLightboxMediaEl] = useState<HTMLMediaElement | null>(null)
  const [mediaBarAwake, setMediaBarAwake] = useState(true)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const lightboxMediaElRef = useRef<HTMLMediaElement | null>(null)
  const mediaBarIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastMediaBarWakeAtRef = useRef(0)
  const workspaceMediaCacheRef = useRef<Map<string, { url: string; byteLength?: number }>>(new Map())
  const onActiveItemChangeRef = useRef(onActiveItemChange)
  onActiveItemChangeRef.current = onActiveItemChange

  const bindLightboxMediaEl = useCallback((el: HTMLMediaElement | null) => {
    lightboxMediaElRef.current = el
    setLightboxMediaEl(el)
  }, [])

  const registerRailThumb = useCallback((id: string, url: string) => {
    setStoredThumbs((prev) => (prev[id] === url ? prev : { ...prev, [id]: url }))
  }, [])

  const wakeMediaBar = useCallback(() => {
    const now = Date.now()
    if (mediaBarIdleTimerRef.current && now - lastMediaBarWakeAtRef.current < 200) {
      return
    }
    lastMediaBarWakeAtRef.current = now
    setMediaBarAwake(true)
    if (mediaBarIdleTimerRef.current) clearTimeout(mediaBarIdleTimerRef.current)
    mediaBarIdleTimerRef.current = setTimeout(() => {
      mediaBarIdleTimerRef.current = null
      setMediaBarAwake(false)
    }, MEDIA_BAR_IDLE_MS)
  }, [])

  useEffect(() => () => {
    if (mediaBarIdleTimerRef.current) clearTimeout(mediaBarIdleTimerRef.current)
  }, [])

  useEffect(() => {
    if (!activeItem) return
    if (activeItem.workspaceSource && activeItem.src && (activeItem.kind === 'video' || activeItem.kind === 'audio')) {
      const memKey = `${activeItem.workspaceSource.workspacePath}\n${activeItem.workspaceSource.relativePath}`
      if (!workspaceMediaCacheRef.current.has(memKey)) {
        workspaceMediaCacheRef.current.set(memKey, {
          url: activeItem.src,
          ...(activeItem.byteLength !== undefined ? { byteLength: activeItem.byteLength } : {}),
        })
      }
    }
    onActiveItemChangeRef.current?.(activeItem, Math.max(0, Math.min(index, items.length - 1)))
  }, [activeItem, index, items.length])

  // Pre-warm immediate ±1 adjacent workspace images in Lightbox so arrow flipping never flashes blank.
  useEffect(() => {
    if (items.length <= 1) return
    const len = items.length
    const candidates = [items[(index + 1) % len], items[(index - 1 + len) % len]]
    for (const candidate of candidates) {
      if (!candidate || candidate.id === activeItem?.id || candidate.loadDelivery || candidate.kind !== 'image' || candidate.src || !candidate.workspaceSource) {
        continue
      }
      void loadCachedWorkspaceImagePreview({
        workspacePath: candidate.workspaceSource.workspacePath,
        relativePath: candidate.workspaceSource.relativePath,

      }).catch(() => { /* Best-effort pre-warm */ })
    }
  }, [activeItem?.id, index, items])

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(stageRef.current && document.fullscreenElement === stageRef.current))
    }
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [])

  const toggleVideoFullscreen = useCallback(async () => {
    const stage = stageRef.current
    if (!stage) return
    wakeMediaBar()
    try {
      if (document.fullscreenElement === stage) await document.exitFullscreen()
      else await stage.requestFullscreen()
    } catch (error) {
      addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [addToast, wakeMediaBar])

  const dragSessionRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)
  const backdropPressRef = useRef(false)

  useNativeSurfaceOverlay(true, () => (dialogRef.current ? [dialogRef.current] : []))

  useEffect(() => {
    setZoomMode('fit')
    setPan({ x: 0, y: 0 })
    setPlaybackError(null)
  }, [activeItem?.id])

  useEffect(() => {
    if (!editingState) {
      return installToolbarRovingFallback(previewDockRef.current)
    }
    return undefined
  }, [editingState, activeItem?.id])

  const storedKey = useMemo(
    () => (activeItem?.storedSource
      ? JSON.stringify([activeItem.id, activeItem.storedSource])
      : activeItem?.workspaceSource
        ? JSON.stringify([activeItem.id, activeItem.workspaceSource.workspacePath, activeItem.workspaceSource.relativePath])
        : ''),
    [activeItem?.id, activeItem?.storedSource, activeItem?.workspaceSource],
  )

  const deliveryLoader = useRef(activeItem?.loadDelivery)
  deliveryLoader.current = activeItem?.loadDelivery
  const deliveryKind = activeItem?.kind, deliveryId = activeItem?.id
  const ordinaryItem = activeItem?.loadDelivery ? undefined : activeItem
  useEffect(() => {
    const activeItem = ordinaryItem
    if (deliveryLoader.current) {
      let live = true
      const fail = () => {
        if (live) setStoredMedia({ key: storedKey, error: uiTextRef.current('预览已失效。请重新打开文件核对当前版本。') })
      }
      void deliveryLoader.current().then(result => {
        if (!result) fail()
        else if (live) {
          setStoredMedia({ key: storedKey, url: result.url, identity: result.identity })
          if (result.identity.source && result.url && deliveryKind === 'image') registerRailThumb(deliveryId, result.url)
        }
      }, fail)
      return () => { live = false }
    }
    if (!activeItem || activeItem.src || activeItem.kind === 'scene') return
    if (activeItem.storedSource) {
      const load = window.workbench?.readChatStoredAttachmentPreview
      if (!load) {
        setStoredMedia({ key: storedKey, error: uiTextRef.current('当前环境暂不支持读取该媒体预览。') })
        return
      }
      let active = true
      setStoredMedia(null)
      void load(activeItem.storedSource).then(
        (preview: ChatStoredAttachmentPreview) => {
          if (!active) return
          if (
            (preview.kind === 'image' || preview.kind === 'video' || preview.kind === 'audio')
            && parseWorkbenchMediaUrl(preview.url)
          ) {
            setStoredMedia({ key: storedKey, url: preview.url })
            if (preview.kind === 'image') {
              setStoredThumbs((prev) => (prev[activeItem.id] === preview.url ? prev : { ...prev, [activeItem.id]: preview.url }))
            }
          } else {
            setStoredMedia({ key: storedKey, error: uiTextRef.current('此附件暂不支持内联媒体预览，可另存为后用系统应用查看。') })
          }
        },
        (error: unknown) => {
          if (active) {
            setStoredMedia({ key: storedKey, error: error instanceof Error ? error.message : String(error) })
          }
        },
      )
      return () => { active = false }
    }

    if (!activeItem.workspaceSource) return
    const ws = activeItem.workspaceSource
    let active = true
    if (activeItem.kind === 'image') {
      const cacheKey = buildWorkspaceImageCacheKey(ws.workspacePath, ws.relativePath)
      const cached = getCachedWorkspaceImagePreview(cacheKey)
      if (cached?.src) {
        setStoredMedia({ key: storedKey, url: cached.src, byteLength: cached.byteLength })
        setStoredThumbs((prev) => (prev[activeItem.id] === cached.src ? prev : { ...prev, [activeItem.id]: cached.src }))
        return
      }
      setStoredMedia(null)
      void loadCachedWorkspaceImagePreview({
        workspacePath: ws.workspacePath,
        relativePath: ws.relativePath,

      }).then(
        (preview) => {
          if (!active) return
          if (preview?.src) {
            setStoredMedia({ key: storedKey, url: preview.src, byteLength: preview.byteLength })
            setStoredThumbs((prev) => (prev[activeItem.id] === preview.src ? prev : { ...prev, [activeItem.id]: preview.src }))
          } else {
            setStoredMedia({ key: storedKey, error: uiTextRef.current('当前图片暂不支持内联预览，可使用系统默认应用打开。') })
          }
        },
        (error: unknown) => {
          if (active) {
            setStoredMedia({ key: storedKey, error: error instanceof Error ? error.message : String(error) })
          }
        },
      )
      return () => { active = false }
    }

    const memKey = `${ws.workspacePath}\n${ws.relativePath}`
    const memCached = workspaceMediaCacheRef.current.get(memKey)
    if (memCached) {
      setStoredMedia({ key: storedKey, url: memCached.url, byteLength: memCached.byteLength })
      return
    }
    const readWorkspaceFile = window.workbench?.readWorkspaceFile
    if (typeof readWorkspaceFile !== 'function') {
      setStoredMedia({ key: storedKey, error: uiTextRef.current('当前环境暂不支持读取该媒体预览。') })
      return
    }
    setStoredMedia(null)
    void readWorkspaceFile(ws.workspacePath, ws.relativePath).then(
      (file) => {
        if (!active) return
        const url = resolveInlinePreviewSource(file)
        if (url) {
          workspaceMediaCacheRef.current.set(memKey, { url, byteLength: file.byteLength })
          setStoredMedia({ key: storedKey, url, byteLength: file.byteLength })
        } else {
          setStoredMedia({ key: storedKey, error: uiTextRef.current('此媒体暂不支持内联预览，可使用系统默认应用打开。') })
        }
      },
      (error: unknown) => {
        if (active) {
          setStoredMedia({ key: storedKey, error: error instanceof Error ? error.message : String(error) })
        }
      },
    )
    return () => { active = false }
  }, [ordinaryItem, storedKey, deliveryId, deliveryKind, registerRailThumb])

  const syncWorkspaceImageCache = (
    !activeItem?.src
    && !activeItem?.storedSource
    && !activeItem?.loadDelivery
    && activeItem?.kind === 'image'
    && activeItem.workspaceSource
  )
    ? getCachedWorkspaceImagePreview(buildWorkspaceImageCacheKey(
        activeItem.workspaceSource.workspacePath,
        activeItem.workspaceSource.relativePath,
      ))
    : undefined
  const delivery = activeItem?.delivery ?? (storedMedia?.key === storedKey ? storedMedia.identity : undefined)
  useDeliveryPlayback(lightboxMediaEl, delivery, 'lightbox')
  const resolvedSrc = activeItem?.src ?? (storedMedia?.key === storedKey ? storedMedia.url : syncWorkspaceImageCache?.src)
  const resolvedByteLength = activeItem?.byteLength ?? (storedMedia?.key === storedKey ? storedMedia.byteLength : syncWorkspaceImageCache?.byteLength)
  const mediaError = !activeItem?.src && storedMedia?.key === storedKey ? storedMedia.error : undefined

  useNativeDialog(dialogRef, {
    onDismiss: () => onCloseRef.current(),
    canDismiss: () => !editingStateRef.current && document.fullscreenElement !== stageRef.current,
    fallbackFocus: closeBtnRef,
  })

  const hasMultipleItems = items.length > 1
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      const railExtra = hasMultipleItems && !editingStateRef.current ? 32 : 0
      const width = Math.max(240, (rect.width || window.innerWidth) - 128 - railExtra)
      const height = Math.max(180, (rect.height || window.innerHeight) - 72)
      setStageBounds((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(stage)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [hasMultipleItems, editingState])

  useEffect(() => {
    if (railClickIndexRef.current === index) {
      railClickIndexRef.current = null
      return
    }
    railClickIndexRef.current = null
    const rail = railRef.current
    if (!rail || !hasMultipleItems || editingState) return
    const selectedBtn = rail.querySelector<HTMLElement>('[aria-selected="true"]')
    revealElementWithinScroller(rail, selectedBtn, 'y')
  }, [editingState, hasMultipleItems, index])

  const dimensions = naturalSize?.key === activeItem?.id
    ? naturalSize
    : activeItem && syncWorkspaceImageCache?.naturalWidth && syncWorkspaceImageCache?.naturalHeight
      ? {
          key: activeItem.id,
          width: syncWorkspaceImageCache.naturalWidth,
          height: syncWorkspaceImageCache.naturalHeight,
        }
      : null
  const fitScale = useMemo(() => {
    if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) return 1
    return clampScale(Math.min(stageBounds.width / dimensions.width, stageBounds.height / dimensions.height, 1))
  }, [dimensions, stageBounds.height, stageBounds.width])

  const effectiveScale = zoomMode === 'fit' ? fitScale : zoomMode
  const displayWidth = dimensions ? Math.max(1, Math.round(dimensions.width * effectiveScale)) : undefined
  const displayHeight = dimensions ? Math.max(1, Math.round(dimensions.height * effectiveScale)) : undefined
  const canPan = Boolean(
    !editingState
    && activeItem?.kind === 'image'
    && (
      (displayWidth && displayHeight && (displayWidth > stageBounds.width + 2 || displayHeight > stageBounds.height + 2))
      || (zoomMode !== 'fit' && effectiveScale > fitScale + 0.01)
    ),
  )

  const zoomAtPoint = useCallback((factor: number, anchorClientX?: number, anchorClientY?: number) => {
    const imgRect = anchorClientX !== undefined && anchorClientY !== undefined
      ? previewImgRef.current?.getBoundingClientRect()
      : undefined
    setZoomMode((current) => {
      const base = current === 'fit' ? fitScale : current
      const next = clampScale(Math.round(base * factor * 1000) / 1000)
      if (Math.abs(next - fitScale) < 0.015) {
        setPan({ x: 0, y: 0 })
        return 'fit'
      }
      if (base > 0) {
        const ratio = next / base
        if (imgRect && imgRect.width > 0 && imgRect.height > 0 && anchorClientX !== undefined && anchorClientY !== undefined) {
          const offsetX = anchorClientX - (imgRect.left + imgRect.width / 2)
          const offsetY = anchorClientY - (imgRect.top + imgRect.height / 2)
          setPan((prev) => ({
            x: prev.x - offsetX * (ratio - 1),
            y: prev.y - offsetY * (ratio - 1),
          }))
        } else {
          setPan((prev) => ({
            x: prev.x * ratio,
            y: prev.y * ratio,
          }))
        }
      }
      return next
    })
  }, [fitScale])

  const stepZoom = useCallback((factor: number) => {
    zoomAtPoint(factor)
  }, [zoomAtPoint])

  const toggleActualOrFit = useCallback(() => {
    setPan({ x: 0, y: 0 })
    setZoomMode((current) => {
      if (current === 'fit' && Math.abs(fitScale - 1) > 0.02) return 1
      return 'fit'
    })
  }, [fitScale])

  const goPrev = useCallback(() => {
    if (items.length <= 1) return
    lightboxMediaElRef.current?.pause()
    setIndex((current) => (current - 1 + items.length) % items.length)
  }, [items.length])

  const goNext = useCallback(() => {
    if (items.length <= 1) return
    lightboxMediaElRef.current?.pause()
    setIndex((current) => (current + 1) % items.length)
  }, [items.length])

  useEffect(() => {
    if (editingState || editingMedia) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsDialogKey(dialogRef.current, event)) return
      if (event.target instanceof HTMLSelectElement) return
      if (event.key === 'Escape' && dialogRef.current?.querySelector('[data-preview-menu-open="true"]')) return
      if (event.key === 'Escape') {
        const target = event.target
        if (target instanceof HTMLElement && target.closest('.hbs-minimal-player__menu')) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        if (document.fullscreenElement === stageRef.current) {
          void toggleVideoFullscreen()
          return
        }
        onCloseRef.current()
        return
      }
      const target = event.target
      if (event.key === ' ' && (activeItem?.kind === 'video' || activeItem?.kind === 'audio')) {
        if (
          target instanceof HTMLElement
          && (target.tagName === 'BUTTON' || target.tagName === 'INPUT' || target.closest('[role="menu"]'))
        ) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        const media = lightboxMediaElRef.current
        if (media) {
          if (media.paused || media.ended) {
            void Promise.resolve(media.play()).catch(() => {})
          } else {
            media.pause()
          }
          wakeMediaBar()
        }
        return
      }
      if (
        target instanceof HTMLElement
        && (
          target.tagName === 'VIDEO'
          || target.tagName === 'AUDIO'
          || target.tagName === 'INPUT'
          || target.closest('[role="toolbar"]')
          || target.closest('[role="menu"]')
          || target.closest('.hbs-media-lightbox__rail')
          || target.classList.contains('hbs-media-dock__grip')
        )
      ) {
        return
      }
      if (document.fullscreenElement === stageRef.current) return
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowUp') && items.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        goPrev()
      } else if ((event.key === 'ArrowRight' || event.key === 'ArrowDown') && items.length > 1) {
        event.preventDefault()
        event.stopPropagation()
        goNext()
      } else if ((event.key === '+' || event.key === '=') && activeItem?.kind === 'image') {
        event.preventDefault()
        stepZoom(1.25)
      } else if (event.key === '-' && activeItem?.kind === 'image') {
        event.preventDefault()
        stepZoom(0.8)
      } else if (event.key === '0' && activeItem?.kind === 'image') {
        event.preventDefault()
        setPan({ x: 0, y: 0 })
        setZoomMode('fit')
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [activeItem?.kind, editingState, editingMedia, goNext, goPrev, items.length, stepZoom, toggleVideoFullscreen, wakeMediaBar])

  if (!activeItem) return null

  const activeEditSession = editingState && editorBridge && editingState.itemId === activeItem.id
    ? editorBridge.getSession(activeItem.id, editingState.tool)
    : null
  const previewEditSession = !activeEditSession && editorBridge && activeItem.kind === 'image'
    ? editorBridge.getSession(activeItem.id)
    : null
  const previewPins = previewEditSession?.record
    ? previewEditSession.record.ops.filter((op) => op.t === 'pin' && previewEditSession.pinNumbers.has(op.n))
    : []
  const previewCropBox = previewEditSession?.record
    ? (previewEditSession.record.crop ?? fullImageBox(previewEditSession.record.width, previewEditSession.record.height))
    : null

  const enterStageEdit = (tool?: ImageAnnotationTool, pinNumber?: number) => {
    if (editorBridge && activeItem.kind === 'image') {
      const sessionCandidate = editorBridge.getSession(activeItem.id, tool)
      if (sessionCandidate) {
        setPan({ x: 0, y: 0 })
        setZoomMode('fit')
        setEditingState((prev) => ({
          itemId: activeItem.id,
          tool,
          pinNumber,
          nonce: (prev?.nonce ?? 0) + 1,
        }))
        return
      }
    }
    if (activeItem.onAnnotate) {
      const fn = activeItem.onAnnotate
      onClose()
      fn(tool)
    }
  }

  const handleStageWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (activeEditSession || activeItem.kind !== 'image') return
    event.preventDefault()
    zoomAtPoint(event.deltaY < 0 ? 1.15 : 1 / 1.15, event.clientX, event.clientY)
  }

  const showRail = !activeEditSession && items.length > 1
  const handleRailKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const count = items.length
    if (count <= 1) return
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? count - 1
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + count) % count
    railClickIndexRef.current = null
    lightboxMediaElRef.current?.pause()
    setIndex(nextIdx)
    const buttons = railRef.current?.querySelectorAll<HTMLButtonElement>('.hbs-media-lightbox__rail-item')
    buttons?.[nextIdx]?.focus({ preventScroll: true })
  }

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activeEditSession || event.button !== 0) return
    const target = event.target as HTMLElement | null
    const hitStageBackdrop = target === stageRef.current || target?.classList.contains('hbs-media-lightbox__image-wrap')
    backdropPressRef.current = Boolean(hitStageBackdrop)
    if (canPan && !target?.closest('button, video, audio, a')) {
      dragSessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: pan.x,
        originY: pan.y,
        moved: false,
      }
      setDragging(true)
      event.currentTarget.setPointerCapture?.(event.pointerId)
    }
  }

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activeEditSession) return
    const session = dragSessionRef.current
    if (!session || session.pointerId !== event.pointerId) return
    const dx = event.clientX - session.startX
    const dy = event.clientY - session.startY
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      session.moved = true
      backdropPressRef.current = false
    }
    if (session.moved) {
      setPan({ x: session.originX + dx, y: session.originY + dy })
    }
  }

  const handleStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activeEditSession) return
    const session = dragSessionRef.current
    const moved = Boolean(session?.moved)
    if (session && session.pointerId === event.pointerId) {
      dragSessionRef.current = null
      setDragging(false)
      try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* noop */ }
    }
    const target = event.target as HTMLElement | null
    const hitStageBackdrop = target === stageRef.current || target?.classList.contains('hbs-media-lightbox__image-wrap')
    if (!moved && backdropPressRef.current && hitStageBackdrop) {
      backdropPressRef.current = false
      onClose()
      return
    }
    backdropPressRef.current = false
  }

  const handleSave = async () => {
    if (saving) return
    if (activeItem.validateDelivery && (!delivery || !await activeItem.validateDelivery(delivery))) return
    if (activeItem.storedSource && typeof window.workbench?.saveChatStoredAttachment === 'function') {
      setSaving(true)
      try {
        await window.workbench.saveChatStoredAttachment(activeItem.storedSource)
      } catch (error) {
        addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        setSaving(false)
      }
      return
    }
    const historySource = resolvedSrc && historyImageCrossOrigin(resolvedSrc) ? resolvedSrc : undefined
    if (!historySource && activeItem.workspaceSource && typeof window.workbench?.workspaceUserFileAction === 'function') {
      setSaving(true)
      try {
        const result = await window.workbench.workspaceUserFileAction({
          folderPath: activeItem.workspaceSource.workspacePath,
          relativePath: activeItem.workspaceSource.relativePath,
          action: 'save-as',
        })
        if (!result.ok) {
          addToast({ type: 'error', message: result.message || uiText('文件操作未完成。') })
        }
      } catch (error) {
        addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        setSaving(false)
      }
      return
    }
    if (historySource || activeItem.resolveBytes || resolvedSrc?.startsWith('data:')) {
      setSaving(true)
      try {
        const resolved = historySource ? await fetch(historySource).then(async response => {
          if (!response.ok) throw new Error(uiText('文件操作未完成。'))
          return { base64: new Uint8Array(await response.arrayBuffer()).toBase64(), mimeType: response.headers.get('content-type') || activeItem.mimeType }
        }) : activeItem.resolveBytes
          ? await activeItem.resolveBytes()
          : (resolvedSrc ? parseDataUrlBase64(resolvedSrc) : null)
        if (!resolved?.base64) {
          addToast({ type: 'error', message: uiText('文件操作未完成。') })
          return
        }
        if (typeof window.workbench?.exportChatAttachments === 'function') {
          const saved = await window.workbench.exportChatAttachments([
            { kind: 'base64', name: activeItem.name || 'media', base64Content: resolved.base64 },
          ])
          if (saved) {
            addToast({ type: 'success', message: uiText('已保存附件') })
          }
          return
        }
        const bytes = Uint8Array.fromBase64(resolved.base64)
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: resolved.mimeType || activeItem.mimeType || 'application/octet-stream' }))
        const link = document.createElement('a')
        link.href = blobUrl
        link.download = activeItem.name || 'media'
        document.body.append(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 500)
        addToast({ type: 'success', message: uiText('已保存附件') })
      } catch (error) {
        addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      } finally {
        setSaving(false)
      }
      return
    }
    if (resolvedSrc) {
      const link = document.createElement('a')
      link.href = resolvedSrc
      link.download = activeItem.name || 'media'
      document.body.append(link)
      link.click()
      link.remove()
    }
  }

  const handleCopyImage = async () => {
    if ((!resolvedSrc && !activeEditSession) || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return
    const drawToPngBlob = async (source: HTMLImageElement | HTMLCanvasElement, w: number, h: number): Promise<Blob | null> => {
      const offscreen = document.createElement('canvas')
      offscreen.width = w
      offscreen.height = h
      const ctx = offscreen.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(source, 0, 0)
      return new Promise<Blob | null>((resolve) => offscreen.toBlob(resolve, 'image/png'))
    }
    try {
      const img = stageRef.current?.querySelector<HTMLImageElement>('img.hbs-media-lightbox__image')
      const cv = stageRef.current?.querySelector<HTMLCanvasElement>('canvas.hbs-media-lightbox__canvas')
      let blob: Blob | null = null
      const isCustomScheme = Boolean(resolvedSrc && /^(?:hbs-media|hbs-extension):/iu.test(resolvedSrc))
      if (cv && cv.width && cv.height) {
        blob = await drawToPngBlob(cv, cv.width, cv.height)
      } else if (img && img.naturalWidth && (!isCustomScheme || historyImageCrossOrigin(resolvedSrc) || !activeItem.resolveBytes)) {
        try {
          blob = await drawToPngBlob(img, img.naturalWidth, img.naturalHeight)
        } catch {
          blob = null
        }
      }
      if (!blob && activeItem.resolveBytes) {
        const resolved = await activeItem.resolveBytes()
        if (resolved?.base64) {
          const cleanImg = await decodeBase64ImageElement(resolved.base64, resolved.mimeType)
          if (cleanImg.naturalWidth > 0 && cleanImg.naturalHeight > 0) {
            blob = await drawToPngBlob(cleanImg, cleanImg.naturalWidth, cleanImg.naturalHeight)
          }
        }
      }
      if (!blob) {
        addToast({ type: 'warning', message: uiText('当前图片无法直接复制到剪贴板') })
        return
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      addToast({ type: 'success', message: uiText('已复制图片') })
    } catch {
      addToast({ type: 'warning', message: uiText('当前图片无法直接复制到剪贴板') })
    }
  }

  const handleOpenInWorkbench = async () => {
    if (activeItem.validateDelivery && (!delivery || !await activeItem.validateDelivery(delivery))) return
    if (activeItem.openStoredSide) { activeItem.openStoredSide(); onClose(); return }
    const ws = activeItem.workspaceSource
    if (!ws) return
    const open = () => useWorkbenchStore.getState().openWorkbenchSurface('files', {
      path: ws.relativePath,
      workspacePath: ws.workspacePath,
      startLine: ws.startLine,
      endLine: ws.endLine,
    })
    if (delivery?.source) openDeliverySide(delivery, open)
    else open()
    onClose()
  }

  const handleOpenInSystem = async () => {
    if (activeItem.validateDelivery && (!delivery || !await activeItem.validateDelivery(delivery))) return
    const ws = activeItem.workspaceSource
    if (!ws || typeof window.workbench?.openPathInSystem !== 'function') return
    void window.workbench.openPathInSystem({
      folderPath: ws.workspacePath,
      relativePath: ws.relativePath,
    }).then((result) => {
      if (!result.ok) addToast({ type: 'error', message: result.message || uiText('文件操作未完成。') })
    }).catch((error: unknown) => {
      addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })
  }

  const activeMediaMeta = mediaMeta?.key === activeItem.id ? mediaMeta : null
  const activePlaybackError = playbackError?.key === activeItem.id ? playbackError.message : undefined
  const metaParts = activeEditSession && editorHeader
    ? [
        items.length > 1 ? `${index + 1} / ${items.length}` : '',
        editorHeader.resolution,
        editorHeader.statusSummary,
      ].filter(Boolean)
    : [
        items.length > 1 ? `${index + 1} / ${items.length}` : '',
        dimensions
          ? `${dimensions.width} × ${dimensions.height}`
          : activeMediaMeta?.width && activeMediaMeta?.height
            ? `${activeMediaMeta.width} × ${activeMediaMeta.height}`
            : '',
        activeMediaMeta?.duration !== undefined ? formatMediaDuration(activeMediaMeta.duration) : '',
        resolvedByteLength ? formatBytes(resolvedByteLength) : '',
      ].filter((part) => Boolean(part) && part !== '--')

  const clip = quoteStartSec !== null && quoteEndSec !== null && quoteEndSec > quoteStartSec
    ? { startSec: quoteStartSec, endSec: quoteEndSec } : undefined
  const review = async (action: 'capture' | 'edit' | 'play' | 'region') => {
    const el = lightboxMediaElRef.current
    if (!el || !delivery) return
    el.pause()
    if (activeItem.validateDelivery && !await activeItem.validateDelivery(delivery)) return
    if (lightboxMediaElRef.current !== el || !el.isConnected) return
    if (action === 'play' && clip) {
      void playDelivery(el, clip).catch(() => addToast({ type: 'error', message: uiText('播放未开始，请再试一次') }))
    } else if (action === 'edit') {
      setEditingMedia(true)
    } else if ((action === 'capture' || action === 'region') && el instanceof HTMLVideoElement) {
      try {
        if (action === 'region' && activeItem.reviewFrame) {
          setFrozen(activeItem.reviewFrame(delivery, captureDeliveryFrame(el), el.currentTime))
          return
        }
        activeItem.onCaptureFrame?.(captureDeliveryFrame(el), el.currentTime)
        onClose()
      } catch {
        addToast({ type: 'error', message: uiText('无法截取当前帧，请等待画面加载后重试') })
      }
    }
  }
  const editorDuration = activeMediaMeta?.duration ?? activeItem.durationSec
  const canEditMedia = activeItem.renderMediaEditor && delivery?.source && delivery.revision && resolvedSrc
    && editorDuration && Number.isFinite(editorDuration) && editorDuration > 0
  const zh = (runtimeLocale ?? locale).startsWith('zh')
  const libraryLabel = sessionList ? (zh ? '回到本轮' : 'This reply') : (zh ? '会话媒体（已加载的交付物）' : 'Session media (loaded deliveries)')
  const toggleSession = () => {
    lightboxMediaElRef.current?.pause()
    setPin(undefined)
    setAlternate(undefined)
    if (sessionList) {
      setSessionList(undefined)
      const back = initialItems.findIndex(item => item.id === activeItem.id)
      setIndex(back < 0 ? initialIndex : back)
      return
    }
    const key = (item: WorkbenchMediaLightboxItem) => item.workspaceSource && item.kind === 'image'
      ? JSON.stringify([item.workspaceSource.workspacePath, item.workspaceSource.relativePath, item.imageRevision ?? item.id])
      : item.id
    const all = new Map((sessionItems?.() ?? []).map(item => [key(item), item]))
    for (const item of initialItems) all.set(key(item), item)
    const combined = [...all.values()]
    setSessionList(combined)
    setIndex(combined.findIndex(item => item.id === activeItem.id))
  }
  const other = baseline === activeItem.id ? alternate : baseline
  const compare = () => {
    const next = items.findIndex(item => item.id === other)
    if (next < 0) {
      if (activeItem.kind === 'scene' || resolvedSrc) setPin({ item: activeItem, url: resolvedSrc, identity: delivery })
      return
    }
    if (activeItem.id !== baseline) setAlternate(activeItem.id)
    lightboxMediaElRef.current?.pause()
    setIndex(next)
  }
  const openPair = async () => {
    if (!pin || activeItem.id === baseline || pin.item.kind !== activeItem.kind) return
    if (pin.item.validateDelivery && (!pin.identity || !await pin.item.validateDelivery(pin.identity))) return
    if (activeItem.validateDelivery && (!delivery || !await activeItem.validateDelivery(delivery))) return
    if (!dialogRef.current?.open || currentId.current !== activeItem.id) return
    const media = lightboxMediaElRef.current
    media?.pause()
    comparisonTime.current = media?.currentTime ?? 0
    setPair([pin,{ item: activeItem, url: resolvedSrc }])
  }
  const pairLabel = zh ? '并排对照' : 'Compare side by side'
  const compareLabel = baseline && other ? (zh ? '切换对照项' : 'Switch comparison') : (zh ? '设为对照项' : 'Pin for comparison')
  const zoomPercent = `${Math.round(effectiveScale * 100)}%`
  const canCopyImage = activeItem.kind === 'image' && Boolean(resolvedSrc || activeEditSession) && typeof ClipboardItem !== 'undefined'
  const canSave = !activeEditSession && Boolean(
    (activeItem.storedSource && typeof window.workbench?.saveChatStoredAttachment === 'function')
    || (activeItem.workspaceSource && typeof window.workbench?.workspaceUserFileAction === 'function')
    || activeItem.resolveBytes
    || historyImageCrossOrigin(resolvedSrc)
    || resolvedSrc?.startsWith('data:')
    || resolvedSrc?.startsWith('blob:'),
  )
  const canAnnotateItem = activeItem.kind === 'image' && Boolean((editorBridge && editorBridge.getSession(activeItem.id)) || activeItem.onAnnotate)
  const canUsePins = editorBridge ? (editorBridge.enablePins ?? Boolean(editorBridge.draft)) : true
  const dockPositionStyle: CSSProperties | undefined = dockPos
    ? { left: `${dockPos.left}px`, top: `${dockPos.top}px` }
    : undefined

  return createPortal(
    <dialog
      ref={dialogRef}
      className="hbs-media-lightbox"
      {...(activeEditSession ? {} : ({ closedby: 'any' } as Record<string, unknown>))}
      data-screen-label={screenLabel ?? uiText('媒体预览')}
      data-media-kind={activeItem.kind}
      data-stage-mode={activeEditSession ? 'edit' : 'preview'}
      aria-label={activeItem.name || uiText('媒体预览')}
      style={overlayZIndex ? { zIndex: overlayZIndex } : undefined}
    >
      {pair && <MediaComparison pair={pair} initialTime={comparisonTime.current} close={() => setPair(undefined)} />}
      {frozen && <FrameReview frame={frozen} close={() => setFrozen(undefined)} />}
      {editingMedia && canEditMedia && activeItem.renderMediaEditor?.({
        identity: delivery, url: resolvedSrc, duration: editorDuration, clip,
        close: () => setEditingMedia(false), dismissGallery: onClose,
      })}
      <p role="status" className="hbs-media-lightbox__sr-status">
        {srAnnouncement}
      </p>

      <header className="hbs-media-lightbox__header">
        <div className="hbs-media-lightbox__pill">
          <span className="hbs-media-lightbox__title" title={activeItem.name}>{activeItem.name}</span>
          {metaParts.length > 0 && <span className="hbs-media-lightbox__meta" title={metaParts.join(' · ')}>
            {metaParts[0]}{metaParts.length > 1 && <span className="hbs-media-lightbox__extra-meta"> · {metaParts.slice(1).join(' · ')}</span>}
          </span>}
          {!activeEditSession && activeItem.annotated && <span className="hbs-media-lightbox__badge">{uiText('已标注')}</span>}
        </div>
        <div className="hbs-media-lightbox__pill">
          {!activeEditSession && sessionItems && <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
            data-hbs-tooltip={libraryLabel} aria-label={libraryLabel} aria-pressed={!!sessionList} onClick={toggleSession}><Library size={16} /></button>}
          {!activeEditSession && items.length > 1 && !editorBridge && <>
            <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon" data-hbs-tooltip={compareLabel}
              aria-label={compareLabel} aria-pressed={!!baseline} onClick={compare}><Columns2 size={16} /></button>
            {pin && baseline !== activeItem.id && pin.item.kind === activeItem.kind && (resolvedSrc || activeItem.kind === 'scene') &&
              <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                data-hbs-tooltip={pairLabel} aria-label={pairLabel} onClick={() => void openPair()}><GalleryHorizontal size={16} /></button>}
            {baseline && <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
              data-hbs-tooltip={zh ? '取消对照' : 'Clear comparison'} aria-label={zh ? '取消对照' : 'Clear comparison'}
              onClick={() => { setPin(undefined); setAlternate(undefined) }}>×</button>}
          </>}
          {activeEditSession && editorHeader && (
            <>
              {editorHeader.askReset ? (
                <div className="hbs-media-dock__group">
                  <span className="hbs-media-lightbox__meta" style={{ paddingInline: '4px' }}>{uiText('丢掉全部标注？')}</span>
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn hbs-media-lightbox__btn--danger"
                    onClick={editorHeader.onConfirmReset}
                  >
                    {uiText('确认')}
                  </button>
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn"
                    onClick={editorHeader.onCancelReset}
                  >
                    {uiText('取消')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="hbs-media-lightbox__btn"
                  onClick={editorHeader.onAskReset}
                  data-hbs-tooltip={uiText('重置')}
                >
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                    <path d="M3 3v5h5" />
                  </svg>
                  <span>{uiText('重置')}</span>
                </button>
              )}
              <span className="hbs-media-lightbox__sep" aria-hidden="true" />
            </>
          )}
          {canCopyImage && (
            <button type="button" className="hbs-media-lightbox__btn" onClick={() => { void handleCopyImage() }} data-hbs-tooltip={uiText('复制图片')} aria-label={uiText('复制图片')}>
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <span>{uiText('复制')}</span>
            </button>
          )}
          {canSave && (
            <button type="button" className="hbs-media-lightbox__btn" onClick={() => { void handleSave() }} disabled={saving} data-hbs-tooltip={uiText('另存为')} aria-label={uiText('另存为')}>
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span>{uiText('另存为')}</span>
            </button>
          )}
          {!activeEditSession && activeItem.onOpenInCanvas && (
            <button
              type="button"
              className="hbs-media-lightbox__btn"
              onClick={() => {
                activeItem.onOpenInCanvas?.()
                onClose()
              }}
              data-hbs-tooltip={uiText('在图像画布中打开')}
              aria-label={uiText('在画布中打开')}
            >
              <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="7" height="7" rx="1.5" />
                <rect x="14" y="3" width="7" height="7" rx="1.5" />
                <rect x="3" y="14" width="7" height="7" rx="1.5" />
                <rect x="14" y="14" width="7" height="7" rx="1.5" />
              </svg>
              <span>{uiText('在画布中打开')}</span>
            </button>
          )}
          {!activeEditSession && (activeItem.workspaceSource || activeItem.openStoredSide) && (
            <>
              {!hideOpenInWorkbench && !activeItem.onOpenInCanvas && (
                <button type="button" className="hbs-media-lightbox__btn" onClick={handleOpenInWorkbench} data-hbs-tooltip={uiText('在侧面板中打开')} aria-label={uiText('在侧面板中打开')}>
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <line x1="15" y1="3" x2="15" y2="21" />
                  </svg>
                  <span>{uiText('在侧面板中打开')}</span>
                </button>
              )}
              {activeItem.workspaceSource && typeof window.workbench?.openPathInSystem === 'function' && (
                <button type="button" className="hbs-media-lightbox__btn" onClick={handleOpenInSystem} data-hbs-tooltip={uiText('用系统默认应用打开')} aria-label={uiText('用系统默认应用打开')}>
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                    <polyline points="15 3 21 3 21 9" />
                    <line x1="10" y1="14" x2="21" y2="3" />
                  </svg>
                  <span>{uiText('外部打开')}</span>
                </button>
              )}
            </>
          )}
          {(canCopyImage || canSave || Boolean(!activeEditSession && (activeItem.onOpenInCanvas || (activeItem.workspaceSource && (!hideOpenInWorkbench || typeof window.workbench?.openPathInSystem === 'function'))))) && <span className="hbs-media-lightbox__sep" aria-hidden="true" />}
          <button ref={closeBtnRef} type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon" onClick={onClose} data-hbs-tooltip={uiText('关闭')} data-hbs-tooltip-shortcut="Esc" aria-label={uiText('关闭预览')}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </header>

      {showRail && (
        <div
          ref={railRef}
          className="hbs-media-lightbox__rail"
          data-hbs-media-rail=""
          role="tablist"
          aria-orientation="vertical"
          aria-label={uiText('媒体缩略图导航')}
          {...({ focusgroup: 'tablist block nomemory' } as Record<string, unknown>)}
          onWheel={(event) => event.stopPropagation()}
          onKeyDown={handleRailKeyDown}
        >
          {items.map((entry, itemIndex) => {
            const selected = itemIndex === index
            const thumbSrc = (entry.kind === 'image' ? entry.src : entry.posterUrl) ?? storedThumbs[entry.id]
            return (
              <button
                key={entry.id}
                type="button"
                className="hbs-media-lightbox__rail-item"
                role="tab"
                tabIndex={selected ? 0 : -1}
                {...(selected ? ({ focusgroupstart: '' } as Record<string, unknown>) : {})}
                aria-selected={selected}
                aria-label={`${itemIndex + 1}. ${entry.name}`}
                title={entry.name}
                onMouseDown={focusOnPointerDownWithoutScroll}
                onClick={() => {
                  if (itemIndex !== index) {
                    railClickIndexRef.current = itemIndex
                    lightboxMediaElRef.current?.pause()
                    setIndex(itemIndex)
                  }
                }}
              >
                <LightboxRailThumb
                  entry={entry}
                  itemIndex={itemIndex}
                  thumbSrc={thumbSrc}
                  railRef={railRef}
                  onResolveThumb={registerRailThumb}
                />
              </button>
            )
          })}
        </div>
      )}

      <div
        ref={stageRef}
        className={`hbs-media-lightbox__stage${showRail ? ' hbs-media-lightbox__stage--with-rail' : ''}`}
        onWheel={handleStageWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={(event) => {
          handleStagePointerMove(event)
          if (activeItem.kind === 'video' || activeItem.kind === 'audio') {
            wakeMediaBar()
          }
        }}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        style={{ cursor: canPan ? (dragging ? 'grabbing' : 'grab') : 'default' }}
      >
        {!activeEditSession && items.length > 1 && (
          <button type="button" className="hbs-media-lightbox__nav hbs-media-lightbox__nav--prev" onClick={goPrev} data-hbs-tooltip={uiText('上一项')} data-hbs-tooltip-shortcut="←" aria-label={uiText('上一项')}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        )}

        {activeItem.kind === 'video' && <VideoFrameMark key={activeItem.id} media={lightboxMediaEl} />}
        {(() => {
          if (activeItem.kind === 'scene' && pair) return null
          if (activeItem.kind === 'scene') return <div className="hbs-media-lightbox__scene" key={activeItem.id}>
            {activeItem.renderScene?.(url => registerRailThumb(activeItem.id, url))}
          </div>
          const activeEditKey = activeEditSession && editingState
            ? `${activeEditSession.attachment.id}:${editingState.nonce}`
            : null
          const editorReady = Boolean(activeEditKey && readyEditKey === activeEditKey)
          const holdPreviewUnderlay = Boolean(
            activeEditSession
            && editorBridge
            && !editorReady
            && activeItem.kind === 'image'
            && resolvedSrc
            && dimensions,
          )
          const preloadedImg = (
            activeEditSession
            && !activeEditSession.record
            && Boolean(resolvedSrc?.startsWith('data:'))
            && previewImgRef.current?.complete
            && previewImgRef.current.naturalWidth > 0
          ) ? previewImgRef.current : null

          if (activeEditSession && editorBridge) {
            return (
              <>
                {holdPreviewUnderlay && (
                  <div className="hbs-media-lightbox__underlay" aria-hidden="true">
                    <img
                      className="hbs-media-lightbox__image"
                      crossOrigin={historyImageCrossOrigin(resolvedSrc)}
                      src={resolvedSrc}
                      alt=""
                      draggable={false}
                      style={
                        displayWidth && displayHeight
                          ? { width: `${displayWidth}px`, height: `${displayHeight}px` }
                          : { maxWidth: `${stageBounds.width}px`, maxHeight: `${stageBounds.height}px` }
                      }
                    />
                  </div>
                )}
                <Suspense
                  fallback={
                    holdPreviewUnderlay
                      ? null
                      : <div className="hbs-media-lightbox__state" role="status">{uiText('正在加载媒体预览…')}</div>
                  }
                >
                  <LazyStageEditor
                    key={activeEditKey ?? activeEditSession.attachment.id}
                    session={activeEditSession}
                    draft={editorBridge.draft}
                    enablePins={canUsePins}
                    onSaveResult={editorBridge.saveSession}
                    stageBounds={stageBounds}
                    preloadedImage={preloadedImg}
                    showLoadingPlaceholder={!holdPreviewUnderlay}
                    initialPinNumberToOpen={editingState?.pinNumber}
                    dockShellRef={dockShellRef}
                    dockFree={Boolean(dockPos)}
                    dockPositionStyle={dockPositionStyle}
                    renderDockGrip={renderDockGrip}
                    onStageReady={() => {
                      if (activeEditKey) setReadyEditKey(activeEditKey)
                    }}
                    onHeaderStateChange={setEditorHeader}
                    onCommit={(record) => {
                      editorBridge.commitSession(activeEditSession.attachment.id, record)
                      if (closeOnSave) {
                        onClose()
                      } else {
                        setEditingState(null)
                      }
                    }}
                    onExit={() => {
                      if (closeOnSave) {
                        onClose()
                      } else {
                        setEditingState(null)
                      }
                    }}
                  />
                </Suspense>
              </>
            )
          }
          if (mediaError || activePlaybackError) {
            return (
              <div className="hbs-media-lightbox__state" role="alert" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
                <div>{mediaError || activePlaybackError}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {activeItem.workspaceSource && typeof window.workbench?.openPathInSystem === 'function' && (
                    <button type="button" className="hbs-media-lightbox__btn" onClick={handleOpenInSystem}>
                      {uiText('使用系统默认应用打开')}
                    </button>
                  )}
                  {canSave && (
                    <button type="button" className="hbs-media-lightbox__btn" onClick={() => { void handleSave() }}>
                      {uiText('另存为')}
                    </button>
                  )}
                </div>
              </div>
            )
          }
          if (!resolvedSrc) {
            return <div className="hbs-media-lightbox__state" role="status">{uiText('正在加载媒体预览…')}</div>
          }
          if (activeItem.kind === 'video') {
            const toggleVideoPlay = () => {
              const el = lightboxMediaElRef.current
              if (!el) return
              if (el.paused || el.ended) {
                void Promise.resolve(el.play()).catch(() => {})
              } else {
                el.pause()
              }
              wakeMediaBar()
            }
            return (
              <video
                ref={bindLightboxMediaEl}
                key={activeItem.id}
                className="hbs-media-lightbox__video"
                style={!isFullscreen && delivery && activeMediaMeta?.width && activeMediaMeta.height ? {
                  width: `min(100%, calc((100dvh - 220px) * ${activeMediaMeta.width / activeMediaMeta.height}))`,
                } : undefined}
                data-ready={activeMediaMeta ? '1' : '0'}
                preload="metadata"
                crossOrigin={activeItem.onCaptureFrame ? 'anonymous' : undefined}
                src={resolvedSrc}
                poster={activeItem.posterUrl}
                onLoadedData={event => {
                  if (!showRail || activeItem.posterUrl || storedThumbs[activeItem.id]) return
                  const video = event.currentTarget
                  requestAnimationFrame(() => {
                    if (video !== lightboxMediaElRef.current || !video.isConnected || video.readyState < 2) return
                    const frame = previewThumbnail(video)
                    if (frame) registerRailThumb(activeItem.id, frame)
                  })
                }}
                aria-label={activeItem.name}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleVideoPlay()
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  void toggleVideoFullscreen()
                }}
                onLoadedMetadata={(event) => {
                  const el = event.currentTarget
                  if (delivery && !el.videoWidth) {
                    setPlaybackError({ key: activeItem.id, message: uiText('无法播放此媒体') })
                    return
                  }
                  setMediaMeta({
                    key: activeItem.id,
                    ...(el.videoWidth > 0 ? { width: el.videoWidth } : {}),
                    ...(el.videoHeight > 0 ? { height: el.videoHeight } : {}),
                    ...(Number.isFinite(el.duration) && el.duration >= 0 ? { duration: el.duration } : {}),
                  })
                }}
                onError={() => {
                  setPlaybackError({
                    key: activeItem.id,
                    message: uiText('当前媒体格式或编码暂不支持内置直接播放，可使用系统默认应用打开或另存为后查看。'),
                  })
                }}
              />
            )
          }
          if (activeItem.kind === 'audio') {
            return (
              <div className="hbs-media-lightbox__audio-card" onClick={(event) => event.stopPropagation()}>
                <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 18V5l12-2v13" />
                  <circle cx="6" cy="18" r="3" />
                  <circle cx="18" cy="16" r="3" />
                </svg>
                <div className="hbs-media-lightbox__title">{activeItem.name}</div>
                <audio
                  ref={bindLightboxMediaEl}
                  key={activeItem.id}
                  className="hbs-media-lightbox__audio-player"
                  preload="metadata"
                  src={resolvedSrc}
                  aria-label={activeItem.name}
                  style={{ display: 'none' }}
                  onLoadedMetadata={(event) => {
                    const el = event.currentTarget
                    setMediaMeta({
                      key: activeItem.id,
                      ...(Number.isFinite(el.duration) && el.duration >= 0 ? { duration: el.duration } : {}),
                    })
                  }}
                  onError={() => {
                    setPlaybackError({
                      key: activeItem.id,
                      message: uiText('当前音频格式或编码暂不支持内置直接播放，可使用系统默认应用打开或另存为后查看。'),
                    })
                  }}
                />
              </div>
            )
          }
          return (
            <div
              className="hbs-media-lightbox__image-wrap"
              style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
            >
              <img
                ref={previewImgRef}
                className="hbs-media-lightbox__image"
                crossOrigin={historyImageCrossOrigin(resolvedSrc)}
                src={resolvedSrc}
                alt={activeItem.name}
                decoding="async"
                draggable={false}
                onDoubleClick={toggleActualOrFit}
                onError={() => activeItem.onPreviewError?.()}
                onLoad={(event) => {
                  const img = event.currentTarget
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ key: activeItem.id, width: img.naturalWidth, height: img.naturalHeight })
                    if (activeItem.workspaceSource) {
                      recordWorkspaceImageDimensions(
                        buildWorkspaceImageCacheKey(
                          activeItem.workspaceSource.workspacePath,
                          activeItem.workspaceSource.relativePath,
                        ),
                        img.naturalWidth,
                        img.naturalHeight,
                      )
                    }
                  }
                }}
                style={
                  displayWidth && displayHeight
                    ? { width: `${displayWidth}px`, height: `${displayHeight}px` }
                    : { maxWidth: `${stageBounds.width}px`, maxHeight: `${stageBounds.height}px` }
                }
              />
              {previewCropBox && previewCropBox.w > 0 && previewCropBox.h > 0 && previewPins.map((op) => {
                if (op.t !== 'pin') return null
                const pctX = ((op.x - previewCropBox.x) / previewCropBox.w) * 100
                const pctY = ((op.y - previewCropBox.y) / previewCropBox.h) * 100
                const notePreview = op.txt?.trim() ?? ''
                const pinLabel = notePreview
                  ? uiText('评论 #{{number}}：{{note}}', { number: op.n, note: notePreview })
                  : uiText('评论 #{{number}}（点击编辑或拖动）', { number: op.n })
                return (
                  <button
                    key={`preview-pin-${op.n}`}
                    type="button"
                    className="hbs-stage-pin"
                    data-pin-number={op.n}
                    aria-label={pinLabel}
                    data-hbs-tooltip={pinLabel}
                    style={{ left: `${pctX}%`, top: `${pctY}%` }}
                    onClick={(event) => {
                      event.stopPropagation()
                      enterStageEdit('评论', op.n)
                    }}
                  >
                    {op.n}
                  </button>
                )
              })}
            </div>
          )
        })()}

        {!activeEditSession && items.length > 1 && (
          <button type="button" className="hbs-media-lightbox__nav hbs-media-lightbox__nav--next" onClick={goNext} data-hbs-tooltip={uiText('下一项')} data-hbs-tooltip-shortcut="→" aria-label={uiText('下一项')}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        )}

        {/* Keep the same video and controls inside the HTML fullscreen element. */}
        {!activeEditSession && (activeItem.kind === 'video' || activeItem.kind === 'audio') && resolvedSrc && !mediaError && !activePlaybackError && (
          <div className={`hbs-media-lightbox__player-shell${activeItem.onRemove || activeItem.onQuoteToComposer ? ' hbs-media-lightbox__player-shell--above-dock' : ''}`}
            onPointerMove={wakeMediaBar}>
            <MinimalMediaPlayerBar
              mediaElement={lightboxMediaEl}
              mediaKey={activeItem.id}
              kind={activeItem.kind}
              variant="floating"
              awake={mediaBarAwake}
              renderTimeline={(time, duration, onSeek) => lightboxMediaEl && (
                <LightboxTimeline key={activeItem.id} media={lightboxMediaEl} url={resolvedSrc} onSeek={onSeek}
                  video={activeItem.kind === 'video'} time={time} duration={duration} markers={activeItem.markers} selection={clip} />
              )}
              isFullscreen={isFullscreen}
              onExpand={activeItem.kind === 'video' ? toggleVideoFullscreen : undefined}
              expandLabel={isFullscreen ? uiText('退出全屏') : uiText('全屏')}
            />
          </div>
        )}
      </div>

      {/* Preview Mode Draggable Floating Dock */}
      {!activeEditSession && (activeItem.kind === 'image' || canAnnotateItem || Boolean(activeItem.onRemove) || Boolean(activeItem.onQuoteToComposer)) && (
        <div
          ref={dockShellRef}
          className={`hbs-media-dock-shell${dockPos ? ' hbs-media-dock-shell--free' : ''}`}
          style={dockPositionStyle}
        >
          <div
            ref={previewDockRef}
            role="toolbar"
            aria-label={uiText(activeItem.kind === 'image' ? '图片操作' : '媒体操作')}
            className="hbs-media-dock"
            {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
          >
            {renderDockGrip()}

            {activeItem.kind === 'image' && resolvedSrc && (
              <>
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                <div role="group" aria-label={uiText('缩放控制')} className="hbs-media-dock__group">
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                    onClick={() => { if (effectiveScale > MIN_SCALE + 0.01) stepZoom(0.8) }}
                    aria-disabled={effectiveScale <= MIN_SCALE + 0.01 ? 'true' : undefined}
                    data-hbs-tooltip={uiText('缩小')} data-hbs-tooltip-shortcut="-"
                    aria-label={uiText('缩小')}
                  >
                    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                      <path d="M5 12h14" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn"
                    onClick={toggleActualOrFit}
                    data-hbs-tooltip={zoomMode === 'fit' ? uiText('查看 100% 原始尺寸') : uiText('适应窗口')}
                    aria-label={uiText('切换 100% 与适应窗口')}
                    style={{ minInlineSize: '50px', fontVariantNumeric: 'tabular-nums' }}
                  >
                    {zoomPercent}
                  </button>
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                    onClick={() => { if (effectiveScale < MAX_SCALE - 0.01) stepZoom(1.25) }}
                    aria-disabled={effectiveScale >= MAX_SCALE - 0.01 ? 'true' : undefined}
                    data-hbs-tooltip={uiText('放大')} data-hbs-tooltip-shortcut="+"
                    aria-label={uiText('放大')}
                  >
                    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                      <path d="M5 12h14" />
                      <path d="M12 5v14" />
                    </svg>
                  </button>
                </div>
              </>
            )}

            {canAnnotateItem && (
              <>
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                <div role="group" aria-label={uiText('标注')} className="hbs-media-dock__group">
                  <button type="button" className="hbs-media-lightbox__btn" onClick={() => enterStageEdit()}>
                    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                      <path d="m15 5 4 4" />
                    </svg>
                    <span>{uiText('标注')}</span>
                  </button>
                  {canUsePins && (
                    <button type="button" className="hbs-media-lightbox__btn" onClick={() => enterStageEdit('评论')}>
                      <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M7 3h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-5.5L4 22l3-5a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Z" />
                      </svg>
                      <span>{uiText('添加评论')}</span>
                    </button>
                  )}
                  <button type="button" className="hbs-media-lightbox__btn" onClick={() => enterStageEdit('裁剪')}>
                    <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M6 2v14a2 2 0 0 0 2 2h14" />
                      <path d="M18 22V8a2 2 0 0 0-2-2H2" />
                    </svg>
                    <span>{uiText('裁剪')}</span>
                  </button>
                </div>
              </>
            )}

            {activeItem.kind === 'video' && activeItem.reviewFrame && delivery?.revision && (
              <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                data-hbs-tooltip={regionLabel} aria-label={regionLabel} onClick={() => void review('region')}><Scan size={16} /></button>
            )}
            {activeItem.kind === 'video' && activeItem.onCaptureFrame && delivery && (
              <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                data-hbs-tooltip={uiText('截取当前帧')} aria-label={uiText('截取当前帧')} onClick={() => void review('capture')}><Camera size={16} /></button>
            )}
            {!!canEditMedia && <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
              data-hbs-tooltip={editLabel} aria-label={editLabel} onClick={() => void review('edit')}><Scissors size={16} /></button>}
            {activeItem.onQuoteToComposer && (activeItem.kind === 'video' || activeItem.kind === 'audio') && (
              <>
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                <div role="group" aria-label={uiText('时间区间引用')} className="hbs-media-dock__group">
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn"
                    aria-pressed={quoteStartSec !== null ? 'true' : 'false'}
                    onClick={() => {
                      const nowSec = Math.max(0, lightboxMediaElRef.current?.currentTime ?? 0)
                      setQuoteStartSec(nowSec)
                      if (quoteEndSec !== null && quoteEndSec < nowSec) {
                        setQuoteEndSec(nowSec)
                      }
                    }}
                    data-hbs-tooltip={uiText('将当前播放位置设为引用起点')} aria-description={uiText('将当前播放位置设为引用起点')}
                  >
                    <span>{quoteStartSec !== null ? `${uiText('起点')} ${mediaTime(quoteStartSec, true)}` : uiText('标记起点')}</span>
                  </button>
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn"
                    aria-pressed={quoteEndSec !== null ? 'true' : 'false'}
                    onClick={() => {
                      const nowSec = Math.max(0, lightboxMediaElRef.current?.currentTime ?? 0)
                      if (quoteStartSec === null) {
                        setQuoteStartSec(0)
                        setQuoteEndSec(nowSec)
                      } else if (nowSec < quoteStartSec) {
                        setQuoteEndSec(quoteStartSec)
                        setQuoteStartSec(nowSec)
                      } else {
                        setQuoteEndSec(nowSec)
                      }
                    }}
                    data-hbs-tooltip={uiText('将当前播放位置设为引用终点')} aria-description={uiText('将当前播放位置设为引用终点')}
                  >
                    <span>{quoteEndSec !== null ? `${uiText('终点')} ${mediaTime(quoteEndSec, true)}` : uiText('标记终点')}</span>
                  </button>
                  {clip && delivery && <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                    data-hbs-tooltip={uiText('试听片段')} aria-label={uiText('试听片段')} onClick={() => void review('play')}><Play size={16} /></button>}
                  {(quoteStartSec !== null || quoteEndSec !== null) && (
                    <button
                      type="button"
                      className="hbs-media-lightbox__btn hbs-media-lightbox__btn--icon"
                      onClick={() => {
                        const media = lightboxMediaElRef.current
                        if (media) seekDelivery(media, media.currentTime)
                        setQuoteStartSec(null)
                        setQuoteEndSec(null)
                      }}
                      data-hbs-tooltip={uiText('清除时间区间')}
                      aria-label={uiText('清除时间区间')}
                    >
                      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M6 6l12 12" />
                        <path d="M18 6L6 18" />
                      </svg>
                    </button>
                  )}
                  <button
                    type="button"
                    className="hbs-media-lightbox__btn"
                    onClick={() => {
                      const nowSec = Math.max(0, lightboxMediaElRef.current?.currentTime ?? 0)
                      lightboxMediaElRef.current?.pause()
                      activeItem.onQuoteToComposer?.({ startSec: nowSec }, delivery)
                      onClose()
                    }}
                    data-hbs-tooltip={uiText('引用当前播放时刻到输入器')} aria-label={uiText('引用当前时刻')}
                  >
                    <MapPin className="hbs-media-dock__moment" size={15} />
                    <span>{uiText('引用当前时刻')}</span>
                  </button>
                </div>
              </>
            )}

            {activeItem.onQuoteToComposer && (!delivery || quoteStartSec !== null) && (
              <>
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                <button
                  type="button"
                  className="hbs-media-lightbox__btn"
                  data-hbs-tooltip={quoteStartSec !== null ? uiText('引用片段') : uiText('添加到输入器')}
                  onClick={() => {
                    if ((activeItem.kind === 'video' || activeItem.kind === 'audio') && quoteStartSec !== null) {
                      const start = quoteEndSec !== null ? Math.min(quoteStartSec, quoteEndSec) : quoteStartSec
                      const end = quoteEndSec !== null ? Math.max(quoteStartSec, quoteEndSec) : undefined
                      lightboxMediaElRef.current?.pause()
                      activeItem.onQuoteToComposer?.({
                        startSec: start,
                        ...(end !== undefined && end > start ? { endSec: end } : {}),
                      }, delivery)
                    } else {
                      activeItem.onQuoteToComposer?.()
                    }
                    onClose()
                  }}
                >
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 12h14" />
                    <path d="M12 5v14" />
                  </svg>
                  <span>
                    {(activeItem.kind === 'video' || activeItem.kind === 'audio') && quoteStartSec !== null
                      ? `${uiText('引用片段')} ${mediaTime(quoteEndSec !== null ? Math.min(quoteStartSec, quoteEndSec) : quoteStartSec, true)}${quoteEndSec !== null && quoteEndSec !== quoteStartSec ? `–${mediaTime(Math.max(quoteStartSec, quoteEndSec), true)}` : ''}`
                      : uiText('添加到输入器')}
                  </span>
                </button>
              </>
            )}

            {activeItem.onRemove && (
              <>
                <span className="hbs-media-lightbox__sep" role="separator" aria-orientation="vertical" />
                <button type="button" className="hbs-media-lightbox__btn hbs-media-lightbox__btn--danger" onClick={() => activeItem.onRemove?.()} data-hbs-tooltip={uiText('从附件移除')} aria-label={uiText('从附件移除')}>
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 6h18" />
                    <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  </svg>
                  <span>{uiText('移除')}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </dialog>,
    document.body,
  )
}
