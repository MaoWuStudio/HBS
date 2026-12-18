// SPDX-License-Identifier: MPL-2.0
import { act, createRef, StrictMode, useLayoutEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NativeSurfaceVisibilityProvider, useNativeSurfaceVisible } from '@/features/workbench/nativeSurfaceVisibility'
import { ActionMenu, contextMenuAnchor, isContextMenuKey } from './ActionMenu'
import { AnchoredPopup, dismissAnchoredPopupsOutside, type PopupAnchor } from './AnchoredPopup'
import { ThemedSelect } from './ThemedSelect'
import { ownsDialogKey, useNativeDialog } from './useNativeDialog'

describe('anchored popup ownership', () => {
  let root: Root
  let container: HTMLDivElement
  const popup = createRef<HTMLDivElement>()
  const picked = vi.fn()

  function Visibility() {
    return <output data-native-visible>{String(useNativeSurfaceVisible())}</output>
  }

  function Fixture() {
    const [open, setOpen] = useState(false)
    useLayoutEffect(() => { if (open) popup.current?.querySelector<HTMLInputElement>('input')?.focus() }, [open])
    return <NativeSurfaceVisibilityProvider visible>
      <Visibility />
      <div role="dialog" aria-label="Owner">
        <button type="button" onClick={() => setOpen(!open)}>Toggle popup</button>
        {open && <AnchoredPopup ref={popup} onDismiss={() => setOpen(false)} role="listbox" style={{ minWidth: 172 }}>
          <input aria-label="Filter" />
          <button type="button" role="option" onClick={() => { picked(); setOpen(false) }}>Final choice</button>
        </AnchoredPopup>}
      </div>
    </NativeSurfaceVisibilityProvider>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); picked.mockReset()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  const toggle = async () => { await act(async () => container.querySelector<HTMLButtonElement>('button')!.click()) }

  it('leaves Escape with the IME until composition finishes', async () => {
    await act(async () => root.render(<Fixture />))
    await toggle()
    const input = popup.current!.querySelector('input')!
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      const key = new KeyboardEvent('keydown', { key: 'Escape', ...init, bubbles: true, cancelable: true })
      await act(async () => input.dispatchEvent(key))
      expect(key.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(input)
    }
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(popup.current).toBeNull()
  })

  it('leaves picker actions to the option and dismisses the containing popup on the next Escape', async () => {
    const dismiss = vi.fn(), shortcut = vi.fn(), onKeyDown = vi.fn()
    await act(async () => root.render(<div onKeyDown={shortcut}>
      <AnchoredPopup onDismiss={dismiss}>
        <ThemedSelect aria-label="View" onKeyDown={onKeyDown}><option>Calendar</option></ThemedSelect>
      </AnchoredPopup>
    </div>))
    const option = container.querySelector('option')!
    for (const key of ['ArrowDown', 'Enter', 'Escape']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      option.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(onKeyDown).toHaveBeenCalledTimes(3)
    expect(shortcut).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
    container.querySelector('select')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(dismiss).toHaveBeenCalledOnce()
  })

  it('applies requested initial focus after placement and does not steal it again when content changes', async () => {
    const view = (text: string) => <><input aria-label="Other editor" /><AnchoredPopup initialFocus="input"><input aria-label="Menu search" /><span>{text}</span></AnchoredPopup></>
    await act(async () => root.render(view('Initial choices')))
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Menu search"]'))
    const other = container.querySelector<HTMLInputElement>('[aria-label="Other editor"]')!
    other.focus()
    await act(async () => root.render(view('Updated choices')))
    expect(document.activeElement).toBe(other)
  })

  it('keeps the actual menu inside its dialog and ready for the owner to focus and select', async () => {
    await act(async () => root.render(<Fixture />))
    await toggle()
    expect(container.querySelector('[role="dialog"]')?.contains(popup.current)).toBe(true)
    expect(document.activeElement).toBe(popup.current?.querySelector('input'))
    await act(async () => popup.current!.querySelector<HTMLButtonElement>('button')!.click())
    expect(picked).toHaveBeenCalledOnce()
    expect(popup.current).toBeNull()
  })

  it('registers and releases the native-surface overlay with the popup lifetime', async () => {
    await act(async () => root.render(<Fixture />))
    const visible = () => container.querySelector('[data-native-visible]')!.textContent
    expect(visible()).toBe('true')
    await toggle(); expect(visible()).toBe('false')
    await toggle(); expect(visible()).toBe('true')
  })

  it('dismisses on an outside press even when the target stops bubbling, but keeps inside presses', async () => {
    await act(async () => root.render(<><Fixture /><button onMouseDown={event => event.stopPropagation()}>Outside</button></>))
    await toggle()
    await act(async () => popup.current!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    expect(popup.current).not.toBeNull()
    await act(async () => container.lastElementChild!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    expect(popup.current).toBeNull()
  })

  it('closes only the nested popup on Escape and returns focus to its trigger', async () => {
    function Nested() {
      const [outer, setOuter] = useState(true), [inner, setInner] = useState(true)
      return <div><button>Outer trigger</button>{outer && <AnchoredPopup data-outer onDismiss={() => setOuter(false)}>
        <div><button>Inner trigger</button>{inner && <AnchoredPopup data-inner initialFocus="input" onDismiss={() => setInner(false)}><input /></AnchoredPopup>}</div>
      </AnchoredPopup>}</div>
    }
    await act(async () => root.render(<Nested />))
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('[data-inner]')).toBeNull()
    expect(container.querySelector('[data-outer]')).not.toBeNull()
    expect(document.activeElement?.textContent).toBe('Inner trigger')
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(container.querySelector('[data-outer]')).toBeNull()
  })

  it('dismisses when focus moves into an outside embedded surface', async () => {
    await act(async () => root.render(<><Fixture /><iframe title="Other surface" /></>))
    await toggle()
    await act(async () => {
      container.querySelector('iframe')!.focus()
      window.dispatchEvent(new Event('blur'))
    })
    expect(popup.current).toBeNull()
  })

  it('dismisses outside top-layer popups when a modal opens while preserving popups inside that modal', async () => {
    const modalRoot = createRef<HTMLDivElement>()
    function Scene() {
      const [outsideOpen, setOutsideOpen] = useState(true)
      const [insideOpen, setInsideOpen] = useState(true)
      return (
        <>
          <div>
            <button type="button">Outside</button>
            {outsideOpen && <AnchoredPopup data-outside onDismiss={() => setOutsideOpen(false)}>Outside menu</AnchoredPopup>}
          </div>
          <div ref={modalRoot} role="dialog" aria-modal="true">
            <button type="button">Inside</button>
            {insideOpen && <AnchoredPopup data-inside onDismiss={() => setInsideOpen(false)}>Inside menu</AnchoredPopup>}
          </div>
        </>
      )
    }
    await act(async () => root.render(<Scene />))
    expect(container.querySelector('[data-outside]')).not.toBeNull()
    expect(container.querySelector('[data-inside]')).not.toBeNull()
    await act(async () => { dismissAnchoredPopupsOutside(modalRoot.current) })
    expect(container.querySelector('[data-outside]')).toBeNull()
    expect(container.querySelector('[data-inside]')).not.toBeNull()
  })
})

describe('ActionMenu interactions', () => {
  let root: Root
  let container: HTMLDivElement
  const selected = vi.fn()
  const current = () => document.querySelector<HTMLElement>('[data-screen-label="actions"]')
  const trigger = () => container.querySelector<HTMLButtonElement>('#trigger')!
  const press = async (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    await act(async () => { document.activeElement!.dispatchEvent(event) })
    return event
  }

  function Fixture() {
    const [anchor, setAnchor] = useState<PopupAnchor>()
    const [outer, setOuter] = useState(true)
    return <div><button type="button">Outside</button>
      {outer && <AnchoredPopup role="dialog" initialFocus="#trigger" onDismiss={() => setOuter(false)}>
        <button type="button" id="trigger"
          onContextMenu={event => setAnchor(contextMenuAnchor(event, event.currentTarget))}
          onKeyDown={event => {
            if (isContextMenuKey(event)) {
              event.preventDefault()
              setAnchor(event.currentTarget)
            }
          }}>Trigger</button>
        {anchor && <ActionMenu anchor={anchor} name="Actions" screenLabel="actions" onDismiss={() => setAnchor(undefined)} items={[
          { label: 'Unavailable', disabled: true, click: selected },
          { label: 'Options', submenu: [{ label: 'Layout', checked: true, shortcut: 'Alt+Z', click: selected }] },
          { label: 'Edit', sep: true, panel: ({ back }) => <><input aria-label="Name" /><button type="button" onClick={back}>Back</button></> },
          { label: 'Remove', danger: true, click: selected },
        ]} />}
      </AnchoredPopup>}
    </div>
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    selected.mockReset()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root.render(<Fixture />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses the owning popup, skips disabled actions, and restores each menu level separately', async () => {
    expect((await press('F10', { shiftKey: true })).defaultPrevented).toBe(true)
    expect(document.activeElement?.textContent).toBe('Options')
    expect(current()?.closest('[role=dialog]')).toBeTruthy()
    expect(current()?.querySelectorAll('[role=separator]')).toHaveLength(1)
    await press('ArrowUp')
    expect(document.activeElement?.textContent).toBe('Remove')
    await press('ArrowDown')
    await press('ArrowRight')
    expect(current()?.querySelector('kbd')?.textContent).toBe('Alt+Z')
    expect(document.activeElement).toBe(current()?.querySelector('[role=menuitemcheckbox]'))
    expect(current()?.querySelector('[role=menuitemcheckbox]')?.getAttribute('aria-checked')).toBe('true')
    await press('ArrowLeft')
    expect(document.activeElement?.textContent).toBe('Options')
    await press('ArrowRight')
    await press('Escape')
    expect(document.activeElement?.textContent).toBe('Options')
    await press('Escape')
    expect(current()).toBeNull()
    expect(document.activeElement).toBe(trigger())
    await press('Escape')
    expect(container.querySelector('[role=dialog]')).toBeNull()
    expect(selected).not.toHaveBeenCalled()
  })

  it('leaves IME, editing keys and tab navigation with the focused editor', async () => {
    await press('ContextMenu', { isComposing: true })
    expect(current()).toBeNull()
    await press('ContextMenu')
    await press('ArrowDown')
    await press('ArrowRight')
    const field = current()!.querySelector('input')!
    expect(document.activeElement).toBe(field)
    for (const key of ['Home', 'End', 'ArrowUp', 'ArrowDown', 'Tab']) expect((await press(key)).defaultPrevented).toBe(false)
    await press('Escape', { isComposing: true })
    expect(document.activeElement).toBe(field)
    await press('Escape')
    expect(document.activeElement?.textContent).toBe('Edit')
    const tab = await press('Tab', { shiftKey: true })
    expect(tab.defaultPrevented).toBe(false)
    expect(current()).toBeNull()
    expect(document.activeElement).toBe(trigger())
    expect(selected).not.toHaveBeenCalled()
  })

  it('keeps the menu on inner scroll and dismisses coordinate menus on outer scroll without stealing focus', async () => {
    await act(async () => trigger().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2, clientX: 100, clientY: 150 })))
    const menu = current()!
    await act(async () => menu.dispatchEvent(new Event('scroll')))
    expect(current()).toBe(menu)
    await act(async () => window.dispatchEvent(new Event('scroll')))
    expect(current()).toBeNull()
    trigger().focus()
    await press('ContextMenu')
    const other = container.querySelector('button')!
    await act(async () => other.focus())
    expect(current()).toBeNull()
    expect(document.activeElement).toBe(other)
  })

  it('keeps multiple choices open and closes after a radio choice', async () => {
    const anchor = trigger()
    const dismiss = vi.fn()
    function View() {
      const [checked, setChecked] = useState(false)
      return <ActionMenu anchor={anchor} name="Settings" screenLabel="settings-menu" onDismiss={dismiss} items={[
        { label: 'Toolbar', checked, selection: 'multiple', click: () => setChecked(!checked) },
        { label: 'Normal', checked: true, selection: 'single', click: selected },
        { label: 'Compact', checked: false, selection: 'single', click: selected },
      ]} />
    }
    const mount = document.createElement('div')
    container.append(mount)
    const menuRoot = createRoot(mount)
    try {
      await act(async () => menuRoot.render(<View />))
      const checkbox = document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!
      const radios = document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
      expect(document.activeElement).toBe(radios[0])
      await act(async () => checkbox.click())
      expect(checkbox.getAttribute('aria-checked')).toBe('true')
      expect(dismiss).not.toHaveBeenCalled()
      await act(async () => radios[1].click())
      expect(dismiss).toHaveBeenCalledOnce()
      expect(selected).toHaveBeenCalledOnce()
      expect(document.activeElement).toBe(anchor)
    } finally {
      await act(async () => menuRoot.unmount())
    }
  })

  it('allows a date panel in the owning editor to consume Escape before the editor does', async () => {
    const owner = container.querySelector('[role=dialog]')!
    const field = document.createElement('input')
    field.dataset.hbsDateField = ''
    field.setAttribute('aria-expanded', 'true')
    owner.append(field)
    field.focus()
    expect((await press('Escape')).defaultPrevented).toBe(false)
    expect(owner.isConnected).toBe(true)
    field.setAttribute('aria-expanded', 'false')
    expect((await press('Escape')).defaultPrevented).toBe(true)
    expect(owner.isConnected).toBe(false)
  })
})

describe('useNativeDialog ownership', () => {
  it('keeps one owner across strict remounts, nested panels, busy changes and dismissals', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const trigger = document.body.appendChild(document.createElement('button'))
    const root = createRoot(host)
    const dismiss = vi.fn()
    function Test({ busy }: { busy: boolean }) {
      const dialog = useRef<HTMLDialogElement>(null)
      const field = useRef<HTMLInputElement>(null)
      useNativeDialog(dialog, { initialFocus: field, onDismiss: dismiss, canDismiss: () => !busy })
      return <dialog ref={dialog} {...{ closedby: 'any' }}><input ref={field} /></dialog>
    }
    const render = async (busy: boolean) => act(async () => root.render(<StrictMode><Test busy={busy} /></StrictMode>))
    try {
      trigger.focus()
      await render(true)
      const dialog = host.querySelector('dialog')!
      expect(dialog.open).toBe(true)
      expect(document.activeElement).toBe(dialog.querySelector('input'))
      const cancel = () => dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      expect(cancel()).toBe(false)
      dialog.dispatchEvent(new Event('close'))
      expect(dismiss).not.toHaveBeenCalled()
      await render(false)
      const menu = dialog.appendChild(document.createElement('div'))
      menu.setAttribute('data-anchored-popup', '')
      expect(cancel()).toBe(false)
      expect(dismiss).not.toHaveBeenCalled()
      menu.remove()
      expect(ownsDialogKey(dialog, new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }))).toBe(false)
      const inner = host.appendChild(document.createElement('dialog'))
      inner.open = true
      const next = inner.appendChild(document.createElement('button'))
      next.focus()
      expect(ownsDialogKey(dialog, new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(false)
      inner.remove()
      dialog.querySelector('input')!.focus()
      expect(cancel()).toBe(false)
      expect(dismiss).toHaveBeenCalledOnce()
      await act(async () => root.render(null))
      expect(document.activeElement).toBe(trigger)
    } finally {
      await act(async () => root.unmount())
      trigger.remove()
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})
