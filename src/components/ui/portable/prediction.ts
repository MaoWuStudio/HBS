// SPDX-License-Identifier: MPL-2.0
import type { HbsPredictionView } from '@hongbaoshu/frontend-api/plugin'
import './prediction.css'

/** A reply requires the original draft. A continuation may consume an exact, user-typed
 * prefix of the selected suggestion. Keep original indices for history and attribution. */
export function matchPredictionDraft(base: string, value: string, choices: readonly string[], selected: number, continuation: boolean) {
  if (value !== base && (!continuation || !value.startsWith(base))) return null
  const typed = value.slice(base.length)
  const suffix = choices[selected]
  if (!suffix?.startsWith(typed) || suffix.length <= typed.length) return null
  const indices = choices.flatMap((choice, i) => choice.length > typed.length && choice.startsWith(typed) ? [i] : [])
  return { suffix: suffix.slice(typed.length), indices }
}

const paths = {
  previous: 'm15 6-6 6 6 6', next: 'm9 6 6 6-6 6', dismiss: 'M6 6l12 12M18 6 6 18',
  history: 'M3 12a9 9 0 1 0 3-6L3 9M3 3v6h6m3-2v5l3 2',
  bookmark: 'M6 3h12v18l-6-4-6 4z', reroll: 'M20 9a8 8 0 1 0 0 6m0-12v6h-6',
  collapse: 'm6 9 6 6 6-6', more: 'M5 12h.5m6 0h.5m6 0h.5',
}

/** The owner retains the draft, selection, request lifetime and all authority to write. */
export function mountPrediction(input: HTMLTextAreaElement, view: HbsPredictionView) {
  const { mount, labels, text, start, end, count, index } = view
  const editor = input.parentElement!
  const draft = input.value
  const doc = input.ownerDocument
  const make = (className: string, content = '') => {
    const node = doc.createElement('div')
    node.className = className
    if (content) node.textContent = content
    return node
  }
  const mirror = make('hbs-predict-mirror')
  mirror.dataset.composerPredictionGhost = ''
  mirror.setAttribute('aria-hidden', 'true')
  const prefix = doc.createElement('span')
  prefix.textContent = draft.slice(0, start)
  const suffix = doc.createElement('span')
  suffix.textContent = text
  mirror.append(prefix, suffix, draft.slice(end))
  const range = end !== draft.length || start !== end
  const bar = make('hbs-predict-toolbar')
  bar.setAttribute('role', 'group')
  bar.setAttribute('aria-label', labels.preview)
  const tools = make('hbs-predict-actions')
  const menu = make('hbs-predict-more')
  const counter = make('hbs-predict-counter', (index + 1) + '/' + count)
  counter.setAttribute('aria-live', 'polite')
  let collapsed = false
  const atAnchor = () => input.selectionStart === start && input.selectionEnd === end
  function button(name: string, run: () => void, glyph?: keyof typeof paths, shortcut?: string) {
    const b = doc.createElement('button')
    b.type = 'button'
    b.setAttribute('aria-label', name)
    b.dataset.hbsTooltip = name
    if (shortcut) b.dataset.hbsTooltipShortcut = shortcut
    if (glyph) {
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('aria-hidden', 'true')
      const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
      path.setAttribute('d', paths[glyph])
      svg.append(path)
      b.append(svg)
    } else b.textContent = name
    b.onmousedown = event => event.preventDefault()
    b.onclick = () => {
      if (draft !== input.value || !input.isConnected || !b.isConnected) return
      if (b !== more) setMenu(false)
      run()
    }
    return b
  }
  const more = button(labels.more, () => setMenu(!!menu.hidden), 'more')
  const setMenu = (show: boolean) => {
    menu.hidden = !show
    more.setAttribute('aria-expanded', String(show))
    if (show) menu.querySelector('button')?.focus({ preventScroll: true })
  }
  setMenu(false)
  const resume = button(labels.resume, () => {
    collapsed = false
    input.focus({ preventScroll: true })
    input.setSelectionRange(start, end)
    sync()
  })
  const fold = () => { collapsed = true; sync(); resume.focus({ preventScroll: true }) }
  for (const key of ['history', 'bookmark', 'reroll'] as const) {
    const action = view.actions?.[key]
    if (!action) continue
    tools.append(button(action.label, action.run, key))
    menu.append(button(action.label, action.run))
  }
  tools.append(button(labels.collapse, fold, 'collapse'))
  menu.append(button(labels.collapse, fold))
  const accept = button(labels.accept, view.accept, undefined, 'Tab / →')
  accept.dataset.predictionAccept = ''
  const key = doc.createElement('kbd')
  key.textContent = 'Tab'
  accept.prepend(key)
  const nav = make('hbs-predict-nav')
  if (count > 1) nav.append(button(labels.previous, () => view.cycle(-1), 'previous', 'Alt+['),
    counter, button(labels.next, () => view.cycle(1), 'next', 'Alt+]'))
  nav.append(accept)
  bar.append(resume, tools, more, nav, button(labels.dismiss, view.dismiss, 'dismiss', 'Esc'), menu)
  mount.classList.add('hbs-predict-mount')
  mount.classList.toggle('hbs-predict-floating', !!view.floating)
  mount.append(bar)
  editor.append(mirror)
  const description = input.getAttribute('aria-description')
  function describe(value: string | null) {
    if (value === null) input.removeAttribute('aria-description')
    else input.setAttribute('aria-description', value)
  }
  function sync() {
    const paused = !atAnchor()
    const hidden = paused || collapsed || draft !== input.value
    resume.hidden = !hidden
    resume.textContent = paused ? labels.return : labels.resume
    resume.setAttribute('aria-label', resume.textContent)
    resume.dataset.hbsTooltip = resume.textContent
    tools.hidden = more.hidden = nav.hidden = hidden
    if (hidden) setMenu(false)
    mirror.hidden = hidden
    describe(hidden ? description : text)
    editor.classList.toggle('hbs-predict-range', !hidden && range)
    if (hidden) {
      editor.classList.remove('hbs-predict-reading')
      return
    }
    const style = getComputedStyle(input)
    Object.assign(mirror.style, {
      font: style.font, letterSpacing: style.letterSpacing, lineHeight: style.lineHeight,
      padding: style.padding, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
      maxHeight: style.maxHeight, tabSize: style.tabSize, wordBreak: style.wordBreak,
    })
    followDraft()
  }
  function followDraft() {
    editor.classList.remove('hbs-predict-reading')
    mirror.scrollTop = input.scrollTop
  }
  function scrollBy(amount: number) {
    if (mirror.hidden || mirror.scrollHeight <= mirror.clientHeight) return false
    const before = mirror.scrollTop
    mirror.scrollTop += amount
    if (before === mirror.scrollTop) return false
    input.scrollTop = mirror.scrollTop
    editor.classList.toggle('hbs-predict-reading', mirror.scrollTop !== input.scrollTop)
    return true
  }
  let touchY: number | undefined
  function touch(event: TouchEvent) {
    const y = event.touches.length === 1 ? event.touches[0]?.clientY : undefined
    if (event.type === 'touchmove' && y !== undefined && touchY !== undefined && scrollBy(touchY - y)) event.preventDefault()
    touchY = y
  }
  function wheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.shiftKey && scrollBy(event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? input.clientHeight : 1))) {
      event.preventDefault()
    }
  }
  function keyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return
    if (!event.ctrlKey && !event.altKey && !event.shiftKey && (event.key === 'PageDown' || event.key === 'PageUp')
      && scrollBy((event.key === 'PageDown' ? 1 : -1) * mirror.clientHeight)) {
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    if (event.key === 'Escape' && !menu.hidden) {
      setMenu(false)
      more.focus()
    } else if (event.key === 'Escape' && event.target !== input) view.dismiss()
    else if (event.target === input && (collapsed || !atAnchor()) &&
      ['Tab', 'ArrowRight', 'ArrowDown', 'ArrowUp', '[', ']'].includes(event.key)) {
      // Let the browser move the caret normally without accepting an invisible suggestion.
      event.stopImmediatePropagation()
      return
    } else return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const outside = (event: Event) => {
    if (!menu.hidden && event.target instanceof Node && !bar.contains(event.target)) setMenu(false)
  }
  doc.addEventListener('pointerdown', outside, true)
  bar.addEventListener('keydown', keyDown)
  input.addEventListener('keydown', keyDown, true)
  input.addEventListener('selectionchange', sync)
  input.addEventListener('wheel', wheel, { passive: false })
  input.addEventListener('touchstart', touch, { passive: true })
  input.addEventListener('touchmove', touch, { passive: false })
  input.addEventListener('pointerdown', followDraft)
  input.addEventListener('scroll', followDraft)
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null
  observer?.observe(input)
  sync()
  return () => {
    observer?.disconnect()
    doc.removeEventListener('pointerdown', outside, true)
    input.removeEventListener('keydown', keyDown, true)
    input.removeEventListener('selectionchange', sync)
    input.removeEventListener('wheel', wheel)
    input.removeEventListener('touchstart', touch)
    input.removeEventListener('touchmove', touch)
    input.removeEventListener('pointerdown', followDraft)
    input.removeEventListener('scroll', followDraft)
    describe(description)
    editor.classList.remove('hbs-predict-range', 'hbs-predict-reading')
    mount.classList.remove('hbs-predict-mount', 'hbs-predict-floating')
    mirror.remove()
    bar.remove()
  }
}
