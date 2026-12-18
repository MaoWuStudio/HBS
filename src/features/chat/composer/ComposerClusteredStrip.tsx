// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { artifactFileContext } from '../attachments/deliveryPlayback'
import { Film, Music2 } from 'lucide-react'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { resolveInlinePreviewSource } from '@/features/files/components/fileViewerFormatting'
import type { ComposerTemplateSlots } from '@/frontends/default/templates/ComposerTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { focusOnPointerDownWithoutScroll, revealElementWithinScroller } from '@/lib/localScrollAlignment'
import { moveArrayItem } from './composerAttachmentOperations'
import './ComposerClusteredStrip.css'

function MediaThumbnail({ source, sessionId }: { source: ChatAttachmentSource; sessionId?: string | null }) {
  const [thumb, setThumb] = useState<string>()
  const { workspacePath, relativePath, media } = source
  const { revision, startSec, kind } = media!
  useEffect(() => {
    setThumb(undefined)
    if (kind !== 'video') return
    let live = true
    const video = document.createElement('video')
    video.muted = true
    video.preload = 'metadata'
    video.crossOrigin = 'anonymous'
    video.onloadedmetadata = () => { video.currentTime = startSec }
    video.onseeked = () => {
      if (!live || !video.videoWidth) return
      const canvas = document.createElement('canvas')
      canvas.width = 112
      canvas.height = Math.round(112 * video.videoHeight / video.videoWidth)
      try {
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)
        setThumb(canvas.toDataURL('image/jpeg', 0.85))
      } catch { /* The file icon still identifies the location. */ }
      video.removeAttribute('src')
    }
    const read = async () => {
      const host = window.workbench
      const file = { workspacePath, relativePath }
      const context = artifactFileContext(file, sessionId ?? undefined)
      const current = await host.getChatFileMetadata(file, context ?? undefined)
      if (!live || current?.revision !== revision) return
      const url = resolveInlinePreviewSource(await host.readWorkspaceFile(workspacePath, relativePath, context))
      if (!url || !live) return
      const checked = await host.getChatFileMetadata(file, context ?? undefined)
      if (live && checked?.revision === revision) video.src = url
    }
    void read().catch(() => {})
    return () => { live = false; video.removeAttribute('src') }
  }, [workspacePath, relativePath, revision, kind, startSec, sessionId])
  if (kind === 'audio') return <Music2 size={18} aria-hidden />
  return thumb ? <img src={thumb} width={44} height={27} alt="" /> : <Film size={18} aria-hidden />
}

export type ComposerClusterKind = 'anno' | 'rev' | 'img' | 'drop' | 'paste' | 'sel'

export interface ComposerClusterItemView {
  readonly id: string
  readonly kind: ComposerClusterKind
  readonly name: string
  readonly mediaSessionId?: string | null
  readonly mediaSource?: ChatAttachmentSource
  readonly storedMedia?: import('@shared/chat/chatAttachmentSource').ChatMediaLocation
  readonly subtitle?: string
  readonly previewUrl?: string
  readonly annotated?: boolean
  readonly hasFileIcon?: boolean
  readonly filePath?: string
  readonly pastedTitle?: string
  readonly pastedLineCount?: number
  readonly removeLabel: string
  readonly onPrimaryClick?: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onEdit?: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onExpandToTextarea?: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onRemove: (event: ReactMouseEvent<HTMLElement>) => void
}

export interface ComposerClusterGroupView {
  readonly kind: ComposerClusterKind
  /** Summary-only groups (`anno`, `rev`) render a compact disclosure pill opening the detail list. */
  readonly summaryOnly?: boolean
  readonly summaryLabel: string
  readonly summaryTitle: string
  readonly summaryOpen?: boolean
  readonly iconP1: string
  readonly iconP2?: string
  readonly copyAllLabel: string
  readonly removeGroupLabel: string
  readonly items: readonly ComposerClusterItemView[]
  readonly onSummaryClick?: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onCopyAll: (event: ReactMouseEvent<HTMLElement>) => void
  readonly onRemoveAll: (event: ReactMouseEvent<HTMLElement>) => void
}

export interface ComposerClusteredStripProps {
  readonly clusters: readonly ComposerClusterGroupView[]
  readonly iconMode?: '' | 'color' | 'mono'
  readonly FileIcon?: ComposerTemplateSlots['FileIcon']
  readonly onReorderClusterItems: (clusterKind: ComposerClusterKind, orderedIds: readonly string[]) => void
  readonly onReorderClusters?: (orderedKinds: readonly ComposerClusterKind[]) => void
  readonly onOpenContextMenu: (input: {
    readonly clientX: number
    readonly clientY: number
    readonly openedByKeyboard?: boolean
    readonly restoreFocusTo?: HTMLElement | null
    readonly target:
      | { readonly kind: 'item'; readonly clusterKind: ComposerClusterKind; readonly itemId: string }
      | { readonly kind: 'cluster'; readonly clusterKind: ComposerClusterKind }
  }) => void
}

const FADE_MASK_PX = 20
const DRAG_THRESHOLD_PX = 5

function splitFileName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1 || name.length - dot > 10) {
    return { stem: name, ext: '' }
  }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
}

function buildHorizontalMask(canStart: boolean, canEnd: boolean): string {
  if (!canStart && !canEnd) return 'none'
  if (canStart && canEnd) {
    return `linear-gradient(to right, transparent 0px, #000 ${FADE_MASK_PX}px, #000 calc(100% - ${FADE_MASK_PX}px), transparent 100%)`
  }
  if (canStart) {
    return `linear-gradient(to right, transparent 0px, #000 ${FADE_MASK_PX}px, #000 100%)`
  }
  return `linear-gradient(to right, #000 0px, #000 calc(100% - ${FADE_MASK_PX}px), transparent 100%)`
}

interface ActivePointerReorder {
  pointerId: number
  mode: 'item' | 'cluster'
  clusterKind: ComposerClusterKind
  itemId: string
  fromIndex: number
  startX: number
  startScrollLeft: number
  latestClientX: number
  moved: boolean
  insertSlot: number
  containerEl: HTMLElement
  captureEl: HTMLElement
  orderedIds: readonly string[]
}

export function ComposerClusteredStrip({
  clusters,
  iconMode,
  FileIcon,
  onReorderClusterItems,
  onReorderClusters,
  onOpenContextMenu,
}: ComposerClusteredStripProps) {
  const uiText = usePrototypeText()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [scrollState, setScrollState] = useState({ canStart: false, canEnd: false })
  const [liftedKey, setLiftedKey] = useState<{ key: string; dx: number } | null>(null)
  const [dropMarker, setDropMarker] = useState<{ x: number; y: number; h: number } | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const suppressClickIdRef = useRef<string | null>(null)
  const dragRef = useRef<ActivePointerReorder | null>(null)
  const autoScrollFrameRef = useRef<number | null>(null)
  const reorderFocusFrameRef = useRef<number | null>(null)
  const pointerFocusGuardRef = useRef(false)

  const cancelReorderFocus = useCallback(() => {
    if (reorderFocusFrameRef.current !== null) {
      cancelAnimationFrame(reorderFocusFrameRef.current)
      reorderFocusFrameRef.current = null
    }
  }, [])

  const announceOnce = useCallback((message: string) => {
    setAnnouncement('')
    requestAnimationFrame(() => {
      setAnnouncement(message)
    })
  }, [])

  const updateScrollAffordances = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const canStart = scroller.scrollLeft > 1
    const canEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1
    setScrollState((current) => (
      current.canStart === canStart && current.canEnd === canEnd
        ? current
        : { canStart, canEnd }
    ))
  }, [])

  const handleItemMouseDown = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.defaultPrevented) return
    pointerFocusGuardRef.current = true
    try {
      focusOnPointerDownWithoutScroll(event)
    } finally {
      pointerFocusGuardRef.current = false
    }
  }, [])

  const handleItemFocus = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    if (pointerFocusGuardRef.current) return
    if (event.currentTarget.matches?.(':focus-visible')) {
      revealElementWithinScroller(scrollerRef.current, event.currentTarget, 'x')
      updateScrollAffordances()
    }
  }, [updateScrollAffordances])

  const clusterSignature = clusters.map((cluster) => `${cluster.kind}:${cluster.items.map((item) => item.id).join(',')}`).join('|')

  useLayoutEffect(() => {
    updateScrollAffordances()
    const scroller = scrollerRef.current
    if (!scroller) return
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateScrollAffordances)
    observer?.observe(scroller)
    for (const child of Array.from(scroller.children)) {
      observer?.observe(child)
    }
    window.addEventListener('resize', updateScrollAffordances)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateScrollAffordances)
    }
  }, [clusterSignature, updateScrollAffordances])

  const stopDragCleanup = useCallback(() => {
    if (autoScrollFrameRef.current !== null) {
      cancelAnimationFrame(autoScrollFrameRef.current)
      autoScrollFrameRef.current = null
    }
    if (typeof document !== 'undefined') {
      delete document.documentElement.dataset.hbsComposerReordering
    }
    setLiftedKey(null)
    setDropMarker(null)
  }, [])

  useEffect(() => () => {
    stopDragCleanup()
    cancelReorderFocus()
  }, [stopDragCleanup, cancelReorderFocus])

  const evaluateDropSpot = useCallback((session: ActivePointerReorder) => {
    const children = Array.from(session.containerEl.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.reorderId),
    )
    if (children.length <= 1) {
      session.insertSlot = session.fromIndex
      setDropMarker(null)
      return
    }
    const scroller = scrollerRef.current
    const scrollDelta = (scroller?.scrollLeft ?? 0) - session.startScrollLeft
    const currentDx = session.latestClientX - session.startX + scrollDelta
    setLiftedKey({ key: `${session.mode}:${session.itemId}`, dx: session.latestClientX - session.startX })

    const containerRect = session.containerEl.getBoundingClientRect()
    const clampedX = Math.max(containerRect.left - 8, Math.min(session.latestClientX, containerRect.right + 8))

    const layoutRects = children.map((child, idx) => {
      const rect = child.getBoundingClientRect()
      if (idx === session.fromIndex) {
        const shift = session.latestClientX - session.startX
        return {
          left: rect.left - shift,
          right: rect.right - shift,
          top: rect.top,
          height: rect.height,
          midX: rect.left - shift + rect.width / 2,
        }
      }
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        height: rect.height,
        midX: rect.left + rect.width / 2,
      }
    })
    void currentDx

    let slot = layoutRects.length
    for (let idx = 0; idx < layoutRects.length; idx += 1) {
      if (clampedX < layoutRects[idx]!.midX) {
        slot = idx
        break
      }
    }
    session.insertSlot = slot

    if (slot === session.fromIndex || slot === session.fromIndex + 1) {
      setDropMarker(null)
      return
    }

    const prevRect = slot > 0 ? layoutRects[slot - 1] : undefined
    const nextRect = slot < layoutRects.length ? layoutRects[slot] : undefined
    const markerX = prevRect && nextRect
      ? (prevRect.right + nextRect.left) / 2
      : prevRect
        ? prevRect.right + 3
        : (nextRect?.left ?? containerRect.left) - 3
    const refRect = nextRect ?? prevRect!
    setDropMarker({
      x: Math.round(markerX),
      y: Math.round(refRect.top),
      h: Math.round(refRect.height),
    })
  }, [])

  const startAutoScrollLoop = useCallback(() => {
    if (autoScrollFrameRef.current !== null) return
    let lastTime = performance.now()
    const tick = (now: number) => {
      const session = dragRef.current
      const scroller = scrollerRef.current
      if (!session || !scroller) {
        autoScrollFrameRef.current = null
        return
      }
      const dt = Math.min(48, Math.max(0, now - lastTime))
      lastTime = now
      if (session.moved && scroller.scrollWidth > scroller.clientWidth) {
        const rect = scroller.getBoundingClientRect()
        const zone = Math.min(44, Math.floor(scroller.clientWidth / 3))
        let velocityPxPerSec = 0
        if (session.latestClientX < rect.left + zone) {
          const depth = Math.min(1.6, (rect.left + zone - session.latestClientX) / Math.max(1, zone))
          velocityPxPerSec = -320 * depth
        } else if (session.latestClientX > rect.right - zone) {
          const depth = Math.min(1.6, (session.latestClientX - (rect.right - zone)) / Math.max(1, zone))
          velocityPxPerSec = 320 * depth
        }
        if (velocityPxPerSec !== 0) {
          const before = scroller.scrollLeft
          scroller.scrollLeft += (velocityPxPerSec * dt) / 1000
          if (scroller.scrollLeft !== before) {
            updateScrollAffordances()
            evaluateDropSpot(session)
          }
        }
      }
      autoScrollFrameRef.current = requestAnimationFrame(tick)
    }
    autoScrollFrameRef.current = requestAnimationFrame(tick)
  }, [evaluateDropSpot, updateScrollAffordances])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const session = dragRef.current
      if (!session || event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      const captureEl = session.captureEl
      const pid = session.pointerId
      dragRef.current = null
      try { captureEl.releasePointerCapture?.(pid) } catch { /* noop */ }
      stopDragCleanup()
      announceOnce(uiText('已取消顺序调整'))
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [announceOnce, stopDragCleanup, uiText])

  const beginPointerReorder = (
    event: ReactPointerEvent<HTMLElement>,
    init: {
      mode: 'item' | 'cluster'
      clusterKind: ComposerClusterKind
      itemId: string
      fromIndex: number
      orderedIds: readonly string[]
      containerEl: HTMLElement | null
    },
  ) => {
    if (event.button !== 0 || dragRef.current || init.orderedIds.length <= 1 || !init.containerEl) return
    const target = event.target as HTMLElement | null
    if (
      target?.closest('.hbs-cluster-hover-btn, .hbs-cluster-pill__remove, .hbs-cluster-paste-card__expand, .hbs-cluster-rail-btn')
    ) {
      return
    }
    dragRef.current = {
      pointerId: event.pointerId,
      mode: init.mode,
      clusterKind: init.clusterKind,
      itemId: init.itemId,
      fromIndex: init.fromIndex,
      startX: event.clientX,
      startScrollLeft: scrollerRef.current?.scrollLeft ?? 0,
      latestClientX: event.clientX,
      moved: false,
      insertSlot: init.fromIndex,
      containerEl: init.containerEl,
      captureEl: event.currentTarget,
      orderedIds: init.orderedIds,
    }
  }

  const movePointerReorder = (event: ReactPointerEvent<HTMLElement>) => {
    const session = dragRef.current
    if (!session || session.pointerId !== event.pointerId) return
    session.latestClientX = event.clientX
    if (!session.moved) {
      if (Math.abs(event.clientX - session.startX) < DRAG_THRESHOLD_PX) return
      session.moved = true
      try { session.captureEl.setPointerCapture?.(event.pointerId) } catch { /* noop */ }
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.hbsComposerReordering = '1'
      }
      startAutoScrollLoop()
    }
    evaluateDropSpot(session)
  }

  const finishPointerReorder = (event: ReactPointerEvent<HTMLElement>, commit: boolean) => {
    const session = dragRef.current
    if (!session || session.pointerId !== event.pointerId) return
    dragRef.current = null
    try { session.captureEl.releasePointerCapture?.(event.pointerId) } catch { /* noop */ }
    stopDragCleanup()
    if (!session.moved) return

    suppressClickIdRef.current = `${session.mode}:${session.itemId}`
    setTimeout(() => {
      if (suppressClickIdRef.current === `${session.mode}:${session.itemId}`) {
        suppressClickIdRef.current = null
      }
    }, 80)

    if (!commit) return
    const targetIndex = session.insertSlot > session.fromIndex ? session.insertSlot - 1 : session.insertSlot
    if (targetIndex === session.fromIndex || targetIndex < 0 || targetIndex >= session.orderedIds.length) return

    const reordered = moveArrayItem(session.orderedIds, session.fromIndex, targetIndex)
    if (session.mode === 'item') {
      onReorderClusterItems(session.clusterKind, reordered)
      announceOnce(uiText('已移至第 {{pos}} 位（共 {{total}} 项）', { pos: targetIndex + 1, total: reordered.length }))
    } else {
      onReorderClusters?.(reordered as ComposerClusterKind[])
      announceOnce(uiText('已调整附件分组顺序'))
    }
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      event.preventDefault()
      scroller.scrollLeft += event.deltaY
      updateScrollAffordances()
    }
  }

  const stepScroll = (direction: -1 | 1) => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const delta = direction * Math.max(140, Math.round(scroller.clientWidth * 0.68))
    scroller.scrollBy({ left: delta, behavior: 'smooth' })
  }

  const handleItemKeyDown = (
    event: ReactKeyboardEvent<HTMLElement>,
    cluster: ComposerClusterGroupView,
    item: ComposerClusterItemView,
    itemIndex: number,
  ) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      event.stopPropagation()
      const rect = event.currentTarget.getBoundingClientRect()
      onOpenContextMenu({
        clientX: Math.round(rect.left + Math.min(24, rect.width / 2)),
        clientY: Math.round(rect.top),
        openedByKeyboard: true,
        restoreFocusTo: event.currentTarget,
        target: { kind: 'item', clusterKind: cluster.kind, itemId: item.id },
      })
      return
    }
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && cluster.items.length > 1) {
      event.preventDefault()
      event.stopPropagation()
      const delta = event.key === 'ArrowLeft' ? -1 : 1
      const targetIndex = itemIndex + delta
      if (targetIndex < 0 || targetIndex >= cluster.items.length) return
      const orderedIds = moveArrayItem(cluster.items.map((entry) => entry.id), itemIndex, targetIndex)
      const currentElement = event.currentTarget
      onReorderClusterItems(cluster.kind, orderedIds)
      announceOnce(
        uiText('已将 {{name}} 移至第 {{pos}} 位（共 {{total}} 项）', {
          name: item.name,
          pos: targetIndex + 1,
          total: orderedIds.length,
        }),
      )
      cancelReorderFocus()
      reorderFocusFrameRef.current = requestAnimationFrame(() => {
        reorderFocusFrameRef.current = null
        if (!currentElement.isConnected) return
        revealElementWithinScroller(scrollerRef.current, currentElement, 'x')
        updateScrollAffordances()
        currentElement.focus({ preventScroll: true })
      })
    }
  }

  const renderItem = (cluster: ComposerClusterGroupView, item: ComposerClusterItemView, index: number, itemsContainerGetter: () => HTMLElement | null) => {
    const media = item.mediaSource?.media ?? item.storedMedia
    const isMulti = cluster.items.length > 1
    const liftState = liftedKey?.key === `item:${item.id}` ? liftedKey : null
    const orderedIds = cluster.items.map((entry) => entry.id)

    const guardSuppressedClick = (handler?: (event: ReactMouseEvent<HTMLElement>) => void) => (event: ReactMouseEvent<HTMLElement>) => {
      if (suppressClickIdRef.current === `item:${item.id}`) {
        event.preventDefault()
        event.stopPropagation()
        suppressClickIdRef.current = null
        return
      }
      handler?.(event)
    }

    const openItemMenu = (event: ReactMouseEvent<HTMLElement>) => {
      cancelReorderFocus()
      event.preventDefault()
      event.stopPropagation()
      onOpenContextMenu({
        clientX: event.clientX,
        clientY: event.clientY,
        openedByKeyboard: false,
        restoreFocusTo: event.currentTarget,
        target: { kind: 'item', clusterKind: cluster.kind, itemId: item.id },
      })
    }

    if (item.kind === 'img') {
      const ariaLabel = isMulti
        ? uiText('第 {{index}} 张 · {{name}}', { index: index + 1, name: item.name })
        : item.name
      return (
        <div
          key={item.id}
          data-reorder-id={item.id}
          data-lifted={liftState ? '1' : undefined}
          className="hbs-cluster-item"
          style={liftState ? { translate: `${liftState.dx}px 0px` } as CSSProperties : undefined}
          onPointerDown={(event) => beginPointerReorder(event, {
            mode: 'item',
            clusterKind: cluster.kind,
            itemId: item.id,
            fromIndex: index,
            orderedIds,
            containerEl: itemsContainerGetter(),
          })}
          onPointerMove={movePointerReorder}
          onPointerUp={(event) => finishPointerReorder(event, true)}
          onPointerCancel={(event) => finishPointerReorder(event, false)}
          onContextMenu={openItemMenu}
        >
          <button
            type="button"
            className="hbs-cluster-img-card"
            aria-label={ariaLabel}
            title={isMulti ? `${index + 1}. ${item.name}` : item.name}
            onMouseDown={handleItemMouseDown}
            onClick={guardSuppressedClick(item.onPrimaryClick)}
            onKeyDown={(event) => handleItemKeyDown(event, cluster, item, index)}
            onFocus={handleItemFocus}
          >
            {item.previewUrl ? (
              <img src={item.previewUrl} alt="" className="hbs-cluster-img-card__thumb" draggable={false} />
            ) : (
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                <path d="m3 16 5-5 4 4 3-3 6 6M9 9h.01" />
              </svg>
            )}
            {isMulti && (
              <span aria-hidden="true" className="hbs-cluster-img-card__index">
                {index + 1}
              </span>
            )}
            {item.annotated && (
              <span aria-hidden="true" className="hbs-cluster-img-card__annotated">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                </svg>
              </span>
            )}
          </button>
          {item.onEdit && (
            <button
              type="button"
              className="hbs-cluster-hover-btn hbs-cluster-hover-btn--edit"
              aria-label={uiText('编辑')}
              data-hbs-tooltip={uiText('编辑')}
              onClick={item.onEdit}
            >
              <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z" />
                <path d="m15 5 4 4" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="hbs-cluster-hover-btn hbs-cluster-hover-btn--remove"
            aria-label={item.removeLabel}
            data-hbs-tooltip={item.removeLabel}
            onClick={item.onRemove}
          >
            <svg aria-hidden="true" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      )
    }

    if (item.kind === 'paste') {
      return (
        <div
          key={item.id}
          data-reorder-id={item.id}
          data-lifted={liftState ? '1' : undefined}
          className="hbs-cluster-item hbs-cluster-brick hbs-cluster-brick--paste"
          style={liftState ? { translate: `${liftState.dx}px 0px` } as CSSProperties : undefined}
          onPointerDown={(event) => beginPointerReorder(event, {
            mode: 'item',
            clusterKind: cluster.kind,
            itemId: item.id,
            fromIndex: index,
            orderedIds,
            containerEl: itemsContainerGetter(),
          })}
          onPointerMove={movePointerReorder}
          onPointerUp={(event) => finishPointerReorder(event, true)}
          onPointerCancel={(event) => finishPointerReorder(event, false)}
          onContextMenu={openItemMenu}
        >
          <span aria-hidden="true" className="hbs-cluster-brick__icon">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7V5a2 2 0 0 1 2-2h2" />
              <path d="M17 3h2a2 2 0 0 1 2 2v2" />
              <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
              <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
              <line x1="8" y1="9" x2="16" y2="9" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="13" y2="17" />
            </svg>
          </span>
          <div className="hbs-cluster-brick__col">
            <button
              type="button"
              className="hbs-cluster-brick__primary"
              title={item.name}
              onMouseDown={handleItemMouseDown}
              onClick={guardSuppressedClick(item.onPrimaryClick)}
              onKeyDown={(event) => handleItemKeyDown(event, cluster, item, index)}
              onFocus={handleItemFocus}
            >
              <span className="hbs-cluster-paste-card__title">
                {item.pastedTitle || item.name}
              </span>
              {Boolean(item.pastedLineCount) && (
                <span className="hbs-cluster-paste-card__lines">
                  {uiText('{{count}} 行', { count: item.pastedLineCount ?? 1 })}
                </span>
              )}
            </button>
            {item.onExpandToTextarea && (
              <button
                type="button"
                className="hbs-cluster-paste-card__expand"
                onClick={item.onExpandToTextarea}
              >
                <span>{uiText('在文本框中显示')}</span>
                <span aria-hidden="true">›</span>
              </button>
            )}
          </div>
          <button
            type="button"
            className="hbs-cluster-hover-btn hbs-cluster-hover-btn--remove"
            aria-label={item.removeLabel}
            data-hbs-tooltip={item.removeLabel}
            onClick={item.onRemove}
          >
            <svg aria-hidden="true" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      )
    }

    const { stem, ext } = splitFileName(item.name)
    return (
      <div
        key={item.id}
        data-reorder-id={item.id}
        data-lifted={liftState ? '1' : undefined}
        className="hbs-cluster-item"
        style={liftState ? { translate: `${liftState.dx}px 0px` } as CSSProperties : undefined}
        onPointerDown={(event) => beginPointerReorder(event, {
          mode: 'item',
          clusterKind: cluster.kind,
          itemId: item.id,
          fromIndex: index,
          orderedIds,
          containerEl: itemsContainerGetter(),
        })}
        onPointerMove={movePointerReorder}
        onPointerUp={(event) => finishPointerReorder(event, true)}
        onPointerCancel={(event) => finishPointerReorder(event, false)}
        onContextMenu={openItemMenu}
      >
        <div
          role="button"
          tabIndex={0}
          className="hbs-cluster-brick"
          data-media-location={media ? 'true' : undefined}
          aria-label={media ? item.name + ' · ' + item.subtitle : undefined}
          title={item.subtitle ? `${item.name} · ${item.subtitle}` : item.name}
          onMouseDown={handleItemMouseDown}
          onClick={guardSuppressedClick(item.onPrimaryClick)}
          onFocus={handleItemFocus}
          onKeyDown={(event) => {
            if (event.target === event.currentTarget && !event.altKey && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              item.onPrimaryClick?.(event as unknown as ReactMouseEvent<HTMLElement>)
              return
            }
            handleItemKeyDown(event, cluster, item, index)
          }}
        >
          {media ? <>
            {item.mediaSource ? <MediaThumbnail source={item.mediaSource} sessionId={item.mediaSessionId} />
              : media.kind === 'video' ? <Film size={14} aria-hidden /> : <Music2 size={14} aria-hidden />}
            <span>{uiText(media.endSec === undefined ? '时刻' : '片段')}</span>
            {item.name}
          </> : <><span aria-hidden="true" className="hbs-cluster-brick__icon">
            {item.hasFileIcon && FileIcon ? (
              <span className="sc-host" data-sc-name="鸿宝书 文件图标" style={{ flex: 'none', display: 'inline-flex' }}>
                {FileIcon({ kind: 'file', path: item.filePath ?? item.name, size: '16', mode: iconMode })}
              </span>
            ) : (
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d={cluster.iconP1} />
                {cluster.iconP2 ? <path d={cluster.iconP2} /> : null}
              </svg>
            )}
          </span>
          <span className="hbs-cluster-brick__col">
            <span className="hbs-cluster-filename">
              <span className="hbs-cluster-filename__stem">{stem}</span>
              {ext ? <span className="hbs-cluster-filename__ext">{ext}</span> : null}
            </span>
            {item.subtitle && (
              <span className="hbs-cluster-brick__meta">{item.subtitle}</span>
            )}
          </span></>}
        </div>
        <button
          type="button"
          className="hbs-cluster-hover-btn hbs-cluster-hover-btn--remove"
          aria-label={item.removeLabel}
          data-hbs-tooltip={item.removeLabel}
          onClick={(event) => {
            event.stopPropagation()
            item.onRemove(event)
          }}
        >
          <svg aria-hidden="true" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
    )
  }

  const orderedClusterKinds = clusters.map((cluster) => cluster.kind)

  return (
    <div className="hbs-composer-strip" data-hbs-attachment-layout="clustered">
      <p role="status" className="hbs-visually-hidden">
        {announcement}
      </p>

      {scrollState.canStart && (
        <button
          type="button"
          className="hbs-composer-strip__edge hbs-composer-strip__edge--start"
          aria-label={uiText('向左滚动附件')}
          data-hbs-tooltip={uiText('向左滚动附件')}
          onClick={() => stepScroll(-1)}
        >
          <span aria-hidden="true" className="hbs-composer-strip__edge-pill">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </span>
        </button>
      )}

      <div
        ref={scrollerRef}
        className="hbs-composer-strip__scroller"
        onScroll={updateScrollAffordances}
        onWheel={handleWheel}
        style={{
          maskImage: buildHorizontalMask(scrollState.canStart, scrollState.canEnd),
          WebkitMaskImage: buildHorizontalMask(scrollState.canStart, scrollState.canEnd),
        } as CSSProperties}
      >
        {clusters.map((cluster, clusterIndex) => {
          const clusterLift = liftedKey?.key === `cluster:${cluster.kind}` ? liftedKey : null
          const openClusterMenu = (event: ReactMouseEvent<HTMLElement>) => {
            cancelReorderFocus()
            event.preventDefault()
            event.stopPropagation()
            onOpenContextMenu({
              clientX: event.clientX,
              clientY: event.clientY,
              openedByKeyboard: false,
              restoreFocusTo: event.currentTarget,
              target: { kind: 'cluster', clusterKind: cluster.kind },
            })
          }

          if (cluster.summaryOnly) {
            return (
              <div
                key={cluster.kind}
                data-reorder-id={cluster.kind}
                data-cluster-kind={cluster.kind}
                data-lifted={clusterLift ? '1' : undefined}
                className="hbs-cluster-item"
                style={clusterLift ? { translate: `${clusterLift.dx}px 0px` } as CSSProperties : undefined}
                onContextMenu={openClusterMenu}
              >
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={Boolean(cluster.summaryOpen)}
                  title={cluster.summaryTitle}
                  className="hbs-cluster-brick hbs-cluster-brick--summary"
                  style={{
                    background: cluster.summaryOpen ? 'var(--selected)' : 'var(--surface-2)',
                    borderColor: cluster.summaryOpen ? 'var(--border-strong)' : 'var(--border-subtle)',
                  }}
                  onMouseDown={handleItemMouseDown}
                  onClick={cluster.onSummaryClick}
                  onFocus={handleItemFocus}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault()
                      cluster.onSummaryClick?.(event as unknown as ReactMouseEvent<HTMLElement>)
                    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault()
                      const rect = event.currentTarget.getBoundingClientRect()
                      onOpenContextMenu({
                        clientX: Math.round(rect.left + 16),
                        clientY: Math.round(rect.top),
                        openedByKeyboard: true,
                        restoreFocusTo: event.currentTarget,
                        target: { kind: 'cluster', clusterKind: cluster.kind },
                      })
                    }
                  }}
                >
                  <span aria-hidden="true" className={`hbs-cluster-brick__icon${cluster.kind === 'anno' ? ' hbs-cluster-brick__icon--accent' : ''}`}>
                    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <path d={cluster.iconP1} />
                      {cluster.iconP2 ? <path d={cluster.iconP2} /> : null}
                    </svg>
                  </span>
                  <span className="hbs-cluster-brick__col">
                    <span className="hbs-cluster-filename">
                      <span className="hbs-cluster-filename__stem">{cluster.summaryLabel}</span>
                    </span>
                    <span className="hbs-cluster-brick__meta">
                      {cluster.summaryOpen ? uiText('收起详情清单') : uiText('展开查看清单')}
                    </span>
                  </span>
                </div>
                {cluster.items.length > 1 && (
                  <button
                    type="button"
                    className="hbs-cluster-hover-btn hbs-cluster-hover-btn--edit"
                    aria-label={cluster.copyAllLabel}
                    data-hbs-tooltip={cluster.copyAllLabel}
                    onClick={(event) => {
                      event.stopPropagation()
                      cluster.onCopyAll(event)
                    }}
                  >
                    <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </button>
                )}
                <button
                  type="button"
                  className="hbs-cluster-hover-btn hbs-cluster-hover-btn--remove"
                  aria-label={cluster.removeGroupLabel}
                  data-hbs-tooltip={cluster.removeGroupLabel}
                  onClick={(event) => {
                    event.stopPropagation()
                    cluster.onRemoveAll(event)
                  }}
                >
                  <svg aria-hidden="true" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>
            )
          }

          if (cluster.items.length === 1) {
            return (
              <div
                key={cluster.kind}
                data-reorder-id={cluster.kind}
                data-cluster-kind={cluster.kind}
                data-lifted={clusterLift ? '1' : undefined}
                style={clusterLift ? { translate: `${clusterLift.dx}px 0px`, flex: 'none' } as CSSProperties : { flex: 'none' }}
                onPointerDown={(event) => beginPointerReorder(event, {
                  mode: 'cluster',
                  clusterKind: cluster.kind,
                  itemId: cluster.kind,
                  fromIndex: clusterIndex,
                  orderedIds: orderedClusterKinds,
                  containerEl: scrollerRef.current,
                })}
                onPointerMove={movePointerReorder}
                onPointerUp={(event) => finishPointerReorder(event, true)}
                onPointerCancel={(event) => finishPointerReorder(event, false)}
              >
                {renderItem(cluster, cluster.items[0]!, 0, () => null)}
              </div>
            )
          }

          let trayItemsRef: HTMLDivElement | null = null

          return (
            <div
              key={cluster.kind}
              data-reorder-id={cluster.kind}
              data-cluster-kind={cluster.kind}
              data-lifted={clusterLift ? '1' : undefined}
              role="group"
              aria-label={cluster.summaryLabel}
              className="hbs-cluster-tray"
              style={clusterLift ? { translate: `${clusterLift.dx}px 0px` } as CSSProperties : undefined}
              onContextMenu={openClusterMenu}
            >
              <div
                ref={(node) => { trayItemsRef = node }}
                className="hbs-cluster-tray__items"
              >
                {cluster.items.map((item, idx) => renderItem(cluster, item, idx, () => trayItemsRef))}
              </div>
              <div
                className="hbs-cluster-tray__rail"
                onPointerDown={(event) => beginPointerReorder(event, {
                  mode: 'cluster',
                  clusterKind: cluster.kind,
                  itemId: cluster.kind,
                  fromIndex: clusterIndex,
                  orderedIds: orderedClusterKinds,
                  containerEl: scrollerRef.current,
                })}
                onPointerMove={movePointerReorder}
                onPointerUp={(event) => finishPointerReorder(event, true)}
                onPointerCancel={(event) => finishPointerReorder(event, false)}
              >
                <button
                  type="button"
                  className="hbs-cluster-rail-btn"
                  aria-label={cluster.copyAllLabel}
                  data-hbs-tooltip={cluster.copyAllLabel}
                  onClick={cluster.onCopyAll}
                >
                  <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="hbs-cluster-rail-btn"
                  aria-label={cluster.removeGroupLabel}
                  data-hbs-tooltip={cluster.removeGroupLabel}
                  onClick={cluster.onRemoveAll}
                >
                  <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {scrollState.canEnd && (
        <button
          type="button"
          className="hbs-composer-strip__edge hbs-composer-strip__edge--end"
          aria-label={uiText('向右滚动附件')}
          data-hbs-tooltip={uiText('向右滚动附件')}
          onClick={() => stepScroll(1)}
        >
          <span aria-hidden="true" className="hbs-composer-strip__edge-pill">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </span>
        </button>
      )}

      {dropMarker && (
        <div
          aria-hidden="true"
          className="hbs-composer-drop-marker"
          style={{
            left: `${dropMarker.x}px`,
            top: `${dropMarker.y}px`,
            height: `${dropMarker.h}px`,
          }}
        />
      )}
    </div>
  )
}
