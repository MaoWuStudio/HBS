// SPDX-License-Identifier: MPL-2.0
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type HTMLAttributes } from 'react'
import { placeAnchoredPopup } from '@shared/ui/popupPlacement'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'

/** A context click keeps the invoking element for focus and modal ownership. */
export type PopupAnchor = HTMLElement | { left: number; top: number; trigger?: HTMLElement | null }

interface AnchoredPopupProps extends HTMLAttributes<HTMLDivElement> {
  anchor?: PopupAnchor
  onEscape?: () => void
  align?: 'start' | 'end'
  side?: 'top' | 'bottom'
  initialFocus?: string
  onDismiss?: () => void
}

const openPopups: { menu: HTMLDivElement; dismiss: () => void }[] = []

export function dismissAnchoredPopupsOutside(container?: Node | null): void {
  for (const entry of [...openPopups].reverse()) {
    if (!container || !container.contains(entry.menu)) {
      entry.dismiss()
    }
  }
}

/** Anchors to the existing parent. The native top layer escapes clipping without moving DOM or event ownership. */
export const AnchoredPopup = forwardRef<HTMLDivElement, AnchoredPopupProps>(function AnchoredPopup({ children, style, anchor: target, align, side, initialFocus, onDismiss, onEscape, ...attributes }, forwardedRef) {
  const root = useRef<HTMLDivElement>(null)
  const focused = useRef(false)
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss
  const escapeAction = useRef(onEscape)
  escapeAction.current = onEscape
  const trigger = target instanceof HTMLElement ? target : target?.trigger
  const explicit = Boolean(target)
  useImperativeHandle(forwardedRef, () => root.current!, [])
  useNativeSurfaceOverlay(true, () => [root.current])
  useLayoutEffect(() => {
    const menu = root.current
    if (!menu) return
    // A popover backdrop covers the viewport and inherits app-region in Electron.
    // Never inherit the titlebar's drag region into that top layer.
    menu.style.setProperty('-webkit-app-region', 'no-drag')
    menu.style.visibility = 'visible'
    menu.showPopover?.()
    return () => { if (menu.isConnected) menu.hidePopover?.() }
  }, [])
  useLayoutEffect(() => {
    const menu = root.current, anchor = menu?.parentElement
    if (!menu || !anchor) return
    const ownerDocument = menu.ownerDocument
    const entry = { menu, dismiss: () => dismiss.current?.() }
    openPopups.push(entry)
    const outside = (event: Event) => {
      if (!(event.target instanceof Node)) return
      if (explicit ? menu.contains(event.target) || trigger?.contains(event.target) : anchor.contains(event.target)) return
      dismiss.current?.()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || !dismiss.current) return
      // A customizable HTML picker is itself a top-layer surface. Leave the
      // first Escape to the picker and the next one to its containing menu.
      if (event.target instanceof HTMLOptionElement && menu.contains(event.target)) return
      if (event.composedPath().some(node => node instanceof HTMLElement && node.matches('hbs-date-panel[popover]') && menu.contains(node))
        || menu.querySelector('[data-hbs-date-field][aria-expanded="true"]')) return
      const top = [...openPopups].reverse().find(popup => popup.menu.ownerDocument === ownerDocument
        && !openPopups.some(other => other !== popup && popup.menu.contains(other.menu)))
      if (top?.menu !== menu) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (escapeAction.current) { escapeAction.current(); return }
      if (menu.contains(ownerDocument.activeElement)) anchor.querySelector<HTMLElement>('button, [role="button"], input')?.focus()
      dismiss.current()
    }
    const blur = () => queueMicrotask(() => {
      const active = ownerDocument.activeElement
      if (openPopups.includes(entry) && (!ownerDocument.hasFocus() || active?.tagName === 'IFRAME' && !(explicit ? menu : anchor).contains(active))) dismiss.current?.()
    })
    ownerDocument.defaultView?.addEventListener('blur', blur)
    ownerDocument.addEventListener('mousedown', outside, true)
    if (explicit) ownerDocument.addEventListener('focusin', outside, true)
    // Context menus may be nested inside an editor with a document capture handler.
    const captureWindow = explicit && ownerDocument.defaultView
    if (captureWindow) captureWindow.addEventListener('keydown', escape, true)
    else ownerDocument.addEventListener('keydown', escape, true)
    return () => {
      const index = openPopups.indexOf(entry)
      if (index >= 0) openPopups.splice(index, 1)
      ownerDocument.defaultView?.removeEventListener('blur', blur)
      ownerDocument.removeEventListener('mousedown', outside, true)
      if (explicit) ownerDocument.removeEventListener('focusin', outside, true)
      if (captureWindow) captureWindow.removeEventListener('keydown', escape, true)
      else ownerDocument.removeEventListener('keydown', escape, true)
    }
  }, [explicit, trigger])
  useLayoutEffect(() => {
    const menu = root.current, anchor = trigger ?? menu?.parentElement
    if (!menu || !anchor) return
    const point = target && !(target instanceof HTMLElement) ? target : null
    const place = () => {
      if (target && !anchor.isConnected) { dismiss.current?.(); return }
      const viewport = window.visualViewport
      const viewportRect = { left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0, width: viewport?.width ?? window.innerWidth, height: viewport?.height ?? window.innerHeight }
      const pixels = (value: string | number | undefined, fallback: string) => typeof value === 'number' ? `${value}px` : value ?? fallback
      // Measure the requested width again after a resize; a previously narrow
      // viewport must not permanently shrink the menu.
      menu.style.width = pixels(style?.width, 'max-content')
      menu.style.minWidth = pixels(style?.minWidth, '0')
      const maxWidth = `${Math.max(0, viewportRect.width - 16)}px`
      menu.style.maxWidth = target && style?.maxWidth !== undefined ? `min(${pixels(style.maxWidth, maxWidth)}, ${maxWidth})` : maxWidth
      const bounds = menu.getBoundingClientRect()
      const x = Math.max(viewportRect.left, Math.min(viewportRect.left + viewportRect.width, point?.left ?? 0))
      const y = Math.max(viewportRect.top, Math.min(viewportRect.top + viewportRect.height, point?.top ?? 0))
      const anchorBounds = point ? { left: x, right: x, top: y, bottom: y, width: 0, height: 0 } : anchor.getBoundingClientRect()
      const pixelOffset = (value: string | number | undefined) => typeof value === 'number' ? value
        : typeof value === 'string' && /^-?\d+(?:\.\d+)?px$/.test(value) ? parseFloat(value) : 0
      const preferredSide = side ?? (style?.bottom !== undefined && style?.top === undefined ? 'top' : 'bottom')
      const offset = preferredSide === 'top' ? style?.bottom : style?.top
      const relativeGap = typeof offset === 'string' ? /^calc\(100%\s*\+\s*(\d+(?:\.\d+)?)px\)$/.exec(offset) : null
      const gap = relativeGap ? Number(relativeGap[1]) : offset === undefined ? 4 : Math.max(0, pixelOffset(offset) - anchorBounds.height)
      const anchorRect = { left: anchorBounds.left + pixelOffset(style?.left), right: anchorBounds.right - pixelOffset(style?.right), top: anchorBounds.top, bottom: anchorBounds.bottom }
      const visibleRect = { left: viewportRect.left, top: viewportRect.top, right: viewportRect.left + viewportRect.width, bottom: viewportRect.top + viewportRect.height }
      for (let parent: HTMLElement | null = point ? null : anchor; parent && parent !== document.body; parent = parent.parentElement) {
        const parentStyle = getComputedStyle(parent), rect = parent.getBoundingClientRect()
        if (/(auto|scroll|hidden|clip)/.test(parentStyle.overflowX)) { visibleRect.left = Math.max(visibleRect.left, rect.left); visibleRect.right = Math.min(visibleRect.right, rect.right) }
        if (/(auto|scroll|hidden|clip)/.test(parentStyle.overflowY)) { visibleRect.top = Math.max(visibleRect.top, rect.top); visibleRect.bottom = Math.min(visibleRect.bottom, rect.bottom) }
      }
      const visible = point ? true : anchorBounds.width || anchorBounds.height
        ? anchorBounds.right > visibleRect.left && anchorBounds.left < visibleRect.right && anchorBounds.bottom > visibleRect.top && anchorBounds.top < visibleRect.bottom
        : typeof menu.showPopover !== 'function'
      if (target && !visible) { dismiss.current?.(); return }
      const border = getComputedStyle(menu)
      const height = Math.max(bounds.height, menu.scrollHeight + (parseFloat(border.borderTopWidth) || 0) + (parseFloat(border.borderBottomWidth) || 0))
      const maxHeight = typeof style?.maxHeight === 'number' ? style.maxHeight
        : typeof style?.maxHeight === 'string' && /^\d+(?:\.\d+)?px$/.test(style.maxHeight) ? parseFloat(style.maxHeight) : undefined
      const next = placeAnchoredPopup({
        anchor: anchorRect,
        width: style?.left !== undefined && style?.right !== undefined ? Math.max(0, anchorRect.right - anchorRect.left) : bounds.width,
        height, maxHeight, gap,
        viewport: viewportRect,
        align: align ?? (style?.right !== undefined && style?.left === undefined ? 'end' : 'start'),
        side: preferredSide,
      })
      Object.assign(menu.style, { left: `${next.left}px`, top: `${next.top}px`, width: `${next.width}px`, minWidth: '0', maxHeight: `${next.maxHeight}px`, visibility: visible ? style?.visibility ?? 'visible' : 'hidden' })
      menu.dataset.side = next.side
      // React's autoFocus runs before a native popover enters the top layer.
      // Apply the caller's focus request once it is actually visible.
      if (visible && initialFocus && !focused.current) {
        const target = menu.querySelector<HTMLElement>(initialFocus)
        if (target) { target.focus({ preventScroll: true }); focused.current = true }
      }
    }
    place()
    const scroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return
      if (point) dismiss.current?.()
      else place()
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    observer?.observe(menu); observer?.observe(anchor)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', scroll, true)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', scroll, true)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  }, [children, style, align, side, initialFocus, target, trigger])
  return <div {...attributes} ref={root} popover={typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function' ? 'manual' : undefined} data-anchored-popup style={{
    ...style, position: 'fixed', margin: 0, right: 'auto', bottom: 'auto', boxSizing: 'border-box',
    maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100dvh - 16px)', overflow: 'auto', overscrollBehavior: 'contain', left: 0, top: 0, visibility: 'hidden',
  }}>{children}</div>
})
