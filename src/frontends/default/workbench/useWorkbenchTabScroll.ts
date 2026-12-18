// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef } from 'react'

/** Scroll only the tab strip. Viewing a page must not scroll the conversation or reorder tabs. */
export function useWorkbenchTabScroll(selected: unknown, count: number) {
  const strip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = strip.current
    if (!root) return
    const show = () => {
      const active = root.querySelector<HTMLElement>('[data-tab-active="1"]')
      if (!active) return
      const bounds = root.getBoundingClientRect(), tab = active.getBoundingClientRect()
      if (tab.left < bounds.left) root.scrollLeft -= bounds.left - tab.left
      else if (tab.right > bounds.right) root.scrollLeft += tab.right - bounds.right
    }
    show()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(show)
    observer?.observe(root)
    return () => observer?.disconnect()
  }, [selected, count])
  return strip
}
