// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { dismissAnchoredPopupsOutside } from '@/components/ui/AnchoredPopup'
import { useWorkbenchStore } from '@/store'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { TooltipTemplate, type TooltipTemplateValues } from '../templates/TooltipTemplate'
import { ConfirmationTemplate } from '../templates/ConfirmationTemplate'
import { ToastTemplate } from '../templates/ToastTemplate'
import './PrototypeUi.css'
import {
  WorkbenchUiContext as Context,
  type WorkbenchUi as Ui,
  type Confirmation,
  type WorkbenchTooltip as PrototypeTooltip,
  type WorkbenchTooltipPlacement as PrototypeTooltipPlacement,
} from '@/components/ui/workbenchUi'

export { useWorkbenchUi as usePrototypeUi } from '@/components/ui/workbenchUi'
export type { WorkbenchTooltip as PrototypeTooltip, WorkbenchTooltipPlacement as PrototypeTooltipPlacement } from '@/components/ui/workbenchUi'

function TopLayerHost({ activeKey, interactive = false, children }: { activeKey: unknown; interactive?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const canPopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function'
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !canPopover) return
    element.style.setProperty('-webkit-app-region', 'no-drag')
    try { element.hidePopover?.(); element.showPopover?.() } catch { /* Ignore if already promoted or detached */ }
    return () => { if (element.isConnected) { try { element.hidePopover?.() } catch { /* noop */ } } }
  }, [activeKey, canPopover])
  if (!canPopover) return <>{children}</>
  return <div ref={ref} popover="manual" style={{ position: 'fixed', inset: 0, width: 0, height: 0, margin: 0, padding: 0, border: 'none', background: 'transparent', overflow: 'visible', pointerEvents: interactive ? 'auto' : 'none' }}>{children}</div>
}

type Tooltip = { anchor: HTMLElement; label: string; shortcut?: string; detail?: string; placement?: PrototypeTooltipPlacement; fromData: boolean }

function readTooltipPlacement(value: string | undefined): PrototypeTooltipPlacement | undefined {
  return value === 'top' || value === 'left' || value === 'right' ? value : undefined
}

function readTooltipDelay(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

export function PrototypeUiProvider({ children }: PropsWithChildren) {
  const uiText = usePrototypeText()
  const [tooltip, setTooltip] = useState<Tooltip | null>(null)
  const [tooltipPosition, setTooltipPosition] = useState<{ left: number; top: number } | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')
  const tooltipRoot = useRef<HTMLDivElement>(null)
  const activeTooltip = useRef<Tooltip | null>(null)
  const hoveredTooltip = useRef<HTMLElement | null>(null)
  const keyboardInput = useRef(true)
  const keyboardFocus = useRef<Element | null>(null)
  const tooltipId = useId()
  const [confirmation, setConfirmation] = useState<(Confirmation & { requestId: number }) | null>(null)
  const currentRequestId = useRef(0)
  const confirmRoot = useRef<HTMLDialogElement>(null)
  const resolveConfirmation = useRef<((value: boolean) => void) | null>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const tooltipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tooltipVisible = useRef(false)
  const warmUntil = useRef(0)
  const toasts = useWorkbenchStore((state) => state.toasts)
  const toast = toasts.at(-1)
  const activateToast = async () => {
    if (!toast) return
    const state = useWorkbenchStore.getState()
    state.removeToast(toast.id)
    if (toast.action) {
      try { await toast.action.onClick() }
      catch (error) { state.addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
      return
    }
    if (toast.undoArchive) {
      try { await state.unarchiveSession(toast.undoArchive.sessionId, toast.undoArchive.archivedAt) }
      catch (error) { state.addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
    }
  }
  const toastTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const present = new Set(toasts.map((item) => item.id))
    for (const [id, timer] of toastTimers.current) if (!present.has(id)) { clearTimeout(timer); toastTimers.current.delete(id) }
    for (const item of toasts) {
      const duration = item.duration ?? 3000
      if (duration <= 0 || toastTimers.current.has(item.id)) continue
      toastTimers.current.set(item.id, setTimeout(() => useWorkbenchStore.getState().removeToast(item.id), duration))
    }
  }, [toasts])
  useEffect(() => () => { for (const timer of toastTimers.current.values()) clearTimeout(timer); toastTimers.current.clear() }, [])
  useNativeSurfaceOverlay(Boolean(confirmation))
  useNativeSurfaceOverlay(Boolean(tooltip || toast), () => Array.from(document.querySelectorAll('[data-screen-label="悬停提示"],[data-screen-label="提示 toast"]')))
  const hide = useCallback((warm = false) => {
    if (tooltipTimer.current) clearTimeout(tooltipTimer.current)
    tooltipTimer.current = null
    if (tooltipVisible.current) {
      warmUntil.current = warm ? Date.now() + 250 : 0
      tooltipVisible.current = false
    } else if (!warm) {
      warmUntil.current = 0
    }
    activeTooltip.current = null
    setTooltip(null)
    setTooltipPosition(null)
  }, [])
  useLayoutEffect(() => {
    if (!tooltip || !tooltipRoot.current) return
    const anchor = tooltip.anchor
    const place = () => {
      if (!anchor.isConnected || !tooltipRoot.current) { hide(); return }
      const target = anchor.getBoundingClientRect()
      const box = tooltipRoot.current.getBoundingClientRect()
      const side = tooltip.placement
      let desiredLeft = (target.left + target.right - box.width) / 2
      if (side === 'left' || side === 'right') {
        const right = target.right + 8, left = target.left - box.width - 8
        desiredLeft = side === 'right' ? (right + box.width <= window.innerWidth - 8 ? right : left) : (left >= 8 ? left : right)
      }
      const left = Math.max(8, Math.min(window.innerWidth - box.width - 8, desiredLeft))
      const above = target.top - box.height - 8
      const below = target.bottom + 8
      const desiredTop = side === 'left' || side === 'right'
        ? (target.top + target.bottom - box.height) / 2
        : side === 'top'
          ? (above >= 8 ? above : below)
          : (below + box.height <= window.innerHeight - 8 ? below : above)
      const top = Math.max(8, Math.min(window.innerHeight - box.height - 8, desiredTop))
      setTooltipPosition(previous => previous?.left === left && previous.top === top ? previous : { left, top })
    }
    place()
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    resize?.observe(tooltipRoot.current)
    resize?.observe(anchor)
    const removal = new MutationObserver(() => {
      if (activeTooltip.current?.anchor !== anchor) return
      if (!anchor.isConnected) { hide(); return }
      if (tooltip.fromData && (anchor.dataset.hbsTooltip !== tooltip.label || (anchor.dataset.hbsTooltipShortcut || undefined) !== tooltip.shortcut)) hide()
    })
    removal.observe(document.body, { childList: true, subtree: true })
    if (tooltip.fromData) removal.observe(anchor, { attributes: true, attributeFilter: ['data-hbs-tooltip', 'data-hbs-tooltip-shortcut'] })
    const descriptions = (anchor.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
    if (tooltip.shortcut || tooltip.detail || (anchor.getAttribute('aria-description') !== tooltip.label && anchor.getAttribute('aria-label') !== tooltip.label)) {
      anchor.setAttribute('aria-describedby', [...new Set([...descriptions, tooltipId])].join(' '))
    }
    return () => {
      resize?.disconnect(); removal.disconnect()
      const retained = (anchor.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(id => id && id !== tooltipId)
      if (retained.length) anchor.setAttribute('aria-describedby', retained.join(' '))
      else anchor.removeAttribute('aria-describedby')
    }
  }, [tooltip, tooltipId, hide])
  const close = useCallback((requestId: number, accepted: boolean) => {
    // The resolver changes synchronously, but React may still be displaying
    // the previous dialog. Its pointer and keyboard events belong to it alone.
    if (requestId !== currentRequestId.current) return
    const resolve = resolveConfirmation.current
    if (!resolve) return
    resolveConfirmation.current = null
    const focus = previousFocus.current
    previousFocus.current = null
    setConfirmation(null)
    confirmRoot.current?.close?.()
    if (requestId === currentRequestId.current && focus?.isConnected) focus.focus({ preventScroll: true })
    resolve(accepted)
  }, [])
  const show = useCallback((target: HTMLElement, label: string, shortcut?: string, detail?: string, immediate = false, placement?: PrototypeTooltipPlacement, customDelay?: number) => {
    const current = activeTooltip.current
    if (current?.anchor === target && current.label === label && current.shortcut === shortcut && current.detail === detail && current.placement === placement) return
    const alreadyWarm = tooltipVisible.current || warmUntil.current > Date.now()
    hide(alreadyWarm)
    if (!label) return
    const fromData = !detail && target.dataset.hbsTooltip === label
    activeTooltip.current = { anchor: target, label, shortcut, detail, placement, fromData }
    const delay = immediate || alreadyWarm ? 0 : (customDelay ?? 400)
    tooltipTimer.current = setTimeout(() => {
      tooltipTimer.current = null
      const currentLabel = fromData ? target.dataset.hbsTooltip : label
      if (target.isConnected && currentLabel) {
        tooltipVisible.current = true
        activeTooltip.current = { anchor: target, label: currentLabel, shortcut: fromData ? target.dataset.hbsTooltipShortcut || undefined : shortcut, detail, placement, fromData }
        setTooltip(activeTooltip.current)
      } else {
        activeTooltip.current = null
      }
    }, delay)
  }, [hide])
  const tip = useCallback<PrototypeTooltip>((label, shortcut, detail, placement) => ({
    enter: (event) => { hoveredTooltip.current = event.currentTarget; show(event.currentTarget, label, shortcut, detail, false, placement) },
    leave: () => { const target = hoveredTooltip.current; hoveredTooltip.current = null; if (!keyboardFocus.current || !target?.contains(keyboardFocus.current)) hide(true) },
  }), [hide, show])
  useEffect(() => {
    const over = (event: PointerEvent | FocusEvent) => {
      if (event.type === 'focusin') {
        keyboardFocus.current = keyboardInput.current && event.target instanceof Element ? event.target : null
        if (!keyboardInput.current) return
      }
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-hbs-tooltip]') : null
      if (event.type === 'pointerover') hoveredTooltip.current = target
      if (target && !target.contains(event.relatedTarget as Node | null)) {
        show(
          target,
          target.dataset.hbsTooltip ?? '',
          target.dataset.hbsTooltipShortcut || undefined,
          undefined,
          event.type === 'focusin',
          readTooltipPlacement(target.dataset.hbsTooltipPlacement),
          readTooltipDelay(target.dataset.hbsTooltipDelay),
        )
      }
    }
    const out = (event: PointerEvent | FocusEvent) => {
      const source = event.target
      if (event.type === 'focusout' && keyboardFocus.current === source) keyboardFocus.current = null
      const active = activeTooltip.current?.anchor
      const target = source instanceof Element ? source.closest('[data-hbs-tooltip]')
        ?? (event.type === 'focusout' && active?.contains(source) ? active : null) : null
      if (!target || target.contains(event.relatedTarget as Node | null)) return
      if (event.type === 'pointerout') {
        hoveredTooltip.current = null
        if (keyboardFocus.current && target.contains(keyboardFocus.current)) return
      } else if (hoveredTooltip.current === target) return
      hide(event.type === 'pointerout')
    }
    // pointerdown is followed by focusin. That focus must not reopen a dismissed tip.
    const dismiss = () => { keyboardInput.current = false; keyboardFocus.current = null; hide(false) }
    const clearViewport = () => hide(false)
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') keyboardInput.current = true
      else if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') dismiss()
    }
    document.addEventListener('pointerover', over); document.addEventListener('pointerout', out)
    document.addEventListener('focusin', over); document.addEventListener('focusout', out)
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', dismiss, true); document.addEventListener('click', dismiss, true)
    window.addEventListener('blur', dismiss); window.addEventListener('scroll', clearViewport, true)
    window.addEventListener('resize', clearViewport)
    return () => {
      document.removeEventListener('pointerover', over); document.removeEventListener('pointerout', out)
      document.removeEventListener('focusin', over); document.removeEventListener('focusout', out)
      document.removeEventListener('keydown', key, true); document.removeEventListener('pointerdown', dismiss, true); document.removeEventListener('click', dismiss, true)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('scroll', clearViewport, true); window.removeEventListener('resize', clearViewport)
      if (tooltipTimer.current) clearTimeout(tooltipTimer.current)
    }
  }, [hide, show])
  useEffect(() => {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (!(mutation.target instanceof HTMLElement)) continue
        const target = mutation.target
        if (target.hasAttribute('data-copied')) {
          const tipLabel = target.dataset.hbsTooltip
          if (tipLabel) show(target, tipLabel, undefined, undefined, true, readTooltipPlacement(target.dataset.hbsTooltipPlacement))
          if (target.dataset.copied !== 'silent') {
            const spoken = tipLabel || target.getAttribute('aria-label') || uiText('已复制')
            setLiveAnnouncement((previous) => previous === spoken ? `${spoken}\u00A0` : spoken)
          }
        } else {
          if (activeTooltip.current?.anchor === target) hide()
          if (!document.body.querySelector('[data-copied]:not([data-copied="silent"])')) {
            setLiveAnnouncement('')
          }
        }
      }
    })
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-copied'] })
    return () => observer.disconnect()
  }, [hide, show, uiText])
  useLayoutEffect(() => {
    const dialog = confirmRoot.current
    if (!confirmation || !dialog) return
    dismissAnchoredPopupsOutside(null)
    if (!dialog.open) {
      if (dialog.showModal) dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    dialog.querySelector<HTMLButtonElement>('button[data-confirm-action="cancel"]')?.focus({ preventScroll: true })
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(confirmation.requestId, false); return }
      if (event.key !== 'Tab') return
      const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      if (!buttons.length) return
      const first = buttons[0], last = buttons.at(-1)
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) { event.preventDefault(); first?.focus() }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [close, confirmation])
  useLayoutEffect(() => () => {
    resolveConfirmation.current?.(false)
    resolveConfirmation.current = null
  }, [])
  const context = useMemo<Ui>(() => ({
    tip,
    confirm: (value) => {
      if (value.signal?.aborted || (value.pluginSource && resolveConfirmation.current)) return Promise.resolve(false)
      if (resolveConfirmation.current) resolveConfirmation.current(false)
      else previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      hide()
      const requestId = ++currentRequestId.current
      setConfirmation({ ...value, requestId })
      return new Promise<boolean>((resolve) => {
        const abort = () => close(requestId, false)
        value.signal?.addEventListener('abort', abort, { once: true })
        resolveConfirmation.current = accepted => {
          value.signal?.removeEventListener('abort', abort)
          resolve(accepted)
        }
      })
    },
    notify: (message, type = 'info') => useWorkbenchStore.getState().addToast({ message, type }),
  }), [tip, hide, close])
  return <Context.Provider value={context}>{children}{createPortal(<>
    {tooltip && <TopLayerHost activeKey={tooltip.anchor}><TooltipTemplate rootRef={tooltipRoot} id={tooltipId} values={{
      tipLeft: tooltipPosition?.left ?? 0, tipTop: tooltipPosition?.top ?? 0, tipVisibility: tooltipPosition ? 'visible' : 'hidden',
      tipMax: 'min(290px, calc(100vw - 16px))', tipWrap: 'normal', tipLabel: tooltip.label,
      tipHasKey: Boolean(tooltip.shortcut), tipKey: tooltip.shortcut, tipHasSub: Boolean(tooltip.detail), tipSub: tooltip.detail, tipSubFont: 'inherit',
    } satisfies TooltipTemplateValues} /></TopLayerHost>}
    {confirmation && <>
      {typeof HTMLDialogElement.prototype.showModal !== 'function' && <div className="prototype-confirm-shield" style={confirmation.zIndex === undefined ? undefined : { zIndex: confirmation.zIndex - 1 }} onClick={() => close(confirmation.requestId, false)} />}
      <ConfirmationTemplate key={confirmation.requestId} rootRef={confirmRoot} values={{ pluginSource: confirmation.pluginSource, confirmTitle: confirmation.title, confirmBody: confirmation.body, confirmLabel: confirmation.label ?? uiText("确认"), confirmTone: confirmation.tone, confirmZIndex: confirmation.zIndex, confirmWidth: confirmation.width, closeConfirm: () => close(confirmation.requestId, false), confirmRun: () => close(confirmation.requestId, true) }} />
    </>}
    {toast && <TopLayerHost activeKey={toast.id} interactive><div role={toast.type === 'error' || toast.type === 'warning' ? 'alert' : 'status'}><ToastTemplate values={{ toastText: toast.message, toastTone: toast.type, toastHasAct: Boolean(toast.action || toast.undoArchive) || (toast.duration ?? 3000) <= 0, toastActLabel: toast.action ? toast.action.label : uiText(toast.undoArchive ? '撤销' : '关闭'), toastActClick: () => { void activateToast() },
      ...((toast.action || toast.undoArchive) ? { toastDismissLabel: uiText('关闭'), toastDismissClick: () => useWorkbenchStore.getState().removeToast(toast.id) } : {}) }} /></div></TopLayerHost>}
    <div role="status" aria-live="polite" aria-atomic="true" data-hbs-copy-live="" className="hbs-sr-only">{liveAnnouncement}</div>
  </>, document.body)}</Context.Provider>
}
