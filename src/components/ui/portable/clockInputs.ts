// SPDX-License-Identifier: MPL-2.0
import type { CalendarLabels } from './calendarView'

const pad = (value: number) => String(value).padStart(2, '0')

function move(slider: HTMLInputElement, amount: 1 | -1) {
  if (amount > 0) slider.stepUp()
  else slider.stepDown()
  slider.dispatchEvent(new Event('input', { bubbles: true }))
}

// A wheel notch acts immediately. Accumulate smaller trackpad deltas so one
// continuous gesture does not skip through a full hour in a few frames.
function bindWheel(target: HTMLElement, slider: HTMLInputElement) {
  let previous = -Infinity
  let direction = 0
  let accumulated = 0
  target.addEventListener('wheel', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || !event.deltaY || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
    event.preventDefault()
    event.stopPropagation()
    const fresh = event.timeStamp - previous > 150 || direction !== Math.sign(event.deltaY)
    previous = event.timeStamp
    direction = Math.sign(event.deltaY)
    accumulated = fresh ? event.deltaY : accumulated + event.deltaY
    if (!fresh && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(accumulated) < 40) return
    accumulated = 0
    move(slider, event.deltaY < 0 ? 1 : -1)
  }, { passive: false })
}

function stepper(label: string, slider: HTMLInputElement, amount: 1 | -1) {
  const button = document.createElement('button')
  button.type = 'button'
  // The numeric segment itself exposes the same two actions by keyboard.
  button.tabIndex = -1
  button.className = 'hbs-clock-step'
  button.dataset.direction = amount > 0 ? 'up' : 'down'
  button.setAttribute('aria-label', label + (amount > 0 ? ' +1' : ' −1'))
  button.addEventListener('mousedown', event => event.preventDefault())
  button.addEventListener('click', () => {
    if (button.getAttribute('aria-disabled') !== 'true') move(slider, amount)
  })
  return button
}

/** Air Datepicker owns the slider bounds (including min/max on a selected day).
 * Keep partial typed values local until they can be represented by a slider. */
export function mountClockInputs(calendar: HTMLElement, sliders: HTMLInputElement[], form: string, text: CalendarLabels, status: HTMLElement) {
  const display = calendar.querySelector<HTMLElement>('.air-datepicker-time--current')
  if (!display || sliders.length !== 2) return
  const group = document.createElement('div')
  group.className = 'hbs-clock-values'
  group.dir = 'ltr'
  display.before(group)
  const inputs = sliders.map((slider, i) => {
    const input = document.createElement('input')
    input.type = 'text'
    input.inputMode = 'numeric'
    input.autocomplete = 'off'
    input.maxLength = 2
    const label = i ? text.minutes : text.hours
    input.setAttribute('aria-label', label)
    input.setAttribute('role', 'spinbutton')
    input.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown')
    input.setAttribute('form', form)
    if (i) group.append(':')
    const segment = document.createElement('div')
    segment.className = 'hbs-clock-segment'
    segment.append(stepper(label, slider, 1), input, stepper(label, slider, -1))
    group.append(segment)
    bindWheel(segment, slider)
    bindWheel(slider, slider)
    return input
  })
  const reflect = () => {
    inputs.forEach((input, i) => {
      const slider = sliders[i]
      input.setAttribute('aria-valuemin', slider.min)
      input.setAttribute('aria-valuemax', slider.max)
      input.setAttribute('aria-valuenow', slider.value)
      input.previousElementSibling?.setAttribute('aria-disabled', String(slider.valueAsNumber >= Number(slider.max)))
      input.nextElementSibling?.setAttribute('aria-disabled', String(slider.valueAsNumber <= Number(slider.min)))
    })
  }
  const sync = (changed?: number) => {
    reflect()
    inputs.forEach((input, i) => {
      if (changed !== undefined && changed !== i && input.getAttribute('aria-invalid') === 'true') return
      input.value = pad(sliders[i].valueAsNumber)
      input.removeAttribute('aria-invalid')
    })
    status.textContent = ''
  }
  const valid = (i: number) => {
    const value = inputs[i].value
    return /^\d{1,2}$/u.test(value) && Number(value) >= Number(sliders[i].min) && Number(value) <= Number(sliders[i].max)
  }
  let typing = false
  function update(i: number) {
    const input = inputs[i]
    input.value = input.value.normalize('NFKC')
    status.textContent = ''
    input.setAttribute('aria-invalid', String(!valid(i)))
    if (!valid(i)) return
    typing = true
    try {
      sliders[i].value = input.value
      sliders[i].dispatchEvent(new Event('input', { bubbles: true }))
      const other = 1 - i
      if (valid(other)) inputs[other].value = pad(sliders[other].valueAsNumber)
      reflect()
    } finally { typing = false }
  }
  inputs.forEach((input, i) => {
    const slider = sliders[i]
    slider.addEventListener('input', () => { if (!typing) sync(i) })
    input.addEventListener('focus', () => input.select())
    // Chromium can collapse the selection after a click on an already focused
    // two-digit value. Keep the whole segment replaceable on the first key.
    input.addEventListener('mousedown', event => {
      if (event.button !== 0) return
      event.preventDefault()
      input.focus()
      input.select()
    })
    input.addEventListener('click', () => input.select())
    input.addEventListener('beforeinput', event => {
      if (!event.isComposing && event.inputType === 'insertText' && input.value.length === 2
        && input.selectionStart === input.selectionEnd) input.select()
    })
    input.addEventListener('input', event => {
      if ((event as InputEvent).isComposing) return
      update(i)
      if (!i && valid(i) && input.value.length === 2 && (event as InputEvent).inputType === 'insertText') inputs[1].focus()
    })
    input.addEventListener('blur', () => { if (valid(i)) input.value = pad(Number(input.value)) })
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return
      if (!i && (event.key === ':' || event.key === '：')) { event.preventDefault(); inputs[1].focus(); return }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      move(slider, event.key === 'ArrowUp' ? 1 : -1)
      input.select()
    })
    input.addEventListener('paste', event => {
      const value = event.clipboardData?.getData('text').normalize('NFKC').trim()
      const match = value?.match(/^(\d{1,2}):(\d{2})$/u)
      if (!match) return
      event.preventDefault()
      inputs[0].value = match[1]
      update(0)
      inputs[1].value = match[2]
      update(1)
    })
  })
  sync()
  return { first: inputs[0], sync, validate() {
    const i = inputs.findIndex((_, index) => !valid(index))
    if (i < 0) return true
    const slider = sliders[i]
    inputs[i].setAttribute('aria-invalid', 'true')
    status.textContent = (i ? text.minutes : text.hours) + ' · ' + pad(Number(slider.min)) + '–' + pad(Number(slider.max))
    inputs[i].focus()
    return false
  } }
}
