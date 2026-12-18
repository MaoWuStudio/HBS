// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'

const DEFAULT_WIDTH = 192
const STORAGE_KEY = 'hbs-file-tree-width'
const MIN_PANE_WIDTH = 120

/** The navigator keeps its preferred width across placements; both panes retain usable space. */
export function useWorkbenchFileTreeResize(enabled: boolean) {
  const container = useRef<HTMLDivElement>(null)
  const [preferredWidth, setPreferredWidth] = useState(() => {
    try { const saved = Number(window.localStorage.getItem(STORAGE_KEY)); return Number.isFinite(saved) && saved >= MIN_PANE_WIDTH ? saved : DEFAULT_WIDTH } catch { return DEFAULT_WIDTH }
  })
  const preferred = useRef(preferredWidth)
  const [available, setAvailable] = useState(0)
  const maximum = available ? Math.max(MIN_PANE_WIDTH, available - MIN_PANE_WIDTH) : Infinity
  const width = Math.max(MIN_PANE_WIDTH, Math.min(preferredWidth, maximum))
  const limits = useRef({ maximum, width }); limits.current = { maximum, width }
  const drag = useRef<{ x: number; width: number; cursor: string; userSelect: string } | null>(null)
  const save = () => { try { window.localStorage.setItem(STORAGE_KEY, String(preferred.current)) } catch { /* Retain the in-memory preference when storage is unavailable. */ } }
  const setWidth = (value: number) => { preferred.current = Math.round(Math.max(MIN_PANE_WIDTH, Math.min(value, limits.current.maximum))); setPreferredWidth(preferred.current) }
  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => { if (element.clientWidth > 0) setAvailable(element.clientWidth) }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [])
  useEffect(() => {
    const finish = () => {
      if (!drag.current) return
      document.body.style.cursor = drag.current.cursor
      document.body.style.userSelect = drag.current.userSelect
      delete document.body.dataset.hbsPanelResizing
      drag.current = null
      save()
    }
    const move = (event: globalThis.MouseEvent) => { if (drag.current) setWidth(drag.current.width + event.clientX - drag.current.x) }
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', finish); window.addEventListener('blur', finish)
    return () => { finish(); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', finish); window.removeEventListener('blur', finish) }
  }, [enabled])
  const start = (event: MouseEvent<HTMLElement>) => {
    if (!enabled || event.button !== 0) return
    event.preventDefault()
    drag.current = { x: event.clientX, width: limits.current.width, cursor: document.body.style.cursor, userSelect: document.body.style.userSelect }
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'; document.body.dataset.hbsPanelResizing = 'file-tree'
  }
  const reset = () => { setWidth(DEFAULT_WIDTH); save() }
  const key = (event: KeyboardEvent<HTMLElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
    event.preventDefault()
    setWidth(event.key === 'Home' ? DEFAULT_WIDTH : limits.current.width + (event.key === 'ArrowLeft' ? -16 : 16)); save()
  }
  return { container, width, maximum: Number.isFinite(maximum) ? maximum : undefined, minimum: MIN_PANE_WIDTH, start, reset, key }
}
