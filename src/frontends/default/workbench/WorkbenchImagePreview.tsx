// SPDX-License-Identifier: MPL-2.0
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import type {
  WorkspaceFileNode,
  WorkspaceFileOperationContext,
  WorkspaceFileResource,
} from '@shared/workspace/workspaceFiles'
import type { DocumentPreviewAction, DocumentPreviewHandle } from '@/features/files/components/DocumentPreviewControls'
import { formatBytes, resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import { buildWorkspaceImageLightboxItem } from '@/features/chat/attachments/workspaceImageLightboxBridge'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreview,
  loadCachedWorkspaceImagePreview,
  recordWorkspaceImageDimensions,
  seedWorkspaceImagePreviewCache,
} from '@/features/chat/attachments/workspaceImagePreviewCache'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchFileActions } from './WorkbenchFileActions'
import { SiblingMediaPopover, useWorkspaceMediaSiblings } from './useWorkspaceMediaSiblings'
import './WorkbenchImagePreview.css'

const WorkbenchMediaLightbox = lazy(() =>
  import('@/features/chat/attachments/WorkbenchMediaLightbox').then((module) => ({
    default: module.WorkbenchMediaLightbox,
  })),
)

type BackdropTone = 'auto' | 'checker' | 'dark' | 'light'

const BACKDROP_KEY = 'hbs-img-preview-backdrop'
const BACKDROP_ORDER: readonly BackdropTone[] = ['auto', 'checker', 'dark', 'light']
const MIN_SCALE = 0.1
const MAX_SCALE = 8
const HUD_IDLE_MS = 2200

function clampScale(value: number) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

function readStoredBackdrop(): BackdropTone {
  try {
    const value = window.localStorage.getItem(BACKDROP_KEY)
    if (value === 'auto' || value === 'checker' || value === 'dark' || value === 'light') return value
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return 'auto'
}

function formatImageFormat(file: WorkspaceFileResource): string {
  const ext = file.extension.replace(/^\./u, '').trim().toUpperCase()
  if (ext) return ext
  const sub = file.mimeType.split('/')[1]?.split('+')[0]?.trim().toUpperCase()
  return sub || 'IMAGE'
}

function installHudRovingFallback(toolbar: HTMLElement | null): (() => void) | undefined {
  if (!toolbar || (typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype)) {
    return undefined
  }
  const getButtons = () => [...toolbar.querySelectorAll<HTMLButtonElement>('button.hbs-img-preview__btn')]
    .filter((btn) => !btn.closest('.hbs-sibling-popover'))
  const buttons = getButtons()
  if (buttons.length === 0) return undefined
  buttons.forEach((btn, idx) => { btn.tabIndex = idx === 0 ? 0 : -1 })

  const onFocusIn = (event: FocusEvent) => {
    const target = event.target
    if (!(target instanceof HTMLButtonElement)) return
    const current = getButtons()
    if (!current.includes(target)) return
    current.forEach((btn) => { btn.tabIndex = btn === target ? 0 : -1 })
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!(event.target instanceof HTMLButtonElement)) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const current = getButtons()
    const idx = current.indexOf(event.target)
    if (idx < 0) return
    const rtl = getComputedStyle(toolbar).direction === 'rtl'
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? current.length - 1
        : (idx + (event.key === 'ArrowRight' ? (rtl ? -1 : 1) : (rtl ? 1 : -1)) + current.length) % current.length
    event.preventDefault()
    event.stopPropagation()
    current[nextIdx]?.focus({ preventScroll: true })
  }
  toolbar.addEventListener('focusin', onFocusIn)
  toolbar.addEventListener('keydown', onKeyDown)
  return () => {
    toolbar.removeEventListener('focusin', onFocusIn)
    toolbar.removeEventListener('keydown', onKeyDown)
  }
}

export function WorkbenchImagePreview({
  file,
  workspacePath,
  sessionId,
  operationContext,
  previewRef,
  treeNodes,
  onSelectSibling,
  onRefresh,
  expanded,
}: {
  file: WorkspaceFileResource
  workspacePath: string
  sessionId?: string | null
  operationContext?: WorkspaceFileOperationContext | null
  previewRef?: Ref<DocumentPreviewHandle>
  treeNodes?: readonly WorkspaceFileNode[]
  onSelectSibling?: (path: string) => void
  onRefresh?: () => void | Promise<void>
  expanded?: boolean
}) {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const actions = useWorkbenchFileActions()
  const addToast = useWorkbenchStore((state) => state.addToast)
  const openFileInWorksurface = useWorkbenchStore((state) => state.openFileInWorksurface)

  const fileKey = `${workspacePath}\n${file.path}\n${file.lastModifiedAt ?? ''}\n${file.byteLength}`
  const source = useMemo(() => resolveInlinePreviewSource(file), [file])
  const isSvg = file.mimeType === 'image/svg+xml' || /\.svg$/iu.test(file.path)
  const fileName = file.path.split(/[\\/]/u).pop() || file.path

  const stageRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const siblingTriggerRef = useRef<HTMLButtonElement>(null)
  const renewedForKey = useRef<string | null>(null)
  const hudIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastHudWakeAtRef = useRef(0)
  const pointerOverChromeRef = useRef(false)
  const latestLightboxPathRef = useRef<string | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    baseX: number
    baseY: number
    moved: boolean
  } | null>(null)

  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [naturalSize, setNaturalSize] = useState<{ key: string; width: number; height: number } | null>(null)
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit')
  const [manualScale, setManualScale] = useState(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [extractingOcr, setExtractingOcr] = useState(false)
  const [backdrop, setBackdrop] = useState<BackdropTone>(readStoredBackdrop)
  const [hudAwake, setHudAwake] = useState(false)
  const [siblingPopoverOpen, setSiblingPopoverOpen] = useState(false)

  const siblings = useWorkspaceMediaSiblings({
    workspacePath,
    filePath: file.path,
    kind: 'image',
    treeNodes,
    operationContext,
    onSelectSibling,
  })

  useEffect(() => {
    setZoomMode('fit')
    setManualScale(1)
    setPan({ x: 0, y: 0 })
    setLoadError(false)
    setLightboxOpen(false)
    setSiblingPopoverOpen(false)
    renewedForKey.current = null
    latestLightboxPathRef.current = null
  }, [fileKey])

  // Pre-warm only the immediate adjacent ±1 image siblings so flipping feels instant without I/O storms.
  useEffect(() => {
    if (!workspacePath || !siblings.hasMultiple) return
    const len = siblings.siblings.length
    const prevEntry = siblings.siblings[(siblings.currentIndex - 1 + len) % len]
    const nextEntry = siblings.siblings[(siblings.currentIndex + 1) % len]
    const candidates = [nextEntry, prevEntry].filter((entry): entry is NonNullable<typeof entry> => (
      Boolean(entry && entry.path.toLowerCase() !== file.path.replace(/\\/gu, '/').toLowerCase())
    ))
    for (const candidate of candidates) {
      void loadCachedWorkspaceImagePreview({
        workspacePath,
        relativePath: candidate.path,
        context: operationContext,

      }).catch(() => { /* Pre-warm is best-effort. */ })
    }
  }, [file.path, operationContext, siblings.currentIndex, siblings.hasMultiple, siblings.siblings, workspacePath])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      setStageSize((current) => (
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height }
      ))
    }
    measure()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure)
      observer.observe(stage)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  useEffect(() => () => {
    if (hudIdleTimerRef.current) clearTimeout(hudIdleTimerRef.current)
  }, [])

  const wakeHud = useCallback(() => {
    const now = Date.now()
    if (hudIdleTimerRef.current && now - lastHudWakeAtRef.current < 200) {
      return
    }
    lastHudWakeAtRef.current = now
    setHudAwake(true)
    if (hudIdleTimerRef.current) clearTimeout(hudIdleTimerRef.current)
    hudIdleTimerRef.current = setTimeout(() => {
      hudIdleTimerRef.current = null
      if (!pointerOverChromeRef.current) {
        setHudAwake(false)
      }
    }, HUD_IDLE_MS)
  }, [])

  const sleepHud = useCallback(() => {
    pointerOverChromeRef.current = false
    lastHudWakeAtRef.current = 0
    if (hudIdleTimerRef.current) clearTimeout(hudIdleTimerRef.current)
    hudIdleTimerRef.current = null
    setHudAwake(false)
  }, [])

  const cachedPreview = workspacePath && !isSvg
    ? getCachedWorkspaceImagePreview(buildWorkspaceImageCacheKey(workspacePath, file.path))
    : undefined
  const activeNatural = naturalSize?.key === fileKey
    ? naturalSize
    : cachedPreview?.naturalWidth && cachedPreview?.naturalHeight
      ? { key: fileKey, width: cachedPreview.naturalWidth, height: cachedPreview.naturalHeight }
      : null
  const fitScale = useMemo(() => {
    if (!activeNatural || stageSize.width <= 0 || stageSize.height <= 0) return 1
    const availW = Math.max(80, stageSize.width - 32)
    const availH = Math.max(80, stageSize.height - 32)
    return Math.min(1, availW / activeNatural.width, availH / activeNatural.height)
  }, [activeNatural, stageSize.height, stageSize.width])

  const effectiveScale = zoomMode === 'fit' ? fitScale : manualScale
  const displayWidth = activeNatural ? Math.max(1, Math.round(activeNatural.width * effectiveScale)) : undefined
  const displayHeight = activeNatural ? Math.max(1, Math.round(activeNatural.height * effectiveScale)) : undefined
  const canPan = Boolean(
    displayWidth
    && displayHeight
    && stageSize.width > 0
    && stageSize.height > 0
    && (displayWidth > stageSize.width - 16 || displayHeight > stageSize.height - 16),
  )

  const clampPan = useCallback((nextX: number, nextY: number, scale: number) => {
    if (!activeNatural || stageSize.width <= 0 || stageSize.height <= 0) return { x: 0, y: 0 }
    const scaledW = activeNatural.width * scale
    const scaledH = activeNatural.height * scale
    const limitX = Math.max(0, (scaledW - stageSize.width) / 2 + 48)
    const limitY = Math.max(0, (scaledH - stageSize.height) / 2 + 48)
    return {
      x: Math.max(-limitX, Math.min(limitX, nextX)),
      y: Math.max(-limitY, Math.min(limitY, nextY)),
    }
  }, [activeNatural, stageSize.height, stageSize.width])

  const applyZoom = useCallback((nextScale: number) => {
    const clamped = clampScale(nextScale)
    setZoomMode('manual')
    setManualScale(clamped)
    setPan((current) => clampPan(current.x, current.y, clamped))
  }, [clampPan])

  const resetToFit = useCallback(() => {
    setZoomMode('fit')
    setPan({ x: 0, y: 0 })
  }, [])

  const toggleFitOrActual = useCallback(() => {
    if (zoomMode === 'fit') {
      applyZoom(1)
    } else {
      resetToFit()
    }
  }, [applyZoom, resetToFit, zoomMode])

  const cycleBackdrop = useCallback(() => {
    setBackdrop((current) => {
      const nextIndex = (BACKDROP_ORDER.indexOf(current) + 1) % BACKDROP_ORDER.length
      const next = BACKDROP_ORDER[nextIndex]!
      try {
        window.localStorage.setItem(BACKDROP_KEY, next)
      } catch {
        // Ignore storage write errors.
      }
      return next
    })
  }, [])

  const showOcrAction = Boolean(
    !isSvg
    && workspacePath
    && file.path
    && typeof window !== 'undefined'
    && typeof window.workbench?.extractWorkspaceOcrText === 'function',
  )

  useEffect(
    () => installHudRovingFallback(toolbarRef.current),
    [fileKey, siblings.hasMultiple],
  )

  const handleExtractOcr = useCallback(async () => {
    if (extractingOcr) return
    const workbench = window.workbench
    if (!workspacePath || !file.path || !workbench?.extractWorkspaceOcrText) {
      addToast({ message: t('codeViewer.toast.ocrUnavailable'), type: 'warning' })
      return
    }
    setExtractingOcr(true)
    try {
      const result = operationContext
        ? await workbench.extractWorkspaceOcrText(workspacePath, file.path, operationContext)
        : await workbench.extractWorkspaceOcrText(workspacePath, file.path)
      if (!result.ok || !result.outputRelativePath) {
        addToast({
          message: result.toolAvailable === false
            ? t('codeViewer.toast.ocrUnavailable')
            : t('codeViewer.toast.ocrFailed', {
                message: result.message || t('codeViewer.preview.unavailable.description'),
              }),
          type: result.toolAvailable === false ? 'warning' : 'error',
          duration: 5200,
        })
        return
      }
      addToast({
        message: t('codeViewer.toast.ocrCreated', { target: result.outputRelativePath }),
        type: 'success',
        duration: 4200,
      })
      openFileInWorksurface(result.outputRelativePath, 'files')
    } catch (error) {
      addToast({
        message: t('codeViewer.toast.ocrFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        type: 'error',
        duration: 5200,
      })
    } finally {
      setExtractingOcr(false)
    }
  }, [addToast, extractingOcr, file.path, openFileInWorksurface, operationContext, t, workspacePath])

  const backdropLabel = backdrop === 'checker'
    ? uiText('透明网格')
    : backdrop === 'dark'
      ? uiText('深色底')
      : backdrop === 'light'
        ? uiText('浅色底')
        : uiText('默认底')

  const metaSummary = [
    activeNatural ? `${activeNatural.width} × ${activeNatural.height}` : '',
    formatImageFormat(file),
    formatBytes(file.byteLength),
  ].filter(Boolean).join(' · ')

  useImperativeHandle(
    previewRef,
    () => ({
      getActions(): DocumentPreviewAction[] {
        const list: DocumentPreviewAction[] = []
        if (metaSummary) {
          list.push({ label: metaSummary, click: () => {}, disabled: true })
        }
        if (source) {
          list.push({
            label: uiText('大图与标注'),
            click: () => setLightboxOpen(true),
          })
        }
        if (showOcrAction) {
          list.push({
            label: extractingOcr ? t('codeViewer.action.extractingOcrText') : t('codeViewer.action.extractOcrText'),
            click: () => { void handleExtractOcr() },
            disabled: extractingOcr,
          })
        }
        list.push({
          label: `${uiText('切换背景底色')}（${backdropLabel}）`,
          click: cycleBackdrop,
        })
        return list
      },
    }),
    [backdropLabel, cycleBackdrop, extractingOcr, handleExtractOcr, metaSummary, showOcrAction, source, t, uiText],
  )

  const handleImageError = () => {
    if (source && parseWorkbenchMediaUrl(source) && onRefresh && renewedForKey.current !== fileKey) {
      renewedForKey.current = fileKey
      if (workspacePath) invalidateWorkspaceImagePreview(workspacePath, file.path)
      void Promise.resolve(onRefresh()).catch(() => setLoadError(true))
      return
    }
    setLoadError(true)
  }

  const handleStageWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.18 : 0.85
    applyZoom(effectiveScale * factor)
    wakeHud()
  }

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canPan) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: pan.x,
      baseY: pan.y,
      moved: false,
    }
    setDragging(true)
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
  }

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (Math.hypot(dx, dy) > 3) drag.moved = true
    setPan(clampPan(drag.baseX + dx, drag.baseY + dy, effectiveScale))
  }

  const handleStagePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch { /* ignore */ }
  }

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== stageRef.current) return
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      applyZoom(effectiveScale * 1.25)
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault()
      applyZoom(effectiveScale * 0.8)
    } else if (event.key === '0') {
      event.preventDefault()
      resetToFit()
    } else if (event.key === 'Enter' && source) {
      event.preventDefault()
      setLightboxOpen(true)
    } else if (canPan && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault()
      const step = 40
      const dx = event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0
      const dy = event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0
      setPan((current) => clampPan(current.x + dx, current.y + dy, effectiveScale))
    } else if (!canPan && siblings.hasMultiple && event.key === 'ArrowLeft') {
      event.preventDefault()
      siblings.goPrev()
    } else if (!canPan && siblings.hasMultiple && event.key === 'ArrowRight') {
      event.preventDefault()
      siblings.goNext()
    }
  }

  const lightboxItems = useMemo(() => {
    if (!source) return []
    const composerTarget = !expanded && sessionId ? { scope: 'main' as const, sessionId } : undefined
    const normalizedCurrent = file.path.replace(/\\/gu, '/').toLowerCase()
    const entries = siblings.hasMultiple
      ? siblings.siblings
      : [{ name: fileName, path: file.path, kind: 'image' as const, mimeType: file.mimeType }]

    return entries.map((entry) => {
      const isCurrent = entry.path.replace(/\\/gu, '/').toLowerCase() === normalizedCurrent
      const cached = !isCurrent && workspacePath
        ? getCachedWorkspaceImagePreview(buildWorkspaceImageCacheKey(workspacePath, entry.path))
        : undefined
      return buildWorkspaceImageLightboxItem({
        id: `workspace-image:${workspacePath}:${entry.path}`,
        artifact: {
          id: entry.path,
          kind: 'image',
          name: entry.name,
          path: entry.path,
          workspacePath,
          ...(isCurrent ? { byteLength: file.byteLength } : cached?.byteLength ? { byteLength: cached.byteLength } : {}),
        },
        source: workspacePath ? { workspacePath, relativePath: entry.path } : null,
        previewUrl: isCurrent ? source : cached?.src,
        composerTarget,
        onNotifyError: (message) => addToast({ message, type: 'error' }),
      })
    })
  }, [addToast, expanded, file.byteLength, file.mimeType, file.path, fileName, sessionId, siblings.hasMultiple, siblings.siblings, source, workspacePath])

  const zoomPercent = `${Math.round(effectiveScale * 100)}%`
  const hudVisible = hudAwake || zoomMode === 'manual' || siblingPopoverOpen
  const openExternal = () => {
    void actions.external({ workspacePath, relativePath: file.path })
  }

  const handleCloseLightbox = useCallback(() => {
    setLightboxOpen(false)
    const finalPath = latestLightboxPathRef.current
    latestLightboxPathRef.current = null
    if (finalPath && finalPath.replace(/\\/gu, '/').toLowerCase() !== file.path.replace(/\\/gu, '/').toLowerCase()) {
      onSelectSibling?.(finalPath)
    }
  }, [file.path, onSelectSibling])

  return (
    <div
      className="hbs-img-preview"
      data-screen-label="Files 图片舞台"
      onPointerEnter={wakeHud}
      onPointerMove={wakeHud}
      onPointerLeave={sleepHud}
    >
      <div
        ref={stageRef}
        className="hbs-img-preview__stage"
        role="region"
        tabIndex={0}
        aria-label={fileName}
        data-backdrop={backdrop}
        data-pannable={canPan ? 'true' : undefined}
        data-dragging={dragging ? 'true' : undefined}
        onWheel={handleStageWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onKeyDown={handleStageKeyDown}
      >
        {source && !loadError ? (
          <div
            className="hbs-img-preview__canvas"
            data-fit={zoomMode === 'fit' ? 'true' : undefined}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
          >
            <img
              src={source}
              alt={fileName}
              decoding="async"
              draggable={false}
              className="hbs-img-preview__img"
              data-fit={zoomMode === 'fit' ? 'true' : undefined}
              data-zoomable={zoomMode === 'fit' && !canPan ? 'true' : undefined}
              onClick={() => {
                if (zoomMode === 'fit' && !canPan && lightboxItems.length > 0) {
                  setLightboxOpen(true)
                }
              }}
              onDoubleClick={() => {
                if (zoomMode === 'manual') resetToFit()
              }}
              onLoad={(event) => {
                const img = event.currentTarget
                setLoadError(false)
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ key: fileKey, width: img.naturalWidth, height: img.naturalHeight })
                  if (workspacePath && !isSvg && source) {
                    seedWorkspaceImagePreviewCache({
                      workspacePath,
                      relativePath: file.path,
                      src: source,
                      byteLength: file.byteLength,
                      mimeType: file.mimeType,
                      lastModifiedAt: file.lastModifiedAt,
                      naturalWidth: img.naturalWidth,
                      naturalHeight: img.naturalHeight,

                    })
                    recordWorkspaceImageDimensions(
                      buildWorkspaceImageCacheKey(workspacePath, file.path),
                      img.naturalWidth,
                      img.naturalHeight,
                    )
                  }
                }
              }}
              onError={handleImageError}
              style={
                zoomMode === 'manual' && displayWidth && displayHeight
                  ? { width: `${displayWidth}px`, height: `${displayHeight}px` }
                  : zoomMode === 'fit' && isSvg && activeNatural?.width === 0
                    ? { width: 'min(100%, 480px)' }
                    : undefined
              }
            />
          </div>
        ) : (
          <div className="hbs-img-preview__empty" role="status">
            <div>{t('codeViewer.preview.unavailable.description')}</div>
            <div className="hbs-img-preview__empty-actions">
              {onRefresh && (
                <button
                  type="button"
                  className="hbs-img-preview__btn"
                  onClick={() => {
                    setLoadError(false)
                    renewedForKey.current = null
                    void onRefresh()
                  }}
                >
                  {t('codeViewer.action.retry')}
                </button>
              )}
              <button type="button" className="hbs-img-preview__btn" onClick={openExternal}>
                {t('codeViewer.action.openExternal')}
              </button>
            </div>
          </div>
        )}
      </div>

      {siblings.hasMultiple && (
        <>
          <button
            type="button"
            className="hbs-img-preview__nav hbs-img-preview__nav--prev"
            data-awake={hudAwake ? '1' : '0'}
            aria-label={uiText('上一张')}
            data-hbs-tooltip={uiText('上一张')} data-hbs-tooltip-shortcut="←"
            onPointerEnter={() => { pointerOverChromeRef.current = true; setHudAwake(true) }}
            onPointerLeave={() => { pointerOverChromeRef.current = false; wakeHud() }}
            onClick={siblings.goPrev}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          <button
            type="button"
            className="hbs-img-preview__nav hbs-img-preview__nav--next"
            data-awake={hudAwake ? '1' : '0'}
            aria-label={uiText('下一张')}
            data-hbs-tooltip={uiText('下一张')} data-hbs-tooltip-shortcut="→"
            onPointerEnter={() => { pointerOverChromeRef.current = true; setHudAwake(true) }}
            onPointerLeave={() => { pointerOverChromeRef.current = false; wakeHud() }}
            onClick={siblings.goNext}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        </>
      )}

      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label={uiText('图片预览操作')}
        className="hbs-img-preview__hud"
        data-awake={hudVisible ? '1' : '0'}
        onPointerEnter={() => { pointerOverChromeRef.current = true; setHudAwake(true) }}
        onPointerLeave={() => { pointerOverChromeRef.current = false; wakeHud() }}
        {...({ focusgroup: 'toolbar wrap' } as Record<string, unknown>)}
      >
        {siblings.hasMultiple && (
          <>
            <div className="hbs-img-preview__anchor">
              <button
                ref={siblingTriggerRef}
                type="button"
                className="hbs-img-preview__btn hbs-img-preview__count"
                aria-label={uiText('同目录图片导航')}
                aria-expanded={siblingPopoverOpen}
                data-hbs-tooltip={uiText('同目录图片列表')}
                onClick={() => setSiblingPopoverOpen((open) => !open)}
              >
                {siblings.currentIndex + 1} / {siblings.siblings.length}
              </button>
              {siblingPopoverOpen && (
                <SiblingMediaPopover
                  items={siblings.siblings}
                  currentIndex={siblings.currentIndex}
                  workspacePath={workspacePath}
                  operationContext={operationContext}
                  triggerRef={siblingTriggerRef}
                  onSelect={siblings.goTo}
                  onClose={() => setSiblingPopoverOpen(false)}
                />
              )}
            </div>
            <span className="hbs-img-preview__sep" role="separator" aria-orientation="vertical" />
          </>
        )}

        <div role="group" aria-label={uiText('缩放控制')} className="hbs-img-preview__group">
          <button
            type="button"
            className="hbs-img-preview__btn hbs-img-preview__btn--icon"
            aria-label={uiText('缩小')}
            data-hbs-tooltip={uiText('缩小')} data-hbs-tooltip-shortcut="-"
            aria-disabled={effectiveScale <= MIN_SCALE + 0.01 ? 'true' : undefined}
            onClick={() => { if (effectiveScale > MIN_SCALE + 0.01) applyZoom(effectiveScale * 0.8) }}
          >
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M5 12h14" />
            </svg>
          </button>
          <button
            type="button"
            className="hbs-img-preview__btn hbs-img-preview__zoom-pct"
            aria-label={uiText('切换 100% 与适应窗口')}
            aria-pressed={zoomMode === 'manual'}
            data-hbs-tooltip={zoomMode === 'fit' ? uiText('查看 100% 原始尺寸') : uiText('适应窗口')}
            onClick={toggleFitOrActual}
          >
            {zoomPercent}
          </button>
          <button
            type="button"
            className="hbs-img-preview__btn hbs-img-preview__btn--icon"
            aria-label={uiText('放大')}
            data-hbs-tooltip={uiText('放大')} data-hbs-tooltip-shortcut="+"
            aria-disabled={effectiveScale >= MAX_SCALE - 0.01 ? 'true' : undefined}
            onClick={() => { if (effectiveScale < MAX_SCALE - 0.01) applyZoom(effectiveScale * 1.25) }}
          >
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M5 12h14" />
              <path d="M12 5v14" />
            </svg>
          </button>
        </div>

        {lightboxItems.length > 0 && (
          <>
            <span className="hbs-img-preview__sep" role="separator" aria-orientation="vertical" />
            <button
              type="button"
              className="hbs-img-preview__btn hbs-img-preview__btn--icon"
              aria-label={uiText('大图与标注')}
              data-hbs-tooltip={uiText('大图与标注')}
              onClick={() => setLightboxOpen(true)}
            >
              <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 3h6v6" />
                <path d="M9 21H3v-6" />
                <path d="m21 3-7 7" />
                <path d="m3 21 7-7" />
              </svg>
            </button>
          </>
        )}
      </div>

      {lightboxOpen && lightboxItems.length > 0 && (
        <Suspense fallback={null}>
          <WorkbenchMediaLightbox
            items={lightboxItems}
            initialIndex={siblings.hasMultiple ? siblings.currentIndex : 0}
            screenLabel={uiText('图片预览')}
            hideOpenInWorkbench
            onActiveItemChange={(item) => {
              latestLightboxPathRef.current = item.workspaceSource?.relativePath ?? null
            }}
            onClose={handleCloseLightbox}
          />
        </Suspense>
      )}
    </div>
  )
}
