// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type PropsWithChildren } from 'react'
import { ENGLISH } from './translations'
import { BROWSER_SERVICE_ENGLISH } from './browserServiceCopy'
import { ensurePluginLocaleLoaded, getPluginLocaleRevision, resolvePluginLocale, subscribePluginLocale, translatePluginText } from '../../shared/plugin-i18n'
import type { HbsBrowserPageTarget } from '@hongbaoshu/frontend-api/plugin'
import { PluginFileIconModeProvider, type FileIconMode } from '../../shared/FileTypeIcon'
export { usePluginFileIconMode as useFileIconMode, type FileIconMode } from '../../shared/FileTypeIcon'
export interface BrowserEnvironment { language: string; sessionId: string | null; workspaceId: string | null; workspacePath: string | null; nativeVisible: boolean; fileIconMode: FileIconMode; pageTarget?: HbsBrowserPageTarget }
const Environment = createContext<BrowserEnvironment>({ language: 'zh-CN', sessionId: null, workspaceId: null, workspacePath: null, nativeVisible: true, fileIconMode: 'color' })
export function BrowserEnvironmentProvider({ value, children }: PropsWithChildren<{ value: BrowserEnvironment }>) {
  return <Environment.Provider value={value}><PluginFileIconModeProvider value={value.fileIconMode}>{children}</PluginFileIconModeProvider></Environment.Provider>
}
export function useBrowserEnvironment() { return useContext(Environment) }
export function useNativeSurfaceVisible() { return useBrowserEnvironment().nativeVisible }
interface OverlayEntry {
  focusFrame: boolean
}
const overlays = new Map<symbol, OverlayEntry>()
type PrepareSurface = (isCurrent: () => boolean) => Promise<boolean>
const prepareSurfaces = new Set<PrepareSurface>()
let overlayRevision = 0, overlayShown = false, pendingRestoreFocus = false
export function requestNativeSurfaceFocusRestore() {
  pendingRestoreFocus = true
}
function syncOverlay() {
  const revision = ++overlayRevision
  // Switching menus must not briefly reveal the native page between effects.
  queueMicrotask(async () => {
    if (revision !== overlayRevision) return
    const active = overlays.size > 0
    if (active === overlayShown) return
    const isCurrent = () => revision === overlayRevision && overlays.size > 0
    if (active && !(await Promise.all([...prepareSurfaces].map(prepare => prepare(isCurrent).catch(() => false)))).every(Boolean)) return
    if (revision !== overlayRevision) return
    overlayShown = active
    const focus = active && [...overlays.values()].some(entry => entry.focusFrame)
    const restoreFocus = !active && pendingRestoreFocus
    pendingRestoreFocus = false
    parent.postMessage({
      channel: 'hbs:app',
      type: 'browser:overlay',
      active,
      ...(focus ? { focus: true } : {}),
      ...(restoreFocus ? { restoreFocus: true } : {}),
    }, '*')
  })
}
/** Prepare and paint the native page's full-resolution frame before it yields. */
export function useNativeSurfacePreparation(prepare: PrepareSurface, identity?: string) {
  const visible = useNativeSurfaceVisible()
  const current = useRef(prepare); current.current = prepare
  useLayoutEffect(() => {
    const callback: PrepareSurface = isCurrent => current.current(isCurrent)
    prepareSurfaces.add(callback)
    if (overlays.size) syncOverlay()
    return () => {
      prepareSurfaces.delete(callback)
      ++overlayRevision
      if (overlayShown) {
        overlayShown = false
        pendingRestoreFocus = false
        parent.postMessage({ channel: 'hbs:app', type: 'browser:overlay', active: false }, '*')
      }
      if (overlays.size) syncOverlay()
    }
  }, [identity])
  useEffect(() => { if (visible && overlays.size && !overlayShown) syncOverlay() }, [visible])
}
export function useNativeSurfaceOverlay(active: boolean, options?: { focusFrame?: boolean }) {
  const focusFrame = Boolean(options?.focusFrame)
  useEffect(() => {
    if (!active) return
    const id = Symbol('browser-overlay'); overlays.set(id, { focusFrame })
    syncOverlay()
    return () => { overlays.delete(id); syncOverlay() }
  }, [active, focusFrame])
}
const BROWSER_ENGLISH = { ...ENGLISH, ...BROWSER_SERVICE_ENGLISH }
export function usePrototypeText() {
  const { language } = useBrowserEnvironment()
  const revision = useSyncExternalStore(subscribePluginLocale, getPluginLocaleRevision, getPluginLocaleRevision)
  useEffect(() => {
    void ensurePluginLocaleLoaded(resolvePluginLocale(language))
  }, [language])
  return useCallback((source: string, params?: Record<string, string | number>) => {
    void revision
    return translatePluginText(language, source, BROWSER_ENGLISH, params)
  }, [language, revision])
}
