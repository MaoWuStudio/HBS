// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { placeAnchoredPopup } from '@shared/ui/popupPlacement'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useWorkbenchStore } from '@/store'
import { useInstalledExtensions } from './ExtensionRegistry'
import { onExtensionAppPopoverRequest, type AnchoredExtensionAppRequest } from './extensionAppPopoverRequest'
import { useExtensionHostTelemetry } from './useExtensionHostTelemetry'
import './extensions.css'

const InstalledExtensionApp = lazy(() => import('./ExtensionAppView').then(module => ({ default: module.InstalledExtensionApp })))

function Popover({ request, title, close }: { request: AnchoredExtensionAppRequest; title: string; close(): void }) {
  const panel = useRef<HTMLDialogElement>(null)
  const owner = useRef(document.activeElement)
  const closeDocument = useRef<() => Promise<void>>(undefined)
  const onDocumentCloseReady = useCallback((settle?: () => Promise<void>) => { closeDocument.current = settle }, [])
  const dismiss = useCallback(() => {
    if (closeDocument.current) {
      void closeDocument.current().then(close, error => useWorkbenchStore.getState().addToast({ type: 'error', message: String(error) }))
    } else close()
  }, [close])
  const reading = useExtensionHostTelemetry(request.hostBinding, { sessionId: request.sessionId, workspacePath: request.workspacePath, draftScope: request.draftScope })
  const telemetry = request.hostBinding ? { binding: request.hostBinding, tone: reading.tone,
    ...(reading.progress !== undefined ? { progress: reading.progress } : {}),
    ...(reading.publicValue !== undefined ? { value: reading.publicValue } : {}),
  } : undefined
  useNativeSurfaceOverlay(true)
  useLayoutEffect(() => {
    const dialog = panel.current!
    // A native modal receives Escape even when keyboard focus is inside an opaque iframe.
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.open = true
    const anchor = request.anchor ?? document.querySelector<HTMLElement>('.hbs-composer')
    const width = Math.min(520, Math.max(240, request.width ?? 360))
    const height = Math.min(560, Math.max(180, request.height ?? 320))
    const place = () => {
      const view = window.visualViewport
      const viewport = { left: view?.offsetLeft ?? 0, top: view?.offsetTop ?? 0, width: view?.width ?? window.innerWidth, height: view?.height ?? window.innerHeight }
      const bottom = viewport.top + viewport.height
      const rect = (anchor?.isConnected ? anchor.getBoundingClientRect() : request.anchorRect) ?? { top: bottom, bottom, left: viewport.left, right: viewport.left }
      const next = placeAnchoredPopup({ anchor: rect, width, height, viewport, side: 'top', align: 'start' })
      Object.assign(dialog.style, { left: `${next.left}px`, top: `${next.top}px`, width: `${next.width}px`, height: `${Math.min(height, next.maxHeight)}px` })
    }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    if (anchor) observer?.observe(anchor)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    // Scoped to this dialog, including the native backdrop and test/non-dialog runtimes.
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (event.target !== dialog) {
        if (!dialog.contains(event.target)) dismiss()
      } else {
        const rect = dialog.getBoundingClientRect()
        if (event.clientX < rect.left || event.clientX >= rect.right || event.clientY < rect.top || event.clientY >= rect.bottom) dismiss()
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); dismiss() }
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    const previous = owner.current
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
      if (dialog.open && typeof dialog.close === 'function') dialog.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [request, dismiss])
  return createPortal(<dialog ref={panel} className="extension-app-popover" aria-label={title} tabIndex={-1}
    onCancel={event => { event.preventDefault(); dismiss() }}>
    <Suspense fallback={null}><InstalledExtensionApp extensionId={request.extensionId} appId={request.appId}
      sessionId={request.sessionId} workspaceId={request.workspaceId} modelId={request.modelId}
      embedded chrome={false} popover onDocumentCloseReady={onDocumentCloseReady} appContext={{ surface: 'popover', ...(telemetry ? { telemetry } : {}) }} /></Suspense>
  </dialog>, document.body)
}

export function ExtensionAppPopover() {
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const route = useLocation().key
  const [active, setActive] = useState<{ request: AnchoredExtensionAppRequest; route: string; key: string } | null>(null)
  useEffect(() => onExtensionAppPopoverRequest(request => {
    setActive({ request, route, key: crypto.randomUUID() })
  }), [route])
  const app = active && active.route === route && !safeMode ? extensions
    .find(extension => extension.id === active.request.extensionId && extension.enabled)?.contributes.apps.find(item => item.id === active.request.appId) : undefined
  useEffect(() => { if (active && !app) setActive(null) }, [active, app])
  const key = active?.key
  const close = useCallback(() => setActive(current => current?.key === key ? null : current), [key])
  return active && app ? <Popover key={active.key} request={active.request} title={app.title} close={close} /> : null
}
