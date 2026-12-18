// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, type RefObject } from 'react'
import { dismissAnchoredPopupsOutside } from './AnchoredPopup'

interface DialogOptions {
  onDismiss: () => void
  initialFocus?: RefObject<HTMLElement | null>
  fallbackFocus?: RefObject<HTMLElement | null>
  canDismiss?: (reason: 'cancel' | 'close' | 'backdrop') => boolean
}

/** Keep document-level preview shortcuts out of editors and other top-layer dialogs. */
export function ownsDialogKey(dialog: HTMLDialogElement | null, event: KeyboardEvent) {
  if (!dialog?.open || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false
  const target = event.target instanceof Element ? event.target : dialog.ownerDocument.activeElement
  if (target?.closest('[data-anchored-popup],hbs-date-panel,option')) return false
  const owner = target?.closest('dialog[open]')
  return !owner || owner === dialog
}

/** Lifecycle only. Pages retain their own save, cancel and editing policies. */
export function useNativeDialog(ref: RefObject<HTMLDialogElement | null>, options: DialogOptions) {
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options })
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dismissAnchoredPopupsOutside(dialog)
    const previous = dialog.ownerDocument.activeElement
    let native = false
    if (typeof dialog.showModal === 'function') {
      try {
        if (!dialog.open) dialog.showModal()
        native = true
      } catch { /* Older embedded documents may only support the open attribute. */ }
    }
    if (!native) dialog.setAttribute('open', '')
    const initial = latest.current.initialFocus ?? (!native ? latest.current.fallbackFocus : undefined)
    initial?.current?.focus({ preventScroll: true })

    const dismiss = (reason: 'cancel' | 'close' | 'backdrop') => {
      if (reason !== 'close' && dialog.querySelector('[data-anchored-popup],hbs-date-panel')) return
      if (latest.current.canDismiss?.(reason) !== false) latest.current.onDismiss()
    }
    const cancel = (event: Event) => {
      if (event.target !== dialog || event.defaultPrevented) return
      event.preventDefault()
      dismiss('cancel')
    }
    const close = (event: Event) => {
      // Ignore nested and queued close events from a previous StrictMode mount.
      if (event.target !== dialog || dialog.open) return
      dialog.returnValue = ''
      dismiss('close')
    }
    const outside = (event: PointerEvent) => {
      if (event.target !== dialog || dialog.getAttribute('closedby') !== 'any') return false
      const rect = dialog.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && (event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom)
    }
    let pointer: number | undefined
    const down = (event: PointerEvent) => { pointer = event.button === 0 && outside(event) ? event.pointerId ?? 0 : undefined }
    const reset = () => { pointer = undefined }
    const up = (event: PointerEvent) => {
      const match = pointer !== undefined && pointer === (event.pointerId ?? 0)
      reset()
      if (match && outside(event)) dismiss('backdrop')
    }
    dialog.addEventListener('cancel', cancel)
    dialog.addEventListener('close', close)
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('pointerdown', down)
      dialog.addEventListener('pointerup', up)
      dialog.addEventListener('pointercancel', reset)
    }
    return () => {
      dialog.removeEventListener('cancel', cancel)
      dialog.removeEventListener('close', close)
      dialog.removeEventListener('pointerdown', down)
      dialog.removeEventListener('pointerup', up)
      dialog.removeEventListener('pointercancel', reset)
      if (dialog.open) {
        try { dialog.close() } catch { dialog.removeAttribute('open') }
      }
      if (!native && previous instanceof HTMLElement && previous.isConnected
        && (dialog.contains(dialog.ownerDocument.activeElement) || dialog.ownerDocument.activeElement === dialog.ownerDocument.body)) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [ref])
}
