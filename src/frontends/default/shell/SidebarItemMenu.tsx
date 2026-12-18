// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight } from 'lucide-react'
import './SidebarItemMenu.css'

export type SidebarMenuEntry = { separator: true } | {
  label: string
  icon?: ReactNode
  title?: string
  disabled?: boolean
  checked?: boolean
  danger?: boolean
  action?: () => void
  children?: SidebarMenuEntry[]
}

/** The same menu surface serves pointer, context-menu and keyboard entry points. */
export function SidebarItemMenu({ items, x, y, label, anchor, focus = true, onClose, onRootClose }: {
  items: SidebarMenuEntry[]
  x?: number
  y?: number
  label: string
  anchor?: HTMLButtonElement
  focus?: boolean
  onClose: () => void
  onRootClose: () => void
}) {
  const root = useRef<HTMLDivElement>(null), buttons = useRef(new Map<number, HTMLButtonElement>())
  const focused = useRef(false)
  const [opened, setOpened] = useState<{ index: number; focus: boolean } | null>(null)
  const current = opened && items[opened.index]
  const children = current && !('separator' in current) ? current.children : undefined
  useLayoutEffect(() => {
    const element = root.current!
    element.style.setProperty('-webkit-app-region', 'no-drag')
    element.showPopover?.()
    return () => { if (element.isConnected) element.hidePopover?.() }
  }, [])
  useLayoutEffect(() => {
    const menu = root.current!
    const place = () => {
      const view = window.visualViewport
      const leftEdge = (view?.offsetLeft ?? 0) + 8, topEdge = (view?.offsetTop ?? 0) + 8
      const rightEdge = leftEdge + (view?.width ?? window.innerWidth) - 16, bottomEdge = topEdge + (view?.height ?? window.innerHeight) - 16
      menu.style.maxWidth = `${rightEdge - leftEdge}px`
      menu.style.maxHeight = `${bottomEdge - topEdge}px`
      const bounds = menu.getBoundingClientRect(), target = anchor?.getBoundingClientRect()
      let left = target ? target.right + 4 : x ?? leftEdge
      if (target && left + bounds.width > rightEdge) left = target.left - bounds.width - 4
      Object.assign(menu.style, { left: `${Math.max(leftEdge, Math.min(left, rightEdge - bounds.width))}px`, top: `${Math.max(topEdge, Math.min(target?.top ?? y ?? topEdge, bottomEdge - bounds.height))}px` })
      if (focus && !focused.current) { menu.querySelector<HTMLButtonElement>(':scope > .hbs-item-menu-entry > button:not(:disabled)')?.focus({ preventScroll: true }); focused.current = true }
    }
    place()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    observer?.observe(menu)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => { observer?.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [anchor, x, y, focus, items])
  return <div ref={root} role="menu" aria-label={label} data-screen-label="会话菜单" className="hbs-item-menu" popover={typeof HTMLElement.prototype.showPopover === 'function' ? 'manual' : undefined}
    onKeyDown={event => {
      if (event.target instanceof Element && event.target.closest('[role="menu"]') !== event.currentTarget) return
      const available = [...buttons.current.entries()].filter(([, button]) => !button.disabled)
      const index = available.findIndex(([, button]) => button === document.activeElement)
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation(); setOpened(null)
        available[event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + available.length) % available.length]?.[1].focus()
      } else if (event.key === 'ArrowRight') {
        const entry = items[available[index]?.[0]]
        if (entry && !('separator' in entry) && !entry.disabled && entry.children?.length) { event.preventDefault(); event.stopPropagation(); setOpened({ index: available[index][0], focus: true }) }
      } else if (event.key === 'Escape' || event.key === 'ArrowLeft' && anchor) {
        event.preventDefault(); event.stopPropagation(); onClose(); anchor?.focus()
      } else if (event.key === 'Tab') { onRootClose() }
    }}>
    {items.map((entry, index) => 'separator' in entry ? <div role="separator" key={index} /> : <div className="hbs-item-menu-entry" key={entry.label} onMouseMove={event => {
      // Opening/focusing a submenu can move content under a stationary pointer.
      // Only pointer movement in this level may replace a keyboard-open submenu.
      if ((event.target as Element).closest('[role="menu"]') !== root.current) return
      setOpened(previous => !entry.disabled && entry.children?.length ? previous?.index === index ? previous : { index, focus: false } : null)
    }}>
      <button ref={node => { if (node) buttons.current.set(index, node); else buttons.current.delete(index) }} type="button" role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={entry.checked} aria-haspopup={entry.children ? 'menu' : undefined} aria-expanded={entry.children ? opened?.index === index : undefined} disabled={entry.disabled} data-danger={entry.danger || undefined} title={entry.title}
        onClick={() => { if (entry.disabled) return; if (entry.children) setOpened({ index, focus: true }); else entry.action?.() }}>
        <span className="hbs-item-menu-icon" aria-hidden="true">{entry.icon}</span><span className="hbs-item-menu-label">{entry.label}</span>{entry.children ? <ChevronRight className="hbs-item-menu-end" /> : entry.checked ? <Check className="hbs-item-menu-end" /> : null}
      </button>
      {opened?.index === index && children && <SidebarItemMenu items={children} label={entry.label} anchor={buttons.current.get(index)} focus={opened.focus} onClose={() => setOpened(null)} onRootClose={onRootClose} />}
    </div>)}
  </div>
}
