// SPDX-License-Identifier: MPL-2.0
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { ModelSelectorChannelBarSide } from './modelSelectorPreferences'

export interface ModelChannelBarItem {
  readonly id: string
  readonly name: string
  readonly kind?: 'api' | 'subscription' | 'local'
  readonly active: boolean
  readonly sampleModel?: string
}

export interface ModelChannelBarProps {
  readonly items: readonly ModelChannelBarItem[]
  readonly side: ModelSelectorChannelBarSide
  readonly cardRef: RefObject<HTMLDivElement | null>
  readonly fallbackAnchor: Readonly<{ right: number; bottom: number; width: number }>
  readonly onSelectChannel: (channelId: string) => void
  readonly onChangeSide: (side: ModelSelectorChannelBarSide) => void
  readonly onReorderChannels: (orderedIds: readonly string[]) => void
}

const GAP = 6
const HORIZONTAL_HEIGHT = 38
const VERTICAL_WIDTH = 44
const FADE_PX = 18
const SCROLL_STEP = 104
const DRAG_THRESHOLD_PX = 5

function resolveFittingSide(
  preferred: ModelSelectorChannelBarSide,
  rect: DOMRect,
): ModelSelectorChannelBarSide {
  if (rect.width <= 0 && rect.height <= 0) return preferred
  const fits = (candidate: ModelSelectorChannelBarSide): boolean => {
    if (candidate === 'top') return rect.top >= HORIZONTAL_HEIGHT + GAP + 4
    if (candidate === 'left') return rect.left >= VERTICAL_WIDTH + GAP + 4
    return window.innerWidth - rect.right >= VERTICAL_WIDTH + GAP + 4
  }
  if (fits(preferred)) return preferred
  const fallbacks: readonly ModelSelectorChannelBarSide[] = ['top', 'left', 'right']
  return fallbacks.find(fits) ?? preferred
}

function buildFadeMask(
  horizontal: boolean,
  canStart: boolean,
  canEnd: boolean,
): string {
  if (!canStart && !canEnd) return 'none'
  const direction = horizontal ? 'to right' : 'to bottom'
  if (canStart && canEnd) {
    return `linear-gradient(${direction}, transparent 0px, #000 ${FADE_PX}px, #000 calc(100% - ${FADE_PX}px), transparent 100%)`
  }
  if (canStart) {
    return `linear-gradient(${direction}, transparent 0px, #000 ${FADE_PX}px, #000 100%)`
  }
  return `linear-gradient(${direction}, #000 0px, #000 calc(100% - ${FADE_PX}px), transparent 100%)`
}

function moveItem<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length) {
    return [...list]
  }
  const next = [...list]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved!)
  return next
}

export function ModelChannelBar({
  items,
  side,
  cardRef,
  fallbackAnchor,
  onSelectChannel,
  onChangeSide,
  onReorderChannels,
}: ModelChannelBarProps) {
  const uiText = usePrototypeText()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [previewSide, setPreviewSide] = useState<ModelSelectorChannelBarSide | null>(null)
  const [dockDragging, setDockDragging] = useState(false)
  const [draggingChannelId, setDraggingChannelId] = useState<string | null>(null)
  const [previewOrderIds, setPreviewOrderIds] = useState<readonly string[] | null>(null)
  const [cardBounds, setCardBounds] = useState<DOMRect | null>(null)
  const [scrollState, setScrollState] = useState({ canStart: false, canEnd: false })
  const suppressClickChannelRef = useRef<string | null>(null)

  const dockDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    moved: boolean
    latestSide: ModelSelectorChannelBarSide
  } | null>(null)

  const reorderDragRef = useRef<{
    pointerId: number
    channelId: string
    startX: number
    startY: number
    moved: boolean
    initialIds: readonly string[]
    latestIds: readonly string[]
  } | null>(null)

  const orderedItems = useMemo(() => {
    if (!previewOrderIds) return items
    const byId = new Map(items.map((item) => [item.id, item]))
    const mapped = previewOrderIds
      .map((id) => byId.get(id))
      .filter((item): item is ModelChannelBarItem => Boolean(item))
    const missing = items.filter((item) => !previewOrderIds.includes(item.id))
    return [...mapped, ...missing]
  }, [items, previewOrderIds])

  const requestedSide = previewSide ?? side
  const effectiveSide = useMemo(
    () => (cardBounds ? resolveFittingSide(requestedSide, cardBounds) : requestedSide),
    [cardBounds, requestedSide],
  )
  const horizontal = effectiveSide === 'top'

  const measureCard = useCallback(() => {
    const element = cardRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    setCardBounds((current) => (
      current
      && current.left === rect.left
      && current.top === rect.top
      && current.width === rect.width
      && current.height === rect.height
        ? current
        : rect
    ))
  }, [cardRef])

  const updateScrollAffordances = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const canStart = horizontal
      ? scroller.scrollLeft > 1
      : scroller.scrollTop > 1
    const canEnd = horizontal
      ? scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1
      : scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1
    setScrollState((current) => (
      current.canStart === canStart && current.canEnd === canEnd
        ? current
        : { canStart, canEnd }
    ))
  }, [horizontal])

  useLayoutEffect(() => {
    measureCard()
    updateScrollAffordances()
    const card = cardRef.current
    const scroller = scrollerRef.current
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => {
          measureCard()
          updateScrollAffordances()
        })
    if (card) observer?.observe(card)
    if (scroller) observer?.observe(scroller)
    const onWindowResize = () => {
      measureCard()
      updateScrollAffordances()
    }
    window.addEventListener('resize', onWindowResize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', onWindowResize)
    }
  }, [cardRef, effectiveSide, items.length, measureCard, updateScrollAffordances])

  useEffect(() => {
    if (!dockDragging && !draggingChannelId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      dockDragRef.current = null
      reorderDragRef.current = null
      setDockDragging(false)
      setPreviewSide(null)
      setDraggingChannelId(null)
      setPreviewOrderIds(null)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [dockDragging, draggingChannelId])

  const scrollByDelta = (delta: number) => {
    const scroller = scrollerRef.current
    if (!scroller) return
    if (horizontal) {
      scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, scroller.scrollLeft + delta))
    } else {
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + delta))
    }
    updateScrollAffordances()
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
    if (!delta) return
    event.stopPropagation()
    scrollByDelta(delta)
  }

  const resolveDockSideFromPointer = (clientX: number, clientY: number, startX: number, startY: number): ModelSelectorChannelBarSide => {
    const rect = cardRef.current?.getBoundingClientRect()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      const candidates: Array<{ side: ModelSelectorChannelBarSide; distance: number }> = [
        { side: 'top', distance: Math.hypot(clientX - (rect.left + rect.width / 2), clientY - (rect.top - HORIZONTAL_HEIGHT / 2 - GAP)) },
        { side: 'left', distance: Math.hypot(clientX - (rect.left - VERTICAL_WIDTH / 2 - GAP), clientY - (rect.top + rect.height / 2)) },
        { side: 'right', distance: Math.hypot(clientX - (rect.right + VERTICAL_WIDTH / 2 + GAP), clientY - (rect.top + rect.height / 2)) },
      ]
      candidates.sort((left, right) => left.distance - right.distance)
      for (const candidate of candidates) {
        if (resolveFittingSide(candidate.side, rect) === candidate.side) {
          return candidate.side
        }
      }
      return candidates[0]!.side
    }
    const dx = clientX - startX
    const dy = clientY - startY
    if (dy < -12 && Math.abs(dy) >= Math.abs(dx)) return 'top'
    if (dx < -12) return 'left'
    if (dx > 12) return 'right'
    return side
  }

  const handleGripPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointer events in tests may not register active pointer capture.
    }
    dockDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      latestSide: side,
    }
  }

  const handleGripPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const state = dockDragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    const distance = Math.hypot(event.clientX - state.startX, event.clientY - state.startY)
    if (!state.moved && distance < DRAG_THRESHOLD_PX) return
    state.moved = true
    setDockDragging(true)
    const nextSide = resolveDockSideFromPointer(event.clientX, event.clientY, state.startX, state.startY)
    state.latestSide = nextSide
    setPreviewSide(nextSide)
  }

  const finishGripPointer = (event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) => {
    const state = dockDragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    dockDragRef.current = null
    setDockDragging(false)
    setPreviewSide(null)
    if (commit) {
      if (state.moved) {
        onChangeSide(state.latestSide)
      } else {
        const order: readonly ModelSelectorChannelBarSide[] = ['top', 'left', 'right']
        const next = order[(order.indexOf(effectiveSide) + 1) % order.length]!
        onChangeSide(cardBounds ? resolveFittingSide(next, cardBounds) : next)
      }
    }
  }

  const handleChannelPointerDown = (channelId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || items.length <= 1) return
    const initialIds = items.map((item) => item.id)
    reorderDragRef.current = {
      pointerId: event.pointerId,
      channelId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      initialIds,
      latestIds: initialIds,
    }
  }

  const handleChannelPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const state = reorderDragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    const axisDelta = horizontal
      ? Math.abs(event.clientX - state.startX)
      : Math.abs(event.clientY - state.startY)
    if (!state.moved && axisDelta < DRAG_THRESHOLD_PX) return
    if (!state.moved) {
      state.moved = true
      setDraggingChannelId(state.channelId)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Ignore synthetic test pointers without active pointer table entries.
      }
    }
    const scroller = scrollerRef.current
    if (!scroller) return
    const buttons = [...scroller.querySelectorAll<HTMLElement>('[data-channel-id]')]
    if (buttons.length <= 1) return

    const currentIds = state.latestIds
    const fromIndex = currentIds.indexOf(state.channelId)
    if (fromIndex < 0) return

    let targetIndex = buttons.length - 1
    for (let index = 0; index < buttons.length; index++) {
      const rect = buttons[index]!.getBoundingClientRect()
      const midpoint = horizontal
        ? (rect.width > 0 ? rect.left + rect.width / 2 : index * 38 + 19)
        : (rect.height > 0 ? rect.top + rect.height / 2 : index * 38 + 19)
      const cursor = horizontal ? event.clientX : event.clientY
      if (cursor < midpoint) {
        targetIndex = index
        break
      }
    }
    const nextIds = moveItem(currentIds, fromIndex, targetIndex)
    state.latestIds = nextIds
    setPreviewOrderIds(nextIds)
  }

  const finishChannelPointer = (event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) => {
    const state = reorderDragRef.current
    if (!state || state.pointerId !== event.pointerId) return
    reorderDragRef.current = null
    setDraggingChannelId(null)
    setPreviewOrderIds(null)
    if (state.moved) {
      suppressClickChannelRef.current = state.channelId
      if (commit) {
        onReorderChannels(state.latestIds)
      }
    }
  }

  const handleChannelKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!event.altKey || items.length <= 1) return
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown'
    if (!backward && !forward) return
    event.preventDefault()
    event.stopPropagation()
    const targetIndex = backward ? Math.max(0, index - 1) : Math.min(orderedItems.length - 1, index + 1)
    if (targetIndex === index) return
    onReorderChannels(moveItem(orderedItems.map((item) => item.id), index, targetIndex))
  }

  if (orderedItems.length === 0) return null

  const measured = Boolean(cardBounds && (cardBounds.width > 0 || cardBounds.height > 0))
  const fallbackWidth = fallbackAnchor.width || 236
  const fallbackHeight = 142
  const barStyle: CSSProperties = measured && cardBounds
    ? effectiveSide === 'top'
      ? {
          position: 'fixed',
          left: `${cardBounds.left}px`,
          bottom: `${window.innerHeight - cardBounds.top + GAP}px`,
          width: `${cardBounds.width}px`,
          height: `${HORIZONTAL_HEIGHT}px`,
        }
      : effectiveSide === 'left'
        ? {
            position: 'fixed',
            left: `${cardBounds.left - VERTICAL_WIDTH - GAP}px`,
            top: `${cardBounds.top}px`,
            width: `${VERTICAL_WIDTH}px`,
            height: `${cardBounds.height}px`,
          }
        : {
            position: 'fixed',
            left: `${cardBounds.right + GAP}px`,
            top: `${cardBounds.top}px`,
            width: `${VERTICAL_WIDTH}px`,
            height: `${cardBounds.height}px`,
          }
    : effectiveSide === 'top'
      ? {
          position: 'fixed',
          right: `${fallbackAnchor.right}px`,
          bottom: `${fallbackAnchor.bottom + fallbackHeight + GAP}px`,
          width: `${fallbackWidth}px`,
          height: `${HORIZONTAL_HEIGHT}px`,
        }
      : effectiveSide === 'left'
        ? {
            position: 'fixed',
            right: `${fallbackAnchor.right + fallbackWidth + GAP}px`,
            bottom: `${fallbackAnchor.bottom}px`,
            width: `${VERTICAL_WIDTH}px`,
            height: `${fallbackHeight}px`,
          }
        : {
            position: 'fixed',
            right: `${Math.max(0, fallbackAnchor.right - VERTICAL_WIDTH - GAP)}px`,
            bottom: `${fallbackAnchor.bottom}px`,
            width: `${VERTICAL_WIDTH}px`,
            height: `${fallbackHeight}px`,
          }

  const maskImage = buildFadeMask(horizontal, scrollState.canStart, scrollState.canEnd)
  const badgeLabel = (kind?: ModelChannelBarItem['kind']) => (
    kind === 'api'
      ? 'API'
      : kind === 'subscription'
        ? uiText('订阅')
        : kind === 'local'
          ? uiText('本地')
          : ''
  )

  return (
    <div
      role="listbox"
      aria-label={uiText('渠道栏')}
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      data-model-channel-bar=""
      data-dock-side={effectiveSide}
      data-dock-dragging={dockDragging ? 'true' : undefined}
      data-channel-reordering={draggingChannelId ? 'true' : undefined}
      onWheel={handleWheel}
      className={`hbs-channel-bar hbs-channel-bar--${effectiveSide}`}
      style={{ ...barStyle, zIndex: 120 }}
    >
      <button
        type="button"
        data-channel-bar-grip=""
        aria-label={uiText('拖动或切换渠道栏停靠位置')}
        data-hbs-tooltip={uiText('拖动停靠到顶部、左侧或右侧（点击可切换）')} aria-description={uiText('拖动停靠到顶部、左侧或右侧（点击可切换）')}
        onPointerDown={handleGripPointerDown}
        onPointerMove={handleGripPointerMove}
        onPointerUp={(event) => finishGripPointer(event, true)}
        onPointerCancel={(event) => finishGripPointer(event, false)}
        className="hbs-channel-bar__grip"
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <circle cx="2.5" cy="2.5" r="1" />
          <circle cx="6" cy="2.5" r="1" />
          <circle cx="9.5" cy="2.5" r="1" />
          <circle cx="2.5" cy="6" r="1" />
          <circle cx="6" cy="6" r="1" />
          <circle cx="9.5" cy="6" r="1" />
          <circle cx="2.5" cy="9.5" r="1" />
          <circle cx="6" cy="9.5" r="1" />
          <circle cx="9.5" cy="9.5" r="1" />
        </svg>
      </button>

      <div className="hbs-channel-bar__viewport">
        {scrollState.canStart && (
          <button
            type="button"
            data-channel-bar-scroll="start"
            aria-label={uiText(horizontal ? '向左滚动渠道' : '向上滚动渠道')}
            onClick={(event) => {
              event.stopPropagation()
              scrollByDelta(-SCROLL_STEP)
            }}
            className="hbs-channel-bar__arrow hbs-channel-bar__arrow--start"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={horizontal ? 'm15 18-6-6 6-6' : 'm18 15-6-6-6 6'} />
            </svg>
          </button>
        )}

        <div
          ref={scrollerRef}
          data-channel-bar-scroller=""
          onScroll={updateScrollAffordances}
          className="hbs-channel-bar__scroller"
          style={maskImage === 'none' ? undefined : { WebkitMaskImage: maskImage, maskImage }}
        >
          {orderedItems.map((item, index) => {
            const badge = badgeLabel(item.kind)
            const isDraggingThis = draggingChannelId === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={item.active}
                aria-label={badge ? `${item.name} · ${badge}` : item.name}
                data-hbs-tooltip={`${item.name}${badge ? ` · ${badge}` : ''}`}
                data-channel-id={item.id}
                data-channel-active={item.active ? 'true' : undefined}
                data-channel-dragging={isDraggingThis ? 'true' : undefined}
                onPointerDown={(event) => handleChannelPointerDown(item.id, event)}
                onPointerMove={handleChannelPointerMove}
                onPointerUp={(event) => finishChannelPointer(event, true)}
                onPointerCancel={(event) => finishChannelPointer(event, false)}
                onKeyDown={(event) => handleChannelKeyDown(index, event)}
                onClick={() => {
                  if (suppressClickChannelRef.current === item.id) {
                    suppressClickChannelRef.current = null
                    return
                  }
                  onSelectChannel(item.id)
                }}
                className={`hbs-channel-bar__item${item.active ? ' is-active' : ''}${isDraggingThis ? ' is-dragging' : ''}`}
              >
                <span className="hbs-channel-bar__icon-wrap">
                  <ProviderIcon
                    provider={`${item.id} ${item.name}`}
                    model={item.sampleModel}
                    size={19}
                    variant="color"
                    fallback={item.name.trim().slice(0, 1).toUpperCase() || '?'}
                  />
                  {badge && (
                    <span
                      className={`hbs-channel-bar__badge${item.kind === 'subscription' ? ' is-subscription' : ''}`}
                    >
                      {badge}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>

        {scrollState.canEnd && (
          <button
            type="button"
            data-channel-bar-scroll="end"
            aria-label={uiText(horizontal ? '向右滚动渠道' : '向下滚动渠道')}
            onClick={(event) => {
              event.stopPropagation()
              scrollByDelta(SCROLL_STEP)
            }}
            className="hbs-channel-bar__arrow hbs-channel-bar__arrow--end"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={horizontal ? 'm9 18 6-6-6-6' : 'm6 9 6 6 6-6'} />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}
