// SPDX-License-Identifier: MPL-2.0
import { act, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTranslator } from '@shared/i18n/core'
import { useWorkbenchStore } from '@/store'
import { AnchoredPopup } from './AnchoredPopup'
import { CopyButton } from './CopyButton'
import { SearchField } from './SearchField'
import { ThemedSelect } from './ThemedSelect'

describe('ThemedSelect', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('updates a renamed option without changing its value, focus, form submission or ref', async () => {
    const ref = createRef<HTMLSelectElement>()
    const change = vi.fn()
    const render = (name: string) => act(async () => root.render(
      <form><ThemedSelect ref={ref} name="provider" value="stable" onChange={change}>
        <option value="other">Other</option><option value="stable">{name}</option>
      </ThemedSelect></form>,
    ))
    await render('Old name')
    const select = ref.current!
    select.focus()
    await render('新名称')
    expect(select.selectedOptions[0].textContent).toBe('新名称')
    expect(ref.current).toBe(select)
    expect(document.activeElement).toBe(select)
    expect(new FormData(select.form!).get('provider')).toBe('stable')
    expect(change).not.toHaveBeenCalled()
  })

  it('preserves native markup for multi-selects and listboxes', async () => {
    vi.stubGlobal('HTMLSelectedContentElement', HTMLElement)
    await act(async () => root.render(<>
      <ThemedSelect multiple><option>One</option></ThemedSelect>
      <ThemedSelect size={2}><option>Two</option></ThemedSelect>
    </>))
    expect(container.querySelector('button')).toBeNull()
  })

  it('supports default selection when the native picker is unavailable', async () => {
    await act(async () => root.render(<ThemedSelect defaultValue="item"><option value="item">Item</option></ThemedSelect>))
    expect(container.querySelector('select')!.value).toBe('item')
    expect(container.querySelector('button')).toBeNull()
  })
})

describe('SearchField', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('keeps the controlled query intact, uses a separate clear button and returns focus to the same input', async () => {
    const ref = createRef<HTMLInputElement>()
    const change = vi.fn()
    function View() {
      const [value, setValue] = useState('')
      return <SearchField autoFocus id="search" aria-label="Filter" ref={ref} value={value}
        onValueChange={next => { change(next); setValue(next) }} />
    }
    await act(async () => root.render(<View />))
    const input = ref.current!
    expect(input).toBe(document.activeElement)
    expect(input.id).toBe('search')
    expect(container.querySelector('button')).toBeNull()
    const query = '  书签 📚 / Full Text  '
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }))
    })
    expect(input.value).toBe(query)
    const clear = container.querySelector('button')!
    expect(clear.type).toBe('button')
    expect(clear.closest('label')).toBeNull()
    expect(clear.getAttribute('aria-label')).toBeTruthy()
    await act(async () => { clear.focus(); clear.click() })
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('')
    expect(change.mock.calls).toEqual([[query], ['']])
    expect(container.querySelector('button')).toBeNull()
  })

  it('allows page shortcuts after composition and never closes a surrounding popup on IME Escape', async () => {
    const shortcut = vi.fn(), page = vi.fn(), dismiss = vi.fn()
    await act(async () => root.render(<div onKeyDown={page}>
      <AnchoredPopup onDismiss={dismiss} initialFocus="input">
        <SearchField aria-label="Query" value="中文" onKeyDown={shortcut} onValueChange={vi.fn()} />
      </AnchoredPopup>
    </div>))
    const input = container.querySelector('input')!
    for (const key of ['Escape', 'Enter']) {
      for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }))
      }
    }
    expect(shortcut).not.toHaveBeenCalled()
    expect(page).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(shortcut).toHaveBeenCalledOnce()
    expect(page).toHaveBeenCalledOnce()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(dismiss).toHaveBeenCalledOnce()
  })

  it.each(['readOnly', 'disabled'] as const)('preserves %s, error association and loading semantics without enabling clear', async mode => {
    await act(async () => root.render(<>
      <SearchField {...{ [mode]: true }} value="query" type="text" aria-label="Search" aria-describedby="reason"
        aria-invalid aria-busy onValueChange={vi.fn()} />
      <p id="reason">Reason</p>
    </>))
    const input = container.querySelector('input')!
    expect(input.type).toBe('text')
    expect(input[mode]).toBe(true)
    expect(input.getAttribute('aria-busy')).toBe('true')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe('reason')
    expect(container.querySelector('button')).toBeNull()
  })
})

describe('CopyButton', () => {
  const t = createTranslator('zh-CN')
  let root: Root | undefined
  let container: HTMLDivElement
  let clipboardDescriptor: PropertyDescriptor | undefined
  const writeText = vi.fn<(text: string) => Promise<void>>()
  let addToastSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    writeText.mockReset().mockResolvedValue(undefined)
    addToastSpy = vi.fn()
    const currentState = useWorkbenchStore.getState()
    vi.spyOn(useWorkbenchStore, 'getState').mockReturnValue({
      ...currentState,
      addToast: addToastSpy as unknown as typeof currentState.addToast,
    })
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    act(() => root!.render(<CopyButton text="copied text" />))
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    container.remove()
    if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
    else Reflect.deleteProperty(navigator, 'clipboard')
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('copies the text and keeps confirmation visible for two seconds after the latest click', async () => {
    const button = container.querySelector('button')!
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))

    await act(async () => button.click())
    expect(writeText).toHaveBeenLastCalledWith('copied text')
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copied'))

    act(() => vi.advanceTimersByTime(1_000))
    await act(async () => button.click())
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)

    act(() => vi.advanceTimersByTime(1_999))
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copied'))
    act(() => vi.advanceTimersByTime(1))
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('releases the pending reset timer when unmounted', async () => {
    await act(async () => container.querySelector('button')!.click())
    expect(vi.getTimerCount()).toBe(1)

    act(() => root!.unmount())
    root = undefined
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shows a clipboard failure without displaying a successful copy', async () => {
    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
    const button = container.querySelector('button')!

    await act(async () => button.click())

    expect(addToastSpy).toHaveBeenCalledWith({
      type: 'error',
      message: t('messageList.action.copyFailed'),
    })
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not confirm a pending copy and discards a result after its source changes', async () => {
    let resolve: () => void = () => {}
    writeText.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done }))
    const button = container.querySelector('button')!
    await act(async () => button.click())
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))
    act(() => root!.render(<CopyButton text="another message" />))
    await act(async () => resolve())
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards a delayed failure after unmount without a toast or reset timer', async () => {
    let reject: (failure: Error) => void = () => {}
    writeText.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    await act(async () => container.querySelector('button')!.click())
    act(() => root!.unmount()); root = undefined
    await act(async () => reject(new Error('Clipboard unavailable')))
    expect(addToastSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears an earlier success when a retry fails', async () => {
    const button = container.querySelector('button')!
    await act(async () => button.click())
    expect(button.querySelector('.lucide-check')).not.toBeNull()
    writeText.mockRejectedValueOnce(new Error('Clipboard unavailable'))
    await act(async () => button.click())
    expect(button.getAttribute('aria-label')).toBe(t('messageList.copy'))
    expect(button.querySelector('.lucide-check')).toBeNull()
    expect(addToastSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
