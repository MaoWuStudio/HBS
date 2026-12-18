// SPDX-License-Identifier: MPL-2.0
import {
  cloneElement,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactElement,
} from 'react'
import type { HbsPluginQuickAction } from '@hongbaoshu/frontend-api/plugin'

export function ExtensionQuickMenu({
  items,
  children,
  run,
}: {
  items?: readonly HbsPluginQuickAction[]
  children: ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>
  run(item: HbsPluginQuickAction, anchor: HTMLElement): void
}) {
  const id = useId(),
    anchor = useRef<HTMLSpanElement>(null),
    menu = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const touch = useRef(false)
  const focusFirst = useRef(false)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const cancel = () => clearTimeout(timer.current)
  const leave = () => {
    cancel()
    timer.current = setTimeout(() => setPosition(null), 120)
  }
  const show = (keyboard: boolean) => {
    cancel()
    const rect = anchor.current?.getBoundingClientRect()
    if (!rect) return
    focusFirst.current = keyboard
    setPosition({
      left: rect.right + 240 < innerWidth ? rect.right + 5 : Math.max(4, rect.left - 235),
      top: Math.max(4, Math.min(rect.top, innerHeight - 44 * (items?.length ?? 0) - 12)),
    })
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  useLayoutEffect(() => {
    if (!position || !menu.current) return
    const node = menu.current
    node.showPopover?.()
    const rect = anchor.current?.getBoundingClientRect()
    if (rect) {
      const { width, height } = node.getBoundingClientRect()
      const left = rect.right + 5 + width <= innerWidth - 4 ? rect.right + 5 : rect.left - width - 5
      node.style.left = Math.max(4, Math.min(innerWidth - width - 4, left)) + 'px'
      node.style.top = Math.max(4, Math.min(innerHeight - height - 4, rect.top)) + 'px'
    }
    return () => {
      if (node.isConnected) node.hidePopover?.()
    }
  }, [position, items?.length])
  useEffect(() => {
    const onDragStart = () => {
      cancel()
      setPosition(null)
    }
    window.addEventListener('hbs:activity-bar-drag-start', onDragStart)
    return () => window.removeEventListener('hbs:activity-bar-drag-start', onDragStart)
  }, [])
  useEffect(() => {
    if (!position) return
    if (focusFirst.current) menu.current?.querySelector('button')?.focus()
    const outside = (e: Event) => {
      if (e.target instanceof Node && !anchor.current?.contains(e.target) && !menu.current?.contains(e.target))
        setPosition(null)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [position])
  const choices = useRef(items)
  choices.current = items
  useEffect(() => {
    if (!items?.length) setPosition(null)
  }, [items?.length])
  if (!items?.length) return children
  const close = () => {
    cancel()
    setPosition(null)
    anchor.current?.querySelector('button')?.focus()
  }
  return (
    <span
      ref={anchor}
      className="extension-quick-anchor"
      onMouseEnter={() => {
        if (typeof document !== 'undefined' && document.documentElement.dataset.hbsActivityBarReordering === '1')
          return
        show(false)
      }}
      onMouseLeave={leave}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          close()
          event.stopPropagation()
        }
        if (event.key === 'ArrowRight' || (event.altKey && event.key === 'ArrowDown')) {
          event.preventDefault()
          show(true)
        }
      }}
    >
      {cloneElement(children, {
        'aria-haspopup': 'menu',
        'aria-expanded': !!position,
        'aria-controls': position ? id : undefined,
        onPointerDown: (e) => {
          children.props.onPointerDown?.(e)
          touch.current = false
          if (e.pointerType === 'touch') {
            cancel()
            timer.current = setTimeout(() => {
              touch.current = true
              show(true)
            }, 450)
          }
        },
        onPointerUp: (e) => {
          cancel()
          children.props.onPointerUp?.(e)
        },
        onPointerCancel: cancel,
        onClick: (e) => {
          if (!children.props.onClick || touch.current) {
            show(true)
            return
          }
          setPosition(null)
          children.props.onClick(e)
        },
      })}
      {position && (
        <div
          popover={typeof HTMLElement.prototype.showPopover === 'function' ? 'manual' : undefined}
          id={id}
          role="menu"
          ref={menu}
          aria-label={children.props['aria-label']}
          style={position}
          className="extension-quick-menu"
          onMouseEnter={cancel}
          onMouseLeave={leave}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Escape') {
              event.preventDefault()
              close()
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const buttons = [...event.currentTarget.querySelectorAll('button')]
              buttons[
                (buttons.indexOf(document.activeElement as HTMLButtonElement) +
                  (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) %
                  buttons.length
              ]?.focus()
            }
          }}
        >
          {items.map((item) => (
            <button
              type="button"
              key={item.id}
              role="menuitem"
              data-tone={item.tone}
              onClick={() => {
                const button = anchor.current?.querySelector('button')
                close()
                if (button && choices.current?.includes(item)) run(item, button)
              }}
            >
              <span>
                {item.label}
                {item.description && <small>{item.description}</small>}
              </span>
              {item.badge && <b>{item.badge}</b>}
            </button>
          ))}
        </div>
      )}
    </span>
  )
}
