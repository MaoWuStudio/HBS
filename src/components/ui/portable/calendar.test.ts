// @vitest-environment jsdom
// SPDX-License-Identifier: MPL-2.0
import { afterEach, expect, it, vi } from 'vitest'
import { enhanceDateField } from './calendar'

const cleanup: Array<() => void> = []
const panel = () => document.querySelector<HTMLElement>('hbs-date-panel')!
const click = (selector: string) => panel().querySelector<HTMLElement>(selector)!.click()
const key = (key: string, init: KeyboardEventInit = {}) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init }),
)
const input = (type: string, value = '') => {
  const field = document.createElement('input')
  field.type = type
  field.value = value
  document.body.append(field)
  return field
}
afterEach(() => {
  cleanup.splice(0).forEach(fn => fn())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('preserves the real input, keyboard editing and focus, and clears a value once', () => {
  const field = input('datetime-local', '2024-02-28T22:03')
  const change = vi.fn(), edit = vi.fn()
  field.onchange = change
  field.oninput = edit
  field.setAttribute('aria-keyshortcuts', 'Ctrl+K')
  const parent = field.parentElement
  const release = enhanceDateField(field, { locale: 'zh-CN' })
  cleanup.push(release)
  field.focus()
  key('ArrowDown', { altKey: true, isComposing: true })
  expect(panel()).toBeNull()
  key('ArrowDown', { altKey: true })
  expect(panel().getAttribute('role')).toBe('dialog')
  expect(field.parentElement).toBe(parent)
  expect(field.type).toBe('datetime-local')
  key('Escape', { isComposing: true })
  expect(panel()).toBeTruthy()
  key('ArrowRight')
  key('Enter')
  expect(field.value).toBe('2024-02-28T22:03')
  click('.hbs-date-apply')
  expect(field.value).toBe('2024-02-29T22:03')
  expect(document.activeElement).toBe(field)
  expect(change).toHaveBeenCalledOnce()
  expect(edit).toHaveBeenCalledOnce()
  field.click()
  click('[data-iso-date="2024-03-01"]')
  key('Escape')
  expect(field.value).toBe('2024-02-29T22:03')
  expect(change).toHaveBeenCalledOnce()
  field.click()
  const clear = [...panel().querySelectorAll('button')].find(button => button.textContent === '清空')!
  clear.click()
  expect(field.value).toBe('')
  expect(change).toHaveBeenCalledTimes(2)
  release()
  field.click()
  expect(field.getAttribute('aria-keyshortcuts')).toBe('Ctrl+K')
  expect(field.hasAttribute('data-hbs-date-field')).toBe(false)
  expect(panel()).toBeNull()
})

it('edits independent date boundaries and publishes the final pair before either input event', () => {
  const start = input('date'), end = input('date')
  const snapshots: string[][] = []
  for (const field of [start, end]) field.oninput = () => snapshots.push([start.value, end.value])
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 0, 2, 16))
  cleanup.push(enhanceDateField(start, { end, locale: 'en' }))
  end.click()
  click('[data-iso-date="2026-01-12"]')
  click('.hbs-date-apply')
  expect(snapshots).toEqual([['', '2026-01-12']])
  start.click()
  click('[data-iso-date="2026-01-01"]')
  click('[data-iso-date="2026-01-05"]')
  click('.hbs-date-apply')
  expect(snapshots.slice(1)).toEqual([['2026-01-01', '2026-01-05'], ['2026-01-01', '2026-01-05']])
  start.click()
  const week = [...panel().querySelectorAll('button')].find(button => button.textContent === 'Last 7 days')!
  week.click()
  expect(start.value).toBe('2026-01-01')
  click('.hbs-date-apply')
  expect([start.value, end.value]).toEqual(['2025-12-27', '2026-01-02'])
})

it('keeps local quiet-hour edits separate and discards a cancelled time draft', () => {
  const start = input('time', '23:00'), end = input('time', '08:00')
  cleanup.push(enhanceDateField(start), enhanceDateField(end))
  start.click()
  const minutes = panel().querySelector<HTMLInputElement>('input[name=minutes]')!
  minutes.value = '52'
  minutes.dispatchEvent(new Event('input', { bubbles: true }))
  click('.hbs-date-apply')
  end.click()
  const hours = panel().querySelector<HTMLInputElement>('input[name=hours]')!
  hours.value = '10'
  hours.dispatchEvent(new Event('input', { bubbles: true }))
  click('.hbs-date-cancel')
  expect([start.value, end.value]).toEqual(['23:52', '08:00'])
})

it('keeps focus on the active grid when navigating between calendar views', () => {
  const field = input('date', '2024-01-31')
  cleanup.push(enhanceDateField(field))
  field.click()
  const date = () => (document.activeElement as HTMLElement).dataset.isoDate
  key('PageDown')
  expect(date()).toBe('2024-02-29')
  key('ArrowRight')
  expect(date()).toBe('2024-03-01')
  key('Enter')
  const title = () => panel().querySelector<HTMLElement>('.air-datepicker-nav--title')!.focus()
  title()
  key('Enter')
  expect(document.activeElement?.closest('.-months-')).toBeTruthy()
  title()
  key('Enter')
  expect(document.activeElement?.closest('.-years-')).toBeTruthy()
  key('Enter')
  expect(document.activeElement?.closest('.-months-')).toBeTruthy()
  key('Enter')
  expect(document.activeElement?.closest('.-days-')).toBeTruthy()
  key('Escape')
  expect(field.value).toBe('2024-01-31')
})

it('honors native second precision and owns the time-only Tab cycle', () => {
  const field = input('time', '08:09:12')
  field.step = '1'
  cleanup.push(enhanceDateField(field))
  field.click()
  const start = document.activeElement
  key('Tab', { shiftKey: true })
  expect(document.activeElement).toBe(panel().querySelector('.hbs-date-apply'))
  key('Tab')
  expect(document.activeElement).toBe(start)
  const hours = start as HTMLInputElement
  hours.value = '10'
  hours.dispatchEvent(new Event('input', { bubbles: true }))
  key('Enter')
  expect(field.value).toBe('10:09:12')
})

it('opens from the whole field and commits typed clock digits and sliders as a single edit', () => {
  const field = input('time', '09:00')
  field.getBoundingClientRect = () => new DOMRect(40, 20, 440, 30)
  const onChange = vi.fn()
  field.onchange = onChange
  cleanup.push(enhanceDateField(field, { locale: 'zh-CN' }))
  field.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 123 }))
  const [hour, minute] = panel().querySelectorAll<HTMLInputElement>('.hbs-clock-values input')
  const [hours, minutes] = panel().querySelectorAll<HTMLInputElement>('input[type=range]')
  expect(document.activeElement).toBe(hour)
  const type = (input: HTMLInputElement, value: string) => {
    input.value = value
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
  }
  type(hour, '18')
  expect(document.activeElement).toBe(minute)
  type(minute, '75')
  click('.hbs-date-apply')
  expect(minute.getAttribute('aria-invalid')).toBe('true')
  click('.hbs-clock-segment:first-child [data-direction=up]')
  expect(minute.value).toBe('75')
  click('.hbs-clock-segment:first-child [data-direction=down]')
  expect(field.value).toBe('09:00')
  type(minute, '４５')
  expect([hours.value, minutes.value]).toEqual(['18', '45'])
  hours.value = '6'
  hours.dispatchEvent(new Event('input', { bubbles: true }))
  expect(hour.value).toBe('06')
  expect(field.value).toBe('09:00')
  key('Enter')
  expect(field.value).toBe('06:45')
  expect(onChange).toHaveBeenCalledOnce()
  expect(document.activeElement).toBe(field)
})

it('steps the hovered clock segment or slider independently without leaking scroll or editing the form', () => {
  const field = input('time', '09:30')
  cleanup.push(enhanceDateField(field))
  field.click()
  const [hour, minute] = panel().querySelectorAll<HTMLInputElement>('.hbs-clock-values input')
  const [hours, minutes] = panel().querySelectorAll<HTMLInputElement>('input[type=range]')
  const wheel = (target: Element, deltaY: number, init: WheelEventInit = {}) => target.dispatchEvent(
    new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...init }),
  )
  const outside = vi.fn()
  document.body.addEventListener('wheel', outside, { once: true })
  expect(document.activeElement).toBe(hour)
  expect(wheel(minute, -100)).toBe(false)
  expect(wheel(hours, 100)).toBe(false)
  expect([hour.value, minute.value]).toEqual(['08', '31'])
  expect(document.activeElement).toBe(hour)
  expect(outside).not.toHaveBeenCalled()
  expect(wheel(minutes, -100, { ctrlKey: true })).toBe(true)
  expect(wheel(hour, 0, { deltaX: 80 })).toBe(true)
  expect(wheel(field, 100)).toBe(true)
  expect([hour.value, minute.value]).toEqual(['08', '31'])
  click('.hbs-clock-segment:first-child [data-direction=up]')
  click('.hbs-clock-segment:last-child [data-direction=down]')
  expect([hours.value, minutes.value]).toEqual(['9', '30'])
  key('ArrowUp')
  expect(hour.value).toBe('10')
  expect(hour.getAttribute('aria-valuenow')).toBe('10')
  expect(field.value).toBe('09:30')
  key('Escape')
  expect(field.value).toBe('09:30')
  expect(panel()).toBeNull()
})

it('keeps wheel input inside the clock bounds and does not skip across a day', () => {
  const field = input('time', '23:00')
  cleanup.push(enhanceDateField(field))
  field.click()
  const [hour, minute] = panel().querySelectorAll<HTMLInputElement>('.hbs-clock-values input')
  hour.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
  minute.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }))
  expect([hour.value, minute.value]).toEqual(['23', '00'])
  expect(panel().querySelectorAll('.hbs-clock-step[aria-disabled=true]')).toHaveLength(2)
})

it('uses the currently selected time zone for Now and keeps the original date and seconds intact on edits', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T18:12:00Z'))
  let zone = 'UTC'
  const clock = input('time', '23:30')
  cleanup.push(enhanceDateField(clock, { locale: 'en', timeZone: () => zone }))
  clock.click()
  zone = 'Asia/Kathmandu'
  click('.hbs-date-actions button')
  click('.hbs-date-apply')
  expect(clock.value).toBe('23:57')
  const field = input('datetime-local', '2026-06-10T12:05:18')
  field.step = '1'
  cleanup.push(enhanceDateField(field))
  field.click()
  const minutes = panel().querySelectorAll<HTMLInputElement>('.hbs-clock-values input')[1]
  minutes.value = '23'
  minutes.dispatchEvent(new Event('input', { bubbles: true }))
  click('.hbs-date-apply')
  expect(field.value).toBe('2026-06-10T12:23:18')
})

it('dismisses an invalidated decision on disable, removal, direct edit or replacement', async () => {
  const field = input('date', '2026-12-05')
  const change = vi.fn()
  field.onchange = change
  cleanup.push(enhanceDateField(field))
  field.readOnly = true
  field.click()
  expect(panel()).toBeNull()
  field.readOnly = false
  field.click()
  field.disabled = true
  await Promise.resolve()
  expect(panel()).toBeNull()
  field.disabled = false
  field.click()
  field.value = '2026-12-10'
  click('.hbs-date-apply')
  expect(field.value).toBe('2026-12-10')
  expect(panel()).toBeNull()
  field.click()
  cleanup.push(enhanceDateField(field))
  expect(panel()).toBeNull()
  field.click()
  field.remove()
  await Promise.resolve()
  expect(panel()).toBeNull()
  expect(change).not.toHaveBeenCalled()
})

it('enforces minimum and maximum through the original input validity', () => {
  const field = input('date', '2027-03-03')
  field.min = '2027-03-01'
  field.max = '2027-03-15'
  cleanup.push(enhanceDateField(field))
  field.click()
  expect(panel().querySelector('[data-iso-date="2027-03-16"]')?.getAttribute('aria-disabled')).toBe('true')
  click('[data-iso-date="2027-03-10"]')
  field.max = '2027-03-08'
  click('.hbs-date-apply')
  expect(panel().querySelector('[role=alert]')?.textContent).toBeTruthy()
  expect(field.value).toBe('2027-03-03')
})
