// SPDX-License-Identifier: MPL-2.0
import { placeAnchoredPopup } from '../../../../shared/ui/popupPlacement'
import { calendarLabels, mountCalendar, type CalendarLabels } from './calendarView'
import './calendar.css'

type Options = { end?: HTMLInputElement; locale?: string; timeZone?: () => string | undefined }
const enhanced = new WeakMap<HTMLInputElement, () => void>()
const panelName = 'hbs-date-panel'
let nextPanelId = 0

// Leave ownership, native editing, validation, and local date/time conversion with the original form.
export function enhanceDateField(input: HTMLInputElement, { end, locale, timeZone }: Options = {}): () => void {
  if (!['date', 'datetime-local', 'time'].includes(input.type)
    || end && (input === end || end.type !== 'date' || input.type !== 'date' || input.ownerDocument !== end.ownerDocument)) {
    throw new TypeError('Expected a date, time, datetime-local or a pair of distinct date inputs')
  }
  const fields = end ? [input, end] : [input]
  const events = new AbortController()
  let close: (() => void) | undefined
  const cleanup = fields.map(field => {
    enhanced.get(field)?.()
    const attrs = ['data-hbs-date-field', 'aria-haspopup', 'aria-expanded', 'aria-controls', 'aria-keyshortcuts']
    const saved = attrs.map(name => field.getAttribute(name))
    const open = () => {
      if (!fields.every(editable)) return
      if (close) { close(); return }
      const labels = calendarLabels(locale || field.closest('[lang]')?.getAttribute('lang') || navigator.language)
      close = showPanel(field, fields, labels, () => { close = undefined }, timeZone)
    }
    field.dataset.hbsDateField = ''
    field.setAttribute('aria-haspopup', 'dialog')
    field.setAttribute('aria-expanded', 'false')
    field.setAttribute('aria-keyshortcuts', [field.getAttribute('aria-keyshortcuts'), 'Alt+ArrowDown F4'].filter(Boolean).join(' '))
    field.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      if ((event.key === 'F4' && !event.altKey) || (event.key === 'ArrowDown' && event.altKey)) {
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) open()
      }
    }, { signal: events.signal })
    field.addEventListener('click', event => {
      if (event.defaultPrevented || !editable(field)) return
      event.preventDefault()
      open()
    }, { signal: events.signal })
    return () => {
      attrs.forEach((name, index) => saved[index] === null ? field.removeAttribute(name) : field.setAttribute(name, saved[index]))
      enhanced.delete(field)
    }
  })
  function dispose() {
    if (events.signal.aborted) return
    events.abort()
    close?.()
    cleanup.forEach(restore => restore())
  }
  fields.forEach(field => enhanced.set(field, dispose))
  return dispose
}

function editable(field: HTMLInputElement) {
  return field.isConnected && !field.matches(':disabled') && !field.readOnly && !field.closest('[hidden], [inert], dialog:not([open])')
}

function showPanel(field: HTMLInputElement, fields: HTMLInputElement[], labels: CalendarLabels, onClose: () => void,
  timeZone?: Options['timeZone']) {
  const document = field.ownerDocument
  const win = document.defaultView!
  const events = new AbortController()
  const capture = { capture: true, signal: events.signal }
  const registry = win.customElements
  if (!registry.get(panelName)) {
    registry.define(panelName, class extends HTMLElement {
      disconnectedCallback() { this.dispatchEvent(new Event('hbs-disconnect')) }
    })
  }
  const panel = document.createElement(panelName)
  panel.id = 'hbs-calendar-' + ++nextPanelId
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', field.getAttribute('aria-label') || field.labels?.[0]?.textContent?.trim() || labels.picker)
  if (typeof panel.showPopover === 'function') panel.popover = 'manual'
  field.setAttribute('aria-expanded', 'true')
  field.setAttribute('aria-controls', panel.id)
  const host = field.closest('dialog, [role="dialog"], [data-anchored-popup]') ?? document.body
  host.append(panel)
  const original = fields.map(target => target.value)
  const valid = () => fields.every((target, i) => editable(target) && target.value === original[i])
  function close(restore = false) {
    if (events.signal.aborted) return
    events.abort()
    observer.disconnect()
    resize?.disconnect()
    visibility?.disconnect()
    view.destroy()
    panel.remove()
    field.setAttribute('aria-expanded', 'false')
    field.removeAttribute('aria-controls')
    onClose()
    if (restore && field.isConnected) field.focus({ preventScroll: true })
  }
  const write = (values: string[]) => {
    if (!valid()) { close(); return }
    const changes = fields.flatMap((target, i) => target.value === values[i] ? [] : [{ target, value: values[i] }])
    for (const { target, value } of changes) {
      const probe = target.cloneNode(false) as HTMLInputElement
      probe.value = value
      if (!probe.validity.valid || (value && !probe.value)) {
        view.error(probe.validationMessage || labels.invalid)
        return
      }
    }
    // Commit a range atomically before any handler sees either end. Use the native
    // setter so React's value tracker also observes a user-initiated input event.
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!
    changes.forEach(({ target, value }) => setValue.call(target, value))
    close(true)
    for (const { target } of changes) {
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }
  const view = mountCalendar(panel, field, fields, labels, write, () => close(true), timeZone)
  const place = () => {
    if (!valid()) { close(); return }
    const rect = field.getBoundingClientRect()
    const viewport = win.visualViewport
    const bounds = { left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0, width: viewport?.width ?? win.innerWidth, height: viewport?.height ?? win.innerHeight }
    const position = placeAnchoredPopup({ anchor: rect, width: panel.offsetWidth, height: panel.scrollHeight + 2, viewport: bounds, side: 'bottom', align: 'start' })
    // A compact or zoomed view may have no side tall enough for a calendar.
    const centered = position.maxHeight < Math.min(panel.scrollHeight, 260)
    Object.assign(panel.style, {
      left: position.left + 'px',
      top: centered ? bounds.top + Math.max(8, (bounds.height - panel.scrollHeight) / 2) + 'px' : position.top + 'px',
      maxHeight: (centered ? bounds.height - 16 : position.maxHeight) + 'px',
    })
  }
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
  const visibility = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    if (!entries.at(-1)?.isIntersecting) close()
  })
  visibility?.observe(field)
  const observer = new MutationObserver(() => { if (!valid()) close() })
  for (const target of fields) {
    for (let node: HTMLElement | null = target; node; node = node.parentElement) {
      observer.observe(node, { childList: true, attributes: true, attributeFilter: ['open', 'disabled', 'readonly', 'hidden', 'inert', 'value'] })
    }
    target.addEventListener('input', () => close(), { signal: events.signal })
    resize?.observe(target)
  }
  panel.addEventListener('hbs-disconnect', () => close(), { signal: events.signal })
  // Keep slider drafts private until the user applies the selected time.
  for (const type of ['input', 'change']) panel.addEventListener(type, event => event.stopPropagation())
  const outside = (event: Event) => {
    if (event.target instanceof Node && event.target !== field && !panel.contains(event.target)) close()
  }
  win.addEventListener('pointerdown', outside, capture)
  win.addEventListener('focusin', outside, capture)
  win.addEventListener('blur', () => close(), { signal: events.signal })
  win.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    event.preventDefault()
    event.stopImmediatePropagation()
    close(true)
  }, capture)
  win.addEventListener('resize', place, { signal: events.signal })
  win.visualViewport?.addEventListener('resize', place, { signal: events.signal })
  win.addEventListener('scroll', event => { if (!(event.target instanceof Node && panel.contains(event.target))) place() }, capture)
  panel.showPopover?.()
  resize?.observe(panel)
  place()
  view.focus()
  return close
}
