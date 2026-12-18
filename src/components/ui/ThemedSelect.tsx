// SPDX-License-Identifier: MPL-2.0
import { createElement, useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react'
import { syncSelectedContent } from './portable/selectedContent'

/** Keep selection, keyboard navigation and form semantics on the real select.
 * A shrinkable label lets long values ellipsize without hiding the picker icon. */
export function ThemedSelect({ children, onKeyDown, ...props }: ComponentPropsWithRef<'select'>) {
  const custom = !props.multiple && props.size === undefined && 'HTMLSelectedContentElement' in globalThis
  const content = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (content.current) syncSelectedContent(content.current)
  }, [children, props.value, custom])
  return <select {...props} data-hbs-select="" onKeyDown={event => {
    // Chromium targets the open picker's option. Keep its native keyboard
    // action without also closing the parent dialog or activating its shortcuts.
    if (event.target instanceof HTMLOptionElement) event.stopPropagation()
    onKeyDown?.(event)
  }}>
    {custom && <button type="button" className="hbs-select-label" tabIndex={-1}>
      {createElement('selectedcontent', { ref: content })}
    </button>}
    {children}
  </select>
}
