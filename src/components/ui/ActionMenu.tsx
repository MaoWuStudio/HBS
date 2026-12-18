// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight } from 'lucide-react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { AnchoredPopup, type PopupAnchor } from './AnchoredPopup'
import './ActionMenu.css'

export function isContextMenuKey(event: KeyboardEvent | globalThis.KeyboardEvent) {
  const native = 'nativeEvent' in event ? event.nativeEvent : event
  return !event.defaultPrevented && !native.isComposing && native.keyCode !== 229
    && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))
}

export function contextMenuAnchor(event: { clientX: number; clientY: number; button: number }, trigger: HTMLElement): PopupAnchor {
  return event.button === 2 || event.clientX || event.clientY
    ? { left: event.clientX, top: event.clientY, trigger }
    : trigger
}

interface MenuControls {
  back: () => void
  done: () => void
}

interface ActionMenuEntry {
  label: string
  icon?: ReactNode
  sep?: boolean
  disabled?: boolean
  danger?: boolean
  shortcut?: string
  checked?: boolean
  selection?: 'single' | 'multiple'
  opensOverlay?: boolean
  click?: () => void
  submenu?: readonly ActionMenuEntry[]
  panel?: (controls: MenuControls) => ReactNode
}

interface Props {
  id?: string
  anchor: PopupAnchor
  name: string
  screenLabel: string
  heading?: boolean
  notice?: string
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  zIndex?: number
  items: readonly ActionMenuEntry[]
  onDismiss: () => void
}

const enabled = 'button[data-action-index]:not(:disabled)'

/** Actions leave the menu on Tab. Nested lists and editors own Escape one layer at a time. */
export function ActionMenu({ anchor, screenLabel, heading, name, notice, id, side, align, zIndex, items, onDismiss }: Props) {
  const text = usePrototypeText()
  const root = useRef<HTMLDivElement>(null)
  const [path, setPath] = useState<number[]>([])
  const returnIndex = useRef<number | null>(null)
  const trigger = anchor instanceof HTMLElement ? anchor : anchor.trigger
  const owner = trigger?.closest('dialog[open], [data-anchored-popup], [role="dialog"]') ?? document.body
  let current = items
  let parent: ActionMenuEntry | undefined
  for (const index of path) {
    parent = current[index]
    current = parent?.submenu ?? []
  }
  const panel = parent?.panel
  const editing = Boolean(panel)
  const close = (restore = true) => {
    if (restore && trigger?.isConnected) {
      const focusable = 'button:not(:disabled), a[href], [tabindex], input:not(:disabled)'
      const target = trigger.matches(focusable) ? trigger : trigger.querySelector<HTMLElement>(focusable)
      target?.focus({ preventScroll: true })
    }
    onDismiss()
  }
  const back = () => {
    if (!path.length) { close(); return }
    returnIndex.current = path.at(-1)!
    setPath(path.slice(0, -1))
  }
  useLayoutEffect(() => {
    const menu = root.current
    if (!menu) return
    const previous = returnIndex.current
    returnIndex.current = null
    const restore = previous === null ? null : menu.querySelector<HTMLElement>(`[data-action-index="${previous}"]:not(:disabled)`)
    const first = menu.querySelector<HTMLElement>(editing ? 'input:not(:disabled),button:not(:disabled)' : `${enabled}:not([data-action-index="back"])`)
    const selected = menu.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)')
    const target = restore ?? selected ?? first ?? menu.querySelector<HTMLElement>(enabled) ?? menu
    target.focus({ preventScroll: true })
  }, [path, trigger, editing])

  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Nested portals bubble through React even when they do not belong to this list.
    if (event.target instanceof Element && event.target.closest('[data-anchored-popup]') !== event.currentTarget) return
    event.stopPropagation()
    if (panel || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Tab') {
      // Resume the browser's native tab order at the invoker, not at the end of the portal.
      close()
      return
    }
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(enabled)]
    const index = buttons.findIndex(button => button === document.activeElement)
    if (event.key === 'ArrowLeft' && path.length) { event.preventDefault(); back(); return }
    if (event.key === 'ArrowRight' && buttons[index]?.hasAttribute('aria-haspopup')) {
      event.preventDefault()
      buttons[index].click()
      return
    }
    if (!buttons.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
    buttons[next].focus({ preventScroll: true })
    buttons[next].scrollIntoView?.({ block: 'nearest' })
  }

  return createPortal(<AnchoredPopup ref={root} anchor={anchor} side={side} align={align} id={id}
    className="hbs-action-menu" data-screen-label={screenLabel} role={panel ? 'dialog' : 'menu'} tabIndex={-1}
    aria-label={parent?.label ?? name} onKeyDown={keydown} onDismiss={onDismiss} onEscape={back}
    style={{ minWidth: 176, maxWidth: 290, zIndex: zIndex ?? 145 }}
    onClick={event => event.stopPropagation()}>
    {panel ? panel({ back, done: () => close() }) : <>
      {parent ? <button type="button" role="menuitem" className="hbs-action-row" data-action-index="back" tabIndex={-1} aria-label={text('返回')}
        onClick={back}><ChevronRight size={14} aria-hidden="true" style={{ transform: 'rotate(180deg)' }} />{parent.label}</button>
        : heading && <div className="hbs-action-heading" data-hbs-tooltip={name}>{name}</div>}
      {current.map((item, index) => <div key={index} role="none">
        {item.sep && <div className="hbs-action-separator" role="separator" />}
        {item.label && <button type="button" role={item.checked === undefined ? 'menuitem' : item.selection === 'single' ? 'menuitemradio' : 'menuitemcheckbox'}
          aria-checked={item.checked} aria-haspopup={item.panel ? 'dialog' : item.submenu ? 'menu' : undefined}
          data-action-index={index} data-danger={item.danger || undefined} className="hbs-action-row" tabIndex={-1}
          disabled={item.disabled} onPointerMove={event => {
            if (!item.disabled && event.pointerType === 'mouse' && document.activeElement !== event.currentTarget) {
              event.currentTarget.focus({ preventScroll: true })
            }
          }} onClick={() => {
            if (item.panel || item.submenu) { setPath([...path, index]); return }
            if (item.selection !== 'multiple' || item.opensOverlay) close(!item.opensOverlay)
            item.click?.()
          }}>
          {item.icon}
          <span>{item.label}</span>
          {item.shortcut && <kbd>{item.shortcut}</kbd>}
          {item.checked && <Check size={14} aria-hidden="true" />}
          {(item.panel || item.submenu) && <ChevronRight size={14} aria-hidden="true" />}
        </button>}
      </div>)}
      {!parent && notice && <p className="hbs-action-notice">{notice}</p>}
    </>}
  </AnchoredPopup>, owner)
}
