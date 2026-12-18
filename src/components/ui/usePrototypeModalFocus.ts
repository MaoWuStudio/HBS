// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { dismissAnchoredPopupsOutside } from '@/components/ui/AnchoredPopup'
import { coveringOverlay, isOverlayElementVisible } from '@/components/ui/overlayVisibility'

const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[contenteditable="true"],[tabindex]'
const editable = (element: HTMLElement) => element.matches('input:not([readonly]):not([type="hidden"]),textarea:not([readonly]),select,[contenteditable="true"]')
const tabOrder = (element: HTMLElement) => element.matches('[contenteditable="true"]:not([tabindex])') ? 0 : element.tabIndex

function tabbableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((element) => tabOrder(element) >= 0 && !element.matches(':disabled,input[type="hidden"]') && isOverlayElementVisible(element))
    .sort((left, right) => (tabOrder(left) || Infinity) - (tabOrder(right) || Infinity))
}

function enter(root: HTMLElement): void {
  const controls = tabbableElements(root)
  const target = controls.find(editable) ?? controls[0] ?? root
  target.focus({ preventScroll: true })
}

/** Keyboard ownership stays on this modal's DOM root. Close uses its actual button and current owner callback. */
export function usePrototypeModalFocus(open: boolean) {
  const rootRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!open || !root || !isOverlayElementVisible(root)) return
    dismissAnchoredPopupsOutside(root)
    const previous = document.activeElement
    const upper = coveringOverlay(root, { modal: true, includeNested: true })
    if (upper && !root.contains(upper)) return
    if (!root.contains(previous)) enter(upper ?? root)
    return () => {
      const active = document.activeElement
      if (previous instanceof HTMLElement && previous.isConnected && isOverlayElementVisible(previous)
        && (root.contains(active) || active === document.body)
        && !coveringOverlay(root, { modal: true })) previous.focus({ preventScroll: true })
    }
  }, [open])

  const rootFor = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = rootRef.current
    if (!root || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey
      || !(event.target instanceof Node) || !root.contains(event.target) || !root.contains(document.activeElement)) return null
    // Menus and date panels own their internal Tab/Escape behavior even when
    // the browser promotes them to the top layer without changing their parent.
    if (event.target instanceof Element && event.target.closest('[data-anchored-popup], hbs-date-panel, [data-hbs-date-field][aria-expanded="true"]')) return null
    return root
  }
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = rootFor(event)
    if (!root) return
    const upper = coveringOverlay(root, { modal: true, includeNested: true })
    if (!upper || upper.contains(event.target as Node)) return
    if (event.key === 'Tab') {
      event.preventDefault(); event.stopPropagation(); enter(upper)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault(); event.stopPropagation()
    } else if (event.key === 'Escape') {
      // An upper dialog may own a document-level Escape handler; the lower close action must not run.
      event.preventDefault()
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = rootFor(event)
    if (!root) return
    const upper = coveringOverlay(root, { modal: true, includeNested: true })
    if (event.key === 'Escape') {
      if (upper) return
      event.preventDefault(); event.stopPropagation()
      if (!event.repeat) closeRef.current?.click()
    } else if (event.key === 'Tab') {
      const controls = tabbableElements(root)
      const first = controls[0], last = controls.at(-1)
      const active = document.activeElement
      if (!controls.length || !(active instanceof HTMLElement) || !controls.includes(active) || event.shiftKey && active === first || !event.shiftKey && active === last) {
        event.preventDefault(); event.stopPropagation()
        const target = event.shiftKey ? last ?? root : first ?? root
        target.focus({ preventScroll: true })
      }
    }
  }
  return { rootRef, closeRef, onKeyDownCapture, onKeyDown }
}
