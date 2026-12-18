// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, type ReactNode } from 'react'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './TrashSessionSelectionBar.css'

export interface TrashToolbarProps {
  heading?: ReactNode
  totalCount?: number
  selectedCount?: number
  busy: boolean
  onRestoreSelected?: () => void
  onDeleteSelected?: () => void
  onToggleAll?: () => void
}

export function TrashToolbar({
  heading,
  totalCount = 0,
  selectedCount = 0,
  busy,
  onRestoreSelected,
  onDeleteSelected,
  onToggleAll,
}: TrashToolbarProps) {
  const uiText = usePrototypeText()
  const toolbarRef = useRef<HTMLDivElement>(null)
  const allSelected = totalCount > 0 && selectedCount === totalCount
  const hasSelection = selectedCount > 0
  const actionDisabled = busy || !hasSelection

  useEffect(() => {
    const bar = toolbarRef.current
    if (!bar || 'focusGroup' in HTMLElement.prototype) return
    const getItems = () => [...bar.querySelectorAll<HTMLButtonElement>('button')]
    const syncTabIndex = (active: HTMLButtonElement | null) => {
      const items = getItems()
      const target = active && items.includes(active) ? active : items[0] ?? null
      items.forEach((button) => {
        button.tabIndex = button === target ? 0 : -1
      })
    }
    syncTabIndex(null)
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLButtonElement) syncTabIndex(event.target)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const items = getItems()
      const currentIndex = items.findIndex((button) => button === document.activeElement)
      if (currentIndex < 0 || !items.length) return
      const rtl = getComputedStyle(bar).direction === 'rtl'
      let nextIndex: number | null = null
      if (event.key === 'ArrowRight') nextIndex = (currentIndex + (rtl ? -1 : 1) + items.length) % items.length
      else if (event.key === 'ArrowLeft') nextIndex = (currentIndex + (rtl ? 1 : -1) + items.length) % items.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = items.length - 1
      if (nextIndex === null) return
      event.preventDefault()
      syncTabIndex(items[nextIndex])
      items[nextIndex].focus()
    }
    bar.addEventListener('focusin', onFocusIn)
    bar.addEventListener('keydown', onKeyDown)
    return () => {
      bar.removeEventListener('focusin', onFocusIn)
      bar.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  return (
    <div className="hbs-trash-toolbar-sticky">
      <div className="hbs-trash-toolbar">
        {heading !== undefined ? (
          <div className="hbs-trash-toolbar-heading">{heading}</div>
        ) : <div />}
        <div
          ref={toolbarRef}
          className="hbs-trash-selection-actions"
          role="toolbar"
          aria-label={uiText('会话批量操作')}
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        >
          <button
            type="button"
            className="hbs-trash-selection-btn hbs-trash-selection-btn--primary"
            aria-disabled={actionDisabled ? 'true' : undefined}
            onClick={() => {
              if (!actionDisabled) onRestoreSelected?.()
            }}
          >
            {hasSelection
              ? uiText('恢复（{{count}}）', { count: selectedCount })
              : uiText('恢复')}
          </button>
          <button
            type="button"
            className="hbs-trash-selection-btn hbs-trash-selection-btn--danger"
            aria-disabled={actionDisabled ? 'true' : undefined}
            onClick={() => {
              if (!actionDisabled) onDeleteSelected?.()
            }}
          >
            {hasSelection
              ? uiText('永久删除（{{count}}）', { count: selectedCount })
              : uiText('永久删除')}
          </button>
          <button
            type="button"
            className="hbs-trash-selection-btn hbs-trash-selection-btn--toggle"
            aria-pressed={allSelected}
            aria-disabled={busy ? 'true' : undefined}
            onClick={() => {
              if (!busy) onToggleAll?.()
            }}
          >
            {uiText('全选')}
          </button>
        </div>
      </div>
    </div>
  )
}
