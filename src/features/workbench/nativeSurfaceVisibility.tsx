// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

type SurfaceBounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>
type OverlayElements = () => readonly (Element | null | undefined)[] | undefined
const NativeSurfaceVisibility = createContext<(bounds?: SurfaceBounds) => boolean>(() => true)
const NativeSurfaceHasBlockers = createContext(false)
const NativeSurfaceOverlay = createContext<((elements: OverlayElements) => () => void) | null>(null)

/** Native embedded views must yield to application dialogs drawn in the renderer. */
export function NativeSurfaceVisibilityProvider({ visible, children }: { visible: boolean; children: ReactNode }) {
  const parentHasBlockers = useContext(NativeSurfaceHasBlockers)
  const parentVisible = useContext(NativeSurfaceVisibility)
  const [blockers, setBlockers] = useState<Map<symbol, OverlayElements>>(() => new Map())
  const registerOverlay = useCallback((elements: OverlayElements) => {
    const token = Symbol('native-surface-overlay')
    setBlockers((current) => new Map(current).set(token, elements))
    return () => setBlockers((current) => {
      const next = new Map(current)
      next.delete(token)
      return next
    })
  }, [])
  const isVisible = useCallback((bounds?: SurfaceBounds) => {
    if (!parentVisible(bounds) || !visible) return false
    for (const elements of blockers.values()) {
      const overlay = elements()
      // Dialogs without a bounded region still block every native surface.
      if (!bounds || !overlay) return false
      if (overlay.some(element => {
        if (!element?.isConnected || getComputedStyle(element).visibility === 'hidden') return false
        const rect = element.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && rect.left < bounds.right && rect.right > bounds.left && rect.top < bounds.bottom && rect.bottom > bounds.top
      })) return false
    }
    return true
  }, [parentVisible, visible, blockers])
  return <NativeSurfaceOverlay.Provider value={registerOverlay}>
    <NativeSurfaceHasBlockers.Provider value={parentHasBlockers || blockers.size > 0}><NativeSurfaceVisibility.Provider value={isVisible}>{children}</NativeSurfaceVisibility.Provider></NativeSurfaceHasBlockers.Provider>
  </NativeSurfaceOverlay.Provider>
}

export function useNativeSurfaceVisible(surface?: RefObject<HTMLElement | null>, bounds?: () => SurfaceBounds | undefined) {
  const hasBlockers = useContext(NativeSurfaceHasBlockers)
  const isVisible = useContext(NativeSurfaceVisibility)
  const currentBounds = useRef(bounds)
  currentBounds.current = bounds
  const [visible, setVisible] = useState(true)
  const lastVisible = useRef(visible)
  useLayoutEffect(() => {
    if (!surface) return
    let frame = 0
    const sync = () => {
      const next = hasBlockers ? isVisible(currentBounds.current?.() ?? surface.current?.getBoundingClientRect()) : isVisible()
      if (next !== lastVisible.current) { lastVisible.current = next; setVisible(next) }
      // Floating panels and lazy popup content can move without a React update.
      if (hasBlockers) frame = requestAnimationFrame(sync)
    }
    sync()
    return () => cancelAnimationFrame(frame)
  }, [isVisible, surface, hasBlockers])
  return surface ? visible : isVisible()
}

export function useNativeSurfaceOverlay(active: boolean, elements?: OverlayElements) {
  const register = useContext(NativeSurfaceOverlay)
  const currentElements = useRef(elements)
  currentElements.current = elements
  useEffect(() => active ? register?.(() => currentElements.current?.()) : undefined, [active, register])
}
