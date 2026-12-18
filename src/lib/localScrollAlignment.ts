// SPDX-License-Identifier: MPL-2.0

export interface PointerDownFocusEvent {
  readonly button: number
  readonly defaultPrevented: boolean
  readonly preventDefault: () => void
  readonly currentTarget: HTMLElement
}

/**
 * Suppresses native mousedown focus-scroll on primary button presses while
 * still moving DOM focus to the clicked control via `{ preventScroll: true }`.
 */
export function focusOnPointerDownWithoutScroll(event: PointerDownFocusEvent): boolean {
  if (event.button !== 0 || event.defaultPrevented) return false
  event.preventDefault()
  event.currentTarget.focus({ preventScroll: true })
  return true
}

function accumulateOffset(
  node: HTMLElement,
  prop: 'offsetTop' | 'offsetLeft',
  stopAt: HTMLElement | null,
): { value: number; reachedStop: boolean } {
  let total = 0
  let current: HTMLElement | null = node
  let guard = 0
  while (current && current !== stopAt && guard < 128) {
    total += current[prop]
    current = current.offsetParent as HTMLElement | null
    guard += 1
  }
  return { value: total, reachedStop: stopAt !== null && current === stopAt }
}

/**
 * Minimally scrolls `scroller` along a single axis so `target` becomes visible
 * inside `scroller` without ever scrolling any ancestor container.
 */
export function revealElementWithinScroller(
  scroller: HTMLElement | null | undefined,
  target: HTMLElement | null | undefined,
  axis: 'x' | 'y',
): void {
  if (!scroller || !target || !scroller.contains(target)) return

  const scrollerRect = scroller.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()

  if (axis === 'y') {
    const clientSize = scroller.clientHeight
    if (clientSize <= 0) return
    const scrollSize = scroller.scrollHeight
    if (scrollSize > 0 && scrollSize <= clientSize) return
    const maxScroll = scrollSize > clientSize ? scrollSize - clientSize : Number.POSITIVE_INFINITY

    if (scrollerRect.height > 0 || targetRect.height > 0) {
      const viewStart = scrollerRect.top + scroller.clientTop
      const viewEnd = viewStart + clientSize
      if (targetRect.top < viewStart) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop + (targetRect.top - viewStart))
      } else if (targetRect.bottom > viewEnd) {
        scroller.scrollTop = Math.min(maxScroll, scroller.scrollTop + (targetRect.bottom - viewEnd))
      }
      return
    }

    const targetOffset = accumulateOffset(target, 'offsetTop', scroller)
    const itemStart = targetOffset.reachedStop
      ? targetOffset.value
      : targetOffset.value - accumulateOffset(scroller, 'offsetTop', null).value - scroller.clientTop
    const itemEnd = itemStart + target.offsetHeight
    if (itemStart < scroller.scrollTop) {
      scroller.scrollTop = Math.max(0, itemStart)
    } else if (itemEnd > scroller.scrollTop + clientSize) {
      scroller.scrollTop = Math.min(maxScroll, Math.max(0, itemEnd - clientSize))
    }
    return
  }

  const clientSize = scroller.clientWidth
  if (clientSize <= 0) return
  const scrollSize = scroller.scrollWidth
  if (scrollSize > 0 && scrollSize <= clientSize) return
  const maxScroll = scrollSize > clientSize ? scrollSize - clientSize : Number.POSITIVE_INFINITY

  if (scrollerRect.width > 0 || targetRect.width > 0) {
    const viewStart = scrollerRect.left + scroller.clientLeft
    const viewEnd = viewStart + clientSize
    if (targetRect.left < viewStart) {
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (targetRect.left - viewStart))
    } else if (targetRect.right > viewEnd) {
      scroller.scrollLeft = Math.min(maxScroll, scroller.scrollLeft + (targetRect.right - viewEnd))
    }
    return
  }

  const targetOffset = accumulateOffset(target, 'offsetLeft', scroller)
  const itemStart = targetOffset.reachedStop
    ? targetOffset.value
    : targetOffset.value - accumulateOffset(scroller, 'offsetLeft', null).value - scroller.clientLeft
  const itemEnd = itemStart + target.offsetWidth
  if (itemStart < scroller.scrollLeft) {
    scroller.scrollLeft = Math.max(0, itemStart)
  } else if (itemEnd > scroller.scrollLeft + clientSize) {
    scroller.scrollLeft = Math.min(maxScroll, Math.max(0, itemEnd - clientSize))
  }
}
