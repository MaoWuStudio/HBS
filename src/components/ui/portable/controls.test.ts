// @vitest-environment jsdom
// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, it, vi } from 'vitest'
import { enhanceSearch, enhanceSelect } from './controls'

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals() })

it('preserves search selection on late attachment and restores the same field on disposal', () => {
  const field = document.body.appendChild(document.createElement('input'))
  field.type = 'search'
  field.value = '中文 query'
  field.focus()
  field.setSelectionRange(3, 5)
  const input = vi.fn()
  field.addEventListener('input', input)
  const previous = enhanceSearch(field, { clearLabel: 'Clear' })
  const dispose = enhanceSearch(field, { clearLabel: 'Clear' })
  previous()
  expect(document.querySelectorAll('.hbs-field-shell')).toHaveLength(1)
  expect(field.selectionStart).toBe(3)
  expect(field.selectionEnd).toBe(5)
  const clear = document.querySelector('button')!
  field.readOnly = true
  clear.click()
  expect(input).not.toHaveBeenCalled()
  field.readOnly = false
  clear.click()
  expect(input).toHaveBeenCalledOnce()
  expect(field.value).toBe('')
  expect(document.activeElement).toBe(field)
  dispose()
  expect(field.parentNode).toBe(document.body)
  expect(document.querySelector('button')).toBeNull()
  expect(field.hasAttribute('placeholder')).toBe(false)
})

it('leaves select changes and form data with the original document', () => {
  const form = document.body.appendChild(document.createElement('form'))
  const select = form.appendChild(document.createElement('select'))
  select.name = 'slot'
  select.append(new Option('One', 'a'), new Option('Two', 'b'))
  select.value = 'b'
  const dispose = enhanceSelect(select)
  expect(new FormData(form).get('slot')).toBe('b')
  select.value = 'a'
  dispose()
  expect(new FormData(form).get('slot')).toBe('a')
  expect(select.classList.contains('hbs-select')).toBe(false)
})

it('updates a late translation in a plugin without dispatching change or keeping a detached label', async () => {
  vi.stubGlobal('HTMLSelectedContentElement', HTMLElement)
  const select = document.body.appendChild(document.createElement('select'))
  const first = new Option('First', 'a'), second = new Option('Second', 'b')
  select.append(first, second)
  select.value = 'b'
  const changed = vi.fn()
  select.addEventListener('change', changed)
  const dispose = enhanceSelect(select)
  const label = select.querySelector('selectedcontent')!
  second.textContent = '新名称'
  await Promise.resolve()
  expect(label.textContent).toBe('新名称')
  expect(select.value).toBe('b')
  expect(changed).not.toHaveBeenCalled()
  dispose()
  second.textContent = 'Next'
  await Promise.resolve()
  expect(label.isConnected).toBe(false)
  expect(select.querySelector('button')).toBeNull()
})

it('searches labels, IANA IDs and offsets without changing the native form on cancellation', () => {
  const form = document.body.appendChild(document.createElement('form'))
  const select = form.appendChild(document.createElement('select'))
  select.name = 'zone'
  const tokyo = new Option('UTC+09:00 · Japan · Asia/Tokyo', 'Asia/Tokyo')
  tokyo.dataset.hbsLabel = 'Asia/Tokyo'
  tokyo.dataset.hbsDetail = 'UTC+09:00 · Japan'
  select.append(new Option('System', 'system'), tokyo)
  const change = vi.fn()
  select.addEventListener('change', change)
  const dispose = enhanceSelect(select, { searchLabel: 'Search', emptyLabel: 'Not found' })
  const trigger = form.querySelector('button')!
  trigger.click()
  const search = document.querySelector<HTMLInputElement>('[role=combobox]')!
  const type = (value: string) => {
    search.value = value
    search.dispatchEvent(new Event('input', { bubbles: true }))
  }
  type('unknown')
  expect(document.querySelector('[role=status]')?.textContent).toBe('Not found')
  type('asia/toKYO')
  expect(document.querySelectorAll('[role=option]')).toHaveLength(1)
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(document.activeElement).toBe(trigger)
  expect(new FormData(form).get('zone')).toBe('system')
  expect(change).not.toHaveBeenCalled()
  trigger.click()
  type('Japan +09')
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
  expect(change).not.toHaveBeenCalled()
  search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  expect(change).toHaveBeenCalledOnce()
  expect(new FormData(form).get('zone')).toBe('Asia/Tokyo')
  trigger.click()
  const option = document.querySelector('[role=option]')!
  expect(option.dispatchEvent(new MouseEvent('mousedown', { cancelable: true, bubbles: true, button: 0 }))).toBe(false)
  expect(document.activeElement).toBe(search)
  dispose()
  expect(select.hidden).toBe(false)
  expect(document.querySelector('[role=listbox]')).toBeNull()
  expect(trigger.isConnected).toBe(false)
})
