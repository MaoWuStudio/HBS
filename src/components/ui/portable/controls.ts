// SPDX-License-Identifier: MPL-2.0
import { attachSearchSelect, type SearchSelectOptions } from './searchSelect'
import { syncSelectedContent } from './selectedContent'
import './controls.css'

const attached = new WeakMap<Element, () => void>()

function glyph(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const line = document.createElementNS(svg.namespaceURI, 'path')
  line.setAttribute('d', path)
  svg.append(line)
  return svg
}

/** Preserve the actual input, including IME, selection, listeners and form ownership. */
export function enhanceSearch(input: HTMLInputElement, { clearLabel }: { clearLabel: string }) {
  if (!['search', 'text'].includes(input.type) || !clearLabel.trim()) throw new TypeError('A text field and clear label are required.')
  attached.get(input)?.()
  if (!input.parentNode || input.closest('label')) throw new TypeError('Mount a standalone input before enhancing it.')
  const selection = input === document.activeElement
    ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection } : undefined
  const placeholder = input.getAttribute('placeholder')
  if (!placeholder) input.placeholder = ' '
  const shell = document.createElement('div')
  shell.className = 'hbs-field-shell'
  const label = document.createElement('label')
  const clear = document.createElement('button')
  clear.type = 'button'
  clear.className = 'hbs-field-clear'
  clear.setAttribute('aria-label', clearLabel)
  clear.append(glyph('M6 6l12 12M6 18L18 6'))
  input.before(shell)
  label.append(glyph('M18 10a8 8 0 1 1-16 0a8 8 0 0 1 16 0M16 16l6 6'), input)
  shell.append(label, clear)
  if (selection) {
    input.focus({ preventScroll: true })
    input.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined)
  }
  const key = (event: KeyboardEvent) => {
    if ((event.key === 'Escape' || event.key === 'Enter') && (event.isComposing || event.keyCode === 229)) event.stopPropagation()
  }
  clear.onmousedown = event => event.preventDefault()
  clear.onclick = () => {
    if (input.matches(':disabled') || input.readOnly || !input.value) return
    input.focus({ preventScroll: true })
    input.value = ''
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  input.addEventListener('keydown', key)
  const dispose = () => {
    if (attached.get(input) !== dispose) return
    input.removeEventListener('keydown', key)
    if (!placeholder && input.placeholder === ' ') {
      if (placeholder === null) input.removeAttribute('placeholder')
      else input.placeholder = placeholder
    }
    if (label.contains(input)) shell.replaceWith(input)
    else shell.remove()
    attached.delete(input)
  }
  attached.set(input, dispose)
  return dispose
}

/** A native select stays authoritative; custom option markup is progressive enhancement. */
export function enhanceSelect(select: HTMLSelectElement, options?: SearchSelectOptions) {
  attached.get(select)?.()
  if (options && !select.multiple && !select.hasAttribute('size') && select.parentNode) {
    const detach = attachSearchSelect(select, options)
    const dispose = () => {
      if (attached.get(select) !== dispose) return
      detach()
      attached.delete(select)
    }
    attached.set(select, dispose)
    return dispose
  }
  const ownClass = !select.classList.contains('hbs-select')
  select.classList.add('hbs-select')
  let button: HTMLButtonElement | undefined
  let labels: MutationObserver | undefined
  if ('HTMLSelectedContentElement' in globalThis && !select.multiple && !select.hasAttribute('size') && !select.querySelector('button')) {
    button = document.createElement('button')
    button.type = 'button'
    button.className = 'hbs-select-label'
    button.tabIndex = -1
    const label = document.createElement('selectedcontent')
    button.append(label)
    select.prepend(button)
    syncSelectedContent(label)
    labels = new MutationObserver(() => syncSelectedContent(label))
    labels.observe(select, { childList: true, subtree: true, characterData: true })
  }
  const key = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLOptionElement) event.stopPropagation()
  }
  select.addEventListener('keydown', key)
  const dispose = () => {
    if (attached.get(select) !== dispose) return
    select.removeEventListener('keydown', key)
    labels?.disconnect()
    button?.remove()
    if (ownClass) select.classList.remove('hbs-select')
    attached.delete(select)
  }
  attached.set(select, dispose)
  return dispose
}
