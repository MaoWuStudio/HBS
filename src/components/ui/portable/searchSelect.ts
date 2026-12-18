// SPDX-License-Identifier: MPL-2.0
import { placeAnchoredPopup } from '../../../../shared/ui/popupPlacement'

export interface SearchSelectOptions { searchLabel: string; emptyLabel: string }
let sequence = 0

function normalize(value: string) {
  return value.normalize('NFKC').trim().toLowerCase().replace(/[\s_/]+/gu, ' ')
}

/** Opt-in long-list projection. The form value and events stay with the original select. */
export function attachSearchSelect(select: HTMLSelectElement, options: SearchSelectOptions) {
  const doc = select.ownerDocument
  const win = doc.defaultView!
  const wasHidden = select.hidden
  const trigger = doc.createElement('button')
  const current = doc.createElement('span')
  const panel = doc.createElement('div')
  const query = doc.createElement('input')
  const list = doc.createElement('div')
  const id = 'hbs-search-select-' + ++sequence
  const label = select.getAttribute('aria-label') || select.labels?.[0]?.textContent?.trim() || options.searchLabel
  const lifetime = new AbortController()
  const signal = lifetime.signal
  trigger.type = 'button'
  trigger.className = 'hbs-search-select-trigger'
  trigger.setAttribute('aria-label', label)
  trigger.setAttribute('aria-haspopup', 'dialog')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.append(current)
  select.hidden = true
  select.after(trigger)
  panel.className = 'hbs-search-select'
  panel.id = id
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', label)
  if (typeof panel.showPopover === 'function') panel.popover = 'manual'
  query.type = 'search'
  query.autocomplete = 'off'
  query.placeholder = options.searchLabel
  query.setAttribute('aria-label', options.searchLabel)
  query.setAttribute('role', 'combobox')
  query.setAttribute('aria-autocomplete', 'list')
  query.setAttribute('aria-controls', id + '-list')
  query.setAttribute('aria-expanded', 'true')
  list.id = id + '-list'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', label)
  panel.append(query, list)
  let popup: AbortController | undefined
  let choices: HTMLOptionElement[] = []
  let active = -1

  function close(restore = false) {
    if (!popup) return
    popup.abort()
    popup = undefined
    panel.remove()
    list.replaceChildren()
    choices = []
    trigger.setAttribute('aria-expanded', 'false')
    trigger.removeAttribute('aria-controls')
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true })
  }

  function sync() {
    trigger.disabled = select.matches(':disabled')
    current.textContent = select.selectedOptions[0]?.text ?? ''
    trigger.setAttribute('aria-description', current.textContent)
    if (trigger.disabled) close()
  }
  function activate(index: number) {
    list.children[active]?.removeAttribute('data-active')
    active = index
    const node = list.children[index]
    if (!node) { query.removeAttribute('aria-activedescendant'); return }
    query.setAttribute('aria-activedescendant', node.id)
    node.setAttribute('data-active', '')
    node.scrollIntoView?.({ block: 'nearest' })
  }
  function place() {
    if (!popup) return
    if (!trigger.isConnected || select.matches(':disabled')) { close(); return }
    const anchor = trigger.getBoundingClientRect()
    const visual = win.visualViewport
    const viewport = { left: visual?.offsetLeft ?? 0, top: visual?.offsetTop ?? 0, width: visual?.width ?? win.innerWidth, height: visual?.height ?? win.innerHeight }
    const geometry = placeAnchoredPopup({ anchor, viewport, width: anchor.width, height: 360, align: 'start', side: 'bottom', maxHeight: 360 })
    const center = geometry.maxHeight < 125
    const height = center ? Math.min(360, viewport.height - 16) : geometry.maxHeight
    Object.assign(panel.style, {
      width: geometry.width + 'px', height: height + 'px', left: geometry.left + 'px',
      top: (center ? viewport.top + (viewport.height - height) / 2 : geometry.top) + 'px',
    })
  }
  function choose(index: number) {
    const option = choices[index]
    if (!option || option.matches(':disabled') || option.closest('select') !== select || select.matches(':disabled')) return
    const changed = !option.selected
    select.selectedIndex = option.index
    sync()
    close(true)
    if (changed) {
      select.dispatchEvent(new Event('input', { bubbles: true }))
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }
  function filter() {
    const words = normalize(query.value).split(' ')
    const fragment = doc.createDocumentFragment()
    choices = []
    let selected = -1
    for (const option of select.options) {
      if (option.hidden || option.matches(':disabled') || option.closest('optgroup[hidden]')) continue
      const searchable = normalize([option.text, option.value, option.dataset.hbsDetail, option.dataset.hbsKeywords].join(' '))
      if (!words.every(word => searchable.includes(word))) continue
      const index = choices.push(option) - 1
      const row = doc.createElement('div')
      row.id = id + '-' + index
      row.dataset.value = option.value
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(option.selected))
      if (option.selected) selected = index
      const title = doc.createElement('span')
      title.textContent = option.dataset.hbsLabel || option.text
      row.append(title)
      if (option.dataset.hbsDetail) {
        const detail = doc.createElement('small')
        detail.textContent = option.dataset.hbsDetail
        row.append(detail)
      }
      row.onclick = () => choose(index)
      fragment.append(row)
    }
    if (!choices.length) {
      const empty = doc.createElement('div')
      empty.setAttribute('role', 'status')
      empty.textContent = options.emptyLabel
      fragment.append(empty)
    }
    list.replaceChildren(fragment)
    list.scrollTop = 0
    activate(selected >= 0 ? selected : choices.length ? 0 : -1)
  }
  function open() {
    if (popup) { close(true); return }
    if (select.matches(':disabled')) return
    popup = new AbortController()
    const capture = { signal: popup.signal, capture: true }
    trigger.setAttribute('aria-controls', panel.id)
    trigger.setAttribute('aria-expanded', 'true')
    const host = trigger.closest('dialog,[role="dialog"],[data-anchored-popup]') ?? doc.body
    host.append(panel)
    panel.showPopover?.()
    query.value = ''
    place()
    filter()
    query.focus({ preventScroll: true })
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !trigger.contains(event.target)) close()
    }
    doc.addEventListener('pointerdown', outside, capture)
    doc.addEventListener('focusin', outside, capture)
    doc.addEventListener('scroll', event => { if (event.target !== list) place() }, capture)
    host.addEventListener('close', () => close(), capture)
    win.addEventListener('resize', place, capture)
    win.visualViewport?.addEventListener('resize', place, capture)
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : undefined
    resize?.observe(trigger)
    const visibility = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(entries => {
      if (!entries.at(-1)?.isIntersecting) close()
    }) : undefined
    visibility?.observe(trigger)
    popup.signal.addEventListener('abort', () => { resize?.disconnect(); visibility?.disconnect() })
  }

  trigger.onclick = open
  trigger.onkeydown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      open()
    }
  }
  // The listbox uses aria-activedescendant. Keep focus on the search field
  // through the following click, even inside a dialog that restores its own focus.
  panel.onmousedown = event => {
    if (event.button !== 0 || event.target === query) return
    if (event.target === list && event.offsetX >= list.clientWidth) return
    event.preventDefault()
  }
  query.oninput = filter
  query.onkeydown = event => {
    event.stopPropagation()
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Tab') { close(true); return }
    if (!['Enter', 'Escape', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Escape') close(true)
    else if (event.key === 'Enter') choose(active)
    else if (choices.length) activate((active + choices.length + (event.key === 'ArrowUp' ? -1 : 1)) % choices.length)
  }
  select.addEventListener('change', sync, { signal })
  select.form?.addEventListener('reset', () => { close(); queueMicrotask(sync) }, { signal })
  const observer = new MutationObserver(() => { sync(); if (popup) filter() })
  observer.observe(select, { attributes: true, childList: true, characterData: true, subtree: true })
  sync()
  return () => {
    lifetime.abort()
    observer.disconnect()
    close()
    trigger.remove()
    select.hidden = wasHidden
  }
}
