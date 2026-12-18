// SPDX-License-Identifier: MPL-2.0
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n/I18nProvider'
import { FileContextMenuTemplate as PluginMenu } from '../../../../plugins/shared/FileContextMenuTemplate'
import { PrototypeApprovalFallback } from '../chat/PrototypeInterruptions'
import { prototypeSidebarLayoutValues } from '../shell/PrototypeSidebar'
import { PrototypeUiProvider, usePrototypeUi } from '../shell/PrototypeUi'
import {
  ACTIVITY_BAR_ORDER_STORAGE_KEY,
  mergeActivityBarOrderUpdate,
  readActivityBarOrder,
  resolveOrderedActivityBarItems,
  useActivityBarOrder,
} from '../workbench/activityBarOrderPreferences'
import { ActivityBarTemplate, type ActivityBarExtensionEntry } from './ActivityBarTemplate'
import { ConfigurationTemplate, type ConfigurationTemplateValues } from './ConfigurationTemplate'
import { FileContextMenuTemplate } from './FileContextMenuTemplate'
import { SearchServiceDialogTemplate, type SearchServiceDialogValues } from './SearchServiceDialogTemplate'
import { ShellTemplate } from './ShellTemplate'
import { TitleBarTemplate } from './TitleBarTemplate'
import { WorkbenchDockTemplate, WorkbenchFilesContent, type WorkbenchDockTemplateValues } from './WorkbenchDockTemplate'

const approval = vi.hoisted(() => ({
  choose: vi.fn(),
  current: {
    id: 'pending',
    sessionId: 'other',
    phase: 'awaiting',
    appearanceHint: 'permissions',
    title: 'Pending approval',
    description: 'Read a file',
    subject: { text: 'F:/workspace/file', label: 'Path', format: 'code' },
    details: [],
    warnings: [],
    choices: [
      { id: 'allow', label: 'Allow operation', tone: 'primary', selection: 'none' },
      { id: 'deny', label: 'Deny operation', tone: 'danger', selection: 'none' },
    ],
  },
}))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsApprovalsV1: () => ({ current: approval.current }),
  useHbsApprovalActionsV1: () => ({ choose: approval.choose }),
}))

function makePointerEvent(
  type: string,
  init: { clientY: number; clientX?: number; pointerId?: number; button?: number },
): Event {
  const Ctor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 20,
    clientY: init.clientY,
    button: init.button ?? 0,
  })
  if (!('pointerId' in event) || (event as PointerEvent).pointerId !== (init.pointerId ?? 1)) {
    Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
  }
  return event
}

function mockVerticalRailGeometry(primaryList: HTMLElement): void {
  const slots = Array.from(primaryList.children).filter(
    (node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.reorderId),
  )
  const itemHeight = 34
  const gap = 2
  const stride = itemHeight + gap
  const totalHeight = slots.length > 0 ? slots.length * stride - gap : 0
  primaryList.getBoundingClientRect = () => ({
    x: 0, y: 4, left: 0, top: 4, right: 46, bottom: 4 + totalHeight, width: 46, height: totalHeight, toJSON: () => ({}),
  })
  slots.forEach((slot, index) => {
    const baseTop = 4 + index * stride
    slot.getBoundingClientRect = () => {
      const match = (slot.style.translate || '').match(/0(?:px)?\s+(-?\d+(?:\.\d+)?)px/)
      const top = baseTop + (match ? Number(match[1]) : 0)
      return { x: 6, y: top, left: 6, top, right: 40, bottom: top + itemHeight, width: 34, height: itemHeight, toJSON: () => ({}) }
    }
  })
}

function ActivityBarHarness({
  onChat, onAgent, onPlugins, onStudio, onDesign, onSecretary, onHelp, onSettings,
}: {
  onChat?: () => void
  onAgent?: () => void
  onPlugins?: () => void
  onStudio?: () => void
  onDesign?: () => void
  onSecretary?: () => void
  onHelp?: () => void
  onSettings?: () => void
}) {
  const { order, commitVisibleOrder } = useActivityBarOrder()
  const extensionEntries: ActivityBarExtensionEntry[] = [
    { id: 'ext-action:hbs.secretary:open-secretary', label: '秘书', node: <button type="button" aria-label="秘书" onClick={onSecretary}>秘</button> },
    { id: 'ext-action:example.workspace:open-hub', label: '工坊', node: <button type="button" aria-label="工坊" onClick={onStudio}>工</button> },
    { id: 'ext-action:example.board:open-design', label: '设计', node: <button type="button" aria-label="设计" onClick={onDesign}>设</button> },
  ]
  return (
    <I18nProvider>
      <ActivityBarTemplate
        values={{
          primaryOrder: order,
          onReorderPrimary: commitVisibleOrder,
          goChat: onChat,
          goAgent: onAgent,
          goPlugins: onPlugins,
          goHelp: onHelp ?? (() => {}),
          goSettings: onSettings ?? (() => {}),
        }}
        slots={{ ExtensionEntries: extensionEntries }}
      />
    </I18nProvider>
  )
}

function readDomOrder(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-hbs-activitybar-primary="true"] > [data-reorder-id]'))
    .map((el) => el.dataset.reorderId ?? '')
}

describe('ActivityBar primary entry drag-and-drop & keyboard reordering', () => {
  const originalWorkbench = window.workbench
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    Object.defineProperty(window, 'workbench', { configurable: true, writable: true, value: { getLocalePreference: async () => 'zh-CN' } })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    delete document.documentElement.dataset.hbsActivityBarReordering
    Object.defineProperty(window, 'workbench', { configurable: true, writable: true, value: originalWorkbench })
    vi.useRealTimers()
  })

  it('renders built-in and extension primary entries in default DOM order while anchoring bottom utilities', async () => {
    await act(async () => { root.render(<ActivityBarHarness />) })
    expect(readDomOrder(container)).toEqual([
      'builtin:chat',
      'builtin:agent',
      'builtin:plugins',
      'ext-action:hbs.secretary:open-secretary',
      'ext-action:example.workspace:open-hub',
      'ext-action:example.board:open-design',
    ])

    const primaryList = container.querySelector<HTMLElement>('[data-hbs-activitybar-primary="true"]')!
    const helpBtn = container.querySelector<HTMLElement>('button[aria-label="帮助与说明"]')!
    const settingsBtn = container.querySelector<HTMLElement>('button[aria-label="设置"]')!
    expect(primaryList.contains(helpBtn)).toBe(false)
    expect(primaryList.contains(settingsBtn)).toBe(false)
    expect(Boolean(primaryList.compareDocumentPosition(helpBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(helpBtn.compareDocumentPosition(settingsBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  })

  it('drags an extension entry above built-in entries, shows drop marker, suppresses drop click, and persists across remount', async () => {
    const onStudio = vi.fn()
    const dragStartSpy = vi.fn()
    window.addEventListener('hbs:activity-bar-drag-start', dragStartSpy)

    try {
      await act(async () => { root.render(<ActivityBarHarness onStudio={onStudio} />) })
      const primaryList = container.querySelector<HTMLElement>('[data-hbs-activitybar-primary="true"]')!
      mockVerticalRailGeometry(primaryList)
      const studioSlot = container.querySelector<HTMLElement>('[data-reorder-id="ext-action:example.workspace:open-hub"]')!
      const studioBtn = studioSlot.querySelector<HTMLButtonElement>('button')!

      await act(async () => { studioSlot.dispatchEvent(makePointerEvent('pointerdown', { clientY: 165, pointerId: 7 })) })
      await act(async () => { studioSlot.dispatchEvent(makePointerEvent('pointermove', { clientY: 45, pointerId: 7 })) })
      expect(dragStartSpy).toHaveBeenCalledOnce()
      expect(document.documentElement.dataset.hbsActivityBarReordering).toBe('1')
      expect(studioSlot.dataset.lifted).toBe('true')
      expect(container.querySelector('[data-hbs-activitybar-drop-marker="true"]')).not.toBeNull()

      await act(async () => {
        studioSlot.dispatchEvent(makePointerEvent('pointerup', { clientY: 45, pointerId: 7 }))
        studioBtn.click()
      })
      expect(onStudio).not.toHaveBeenCalled()
      expect(document.documentElement.dataset.hbsActivityBarReordering).toBeUndefined()
      expect(container.querySelector('[data-hbs-activitybar-drop-marker="true"]')).toBeNull()

      const expectedOrder = [
        'builtin:chat',
        'ext-action:example.workspace:open-hub',
        'builtin:agent',
        'builtin:plugins',
        'ext-action:hbs.secretary:open-secretary',
        'ext-action:example.board:open-design',
      ]
      expect(readDomOrder(container)).toEqual(expectedOrder)
      expect(readActivityBarOrder()).toEqual(expectedOrder)
      expect(localStorage.getItem(ACTIVITY_BAR_ORDER_STORAGE_KEY)).toContain('ext-action:example.workspace:open-hub')

      await act(async () => { vi.advanceTimersByTime(40) })
      expect(container.querySelector('[role="status"]')?.textContent).toBe('已将 工坊 移至第 2 位（共 6 项）')

      await act(async () => { root.render(null) })
      await act(async () => { root.render(<ActivityBarHarness onStudio={onStudio} />) })
      expect(readDomOrder(container)).toEqual(expectedOrder)
    } finally {
      window.removeEventListener('hbs:activity-bar-drag-start', dragStartSpy)
    }
  })

  it('allows normal clicks (< 5px movement) without reordering and cancels active drag on Escape', async () => {
    const onPlugins = vi.fn()
    const onAgent = vi.fn()
    await act(async () => { root.render(<ActivityBarHarness onPlugins={onPlugins} onAgent={onAgent} />) })
    const primaryList = container.querySelector<HTMLElement>('[data-hbs-activitybar-primary="true"]')!
    mockVerticalRailGeometry(primaryList)

    const pluginsSlot = container.querySelector<HTMLElement>('[data-reorder-id="builtin:plugins"]')!
    const pluginsBtn = pluginsSlot.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      pluginsSlot.dispatchEvent(makePointerEvent('pointerdown', { clientY: 90, pointerId: 2 }))
      pluginsSlot.dispatchEvent(makePointerEvent('pointermove', { clientY: 92, pointerId: 2 }))
      pluginsSlot.dispatchEvent(makePointerEvent('pointerup', { clientY: 92, pointerId: 2 }))
      pluginsBtn.click()
    })
    expect(onPlugins).toHaveBeenCalledOnce()
    expect(readActivityBarOrder()).toEqual([])

    const agentSlot = container.querySelector<HTMLElement>('[data-reorder-id="builtin:agent"]')!
    const agentBtn = agentSlot.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      agentSlot.dispatchEvent(makePointerEvent('pointerdown', { clientY: 57, pointerId: 3 }))
      agentSlot.dispatchEvent(makePointerEvent('pointermove', { clientY: 160, pointerId: 3 }))
    })
    expect(container.querySelector('[data-hbs-activitybar-drop-marker="true"]')).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      agentBtn.click()
    })
    expect(onAgent).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.hbsActivityBarReordering).toBeUndefined()
    expect(container.querySelector('[data-hbs-activitybar-drop-marker="true"]')).toBeNull()
    expect(readActivityBarOrder()).toEqual([])
    await act(async () => { vi.advanceTimersByTime(40) })
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已取消顺序调整')
  })

  it('reorders DOM nodes with Alt+Shift+ArrowUp/ArrowDown, keeps focus, and announces new position', async () => {
    await act(async () => { root.render(<ActivityBarHarness />) })
    const pluginsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="插件"]')!
    pluginsBtn.focus()

    await act(async () => {
      pluginsBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    })
    await act(async () => { vi.advanceTimersByTime(40) })
    expect(readDomOrder(container)).toEqual([
      'builtin:chat',
      'builtin:plugins',
      'builtin:agent',
      'ext-action:hbs.secretary:open-secretary',
      'ext-action:example.workspace:open-hub',
      'ext-action:example.board:open-design',
    ])
    expect(document.activeElement).toBe(pluginsBtn)
    expect(container.querySelector('[role="status"]')?.textContent).toBe('已将 插件 移至第 2 位（共 6 项）')

    await act(async () => {
      pluginsBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    })
    await act(async () => { vi.advanceTimersByTime(40) })
    expect(readDomOrder(container)).toEqual([
      'builtin:chat',
      'builtin:agent',
      'builtin:plugins',
      'ext-action:hbs.secretary:open-secretary',
      'ext-action:example.workspace:open-hub',
      'ext-action:example.board:open-design',
    ])
    expect(document.activeElement).toBe(pluginsBtn)
  })

  it('preserves slots of temporarily disabled extensions and appends newly installed extensions', () => {
    const saved = [
      'builtin:chat',
      'ext-action:example.board:open-design',
      'ext-action:example.workspace:open-hub',
      'builtin:agent',
      'builtin:plugins',
      'ext-action:hbs.secretary:open-secretary',
    ]
    const merged = mergeActivityBarOrderUpdate(saved, [
      'builtin:chat',
      'ext-action:example.workspace:open-hub',
      'ext-action:hbs.secretary:open-secretary',
      'builtin:agent',
      'builtin:plugins',
    ])
    expect(merged).toEqual([
      'builtin:chat',
      'ext-action:example.board:open-design',
      'ext-action:example.workspace:open-hub',
      'ext-action:hbs.secretary:open-secretary',
      'builtin:agent',
      'builtin:plugins',
    ])
    const resolved = resolveOrderedActivityBarItems(
      [
        { id: 'builtin:chat' },
        { id: 'builtin:agent' },
        { id: 'builtin:plugins' },
        { id: 'ext-action:hbs.secretary:open-secretary' },
        { id: 'ext-action:example.workspace:open-hub' },
        { id: 'ext-action:example.board:open-design' },
        { id: 'ext-action:hbs.new-tool:open' },
      ],
      merged,
    )
    expect(resolved.map((item) => item.id)).toEqual([
      'builtin:chat',
      'ext-action:example.board:open-design',
      'ext-action:example.workspace:open-hub',
      'ext-action:hbs.secretary:open-secretary',
      'builtin:agent',
      'builtin:plugins',
      'ext-action:hbs.new-tool:open',
    ])
  })
})

describe('ConfigurationTemplate modal keyboard ownership', () => {
  let root: Root
  let container: HTMLDivElement
  let hideEditor: () => void
  const closed = vi.fn()
  const MODALS = { ed: 'edShow', lib: 'libOpen', asm: 'asmOpen', sub: 'subOpen', api: 'apiOpen', cli: 'cliOpen' } as const
  type Modal = keyof typeof MODALS

  function Fixture({ modal = 'ed', withApproval = false, higherMenu = false }: { modal?: Modal; withApproval?: boolean; higherMenu?: boolean }) {
    const [open, setOpen] = useState(false)
    const [nested, setNested] = useState(false)
    const [query, setQuery] = useState('')
    const [upper, setUpper] = useState(false)
    const ui = usePrototypeUi()
    hideEditor = () => setOpen(false)
    const close: NonNullable<ConfigurationTemplateValues['v']>['edClose'] = (event) => { closed({ type: event.type, target: event.currentTarget.tagName }); setOpen(false) }
    const values: NonNullable<ConfigurationTemplateValues['v']> = {
      [MODALS[modal]]: open,
      [`${modal}Close`]: close,
      edCrumb: 'Actual editor',
      edShowMeta: true,
      edHeadActs: [
        { label: 'Open confirmation', click: () => { void ui.confirm({ title: 'Upper confirmation', body: 'A separate decision.', label: 'Confirm upper' }) } },
        ...(higherMenu ? [{ label: 'Open menu', click: () => setUpper(true) }] : []),
      ],
      edMetas: [
        { label: 'Name', isLine: true, text: 'Original name', change: () => undefined },
        { label: 'Description', isArea: true, text: 'Original body', change: () => undefined },
        { label: 'Unavailable controls', isRO: true, text: <><button disabled>Disabled action</button><span hidden><button>Hidden action</button></span></> },
        { label: 'Tools', hasTagLike: true, hasTagPicker: true, tagPicker: { open: nested, openClick: () => setNested(!nested), close: () => setNested(false), q: query, qInput: setQuery, groups: [{ extName: 'Tools', rows: [{ name: 'Read file', click: () => undefined }] }] } },
      ],
    }
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>Open editor</button>
        <button type="button">Other page action</button>
        {withApproval && <PrototypeApprovalFallback visibleSessionIds={[]} />}
        <ConfigurationTemplate values={{ v: values }} />
        {upper && (
          <div role="menu" aria-label="Upper menu" style={{ position: 'fixed', zIndex: 140 }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setUpper(false) } }}>
            <button type="button" role="menuitem">Upper menu action</button>
          </div>
        )}
      </>
    )
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    closed.mockReset()
    approval.choose.mockReset().mockResolvedValue({ ok: true })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const mount = async (options: Parameters<typeof Fixture>[0] = {}) => {
    await act(async () => root.render(<PrototypeUiProvider><Fixture {...options} /></PrototypeUiProvider>))
    await act(async () => { await vi.dynamicImportSettled() })
  }
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent === name)!
  const click = async (element: HTMLElement) => { await act(async () => { element.focus(); element.click() }) }
  const key = async (element: HTMLElement, value: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options })
    await act(async () => element.dispatchEvent(event))
    return event
  }
  const editor = () => document.querySelector<HTMLDivElement>('[data-hbs-modal="ed"]')!

  it('enters the editable field, cycles Tab in both directions, and restores the owning trigger through the actual close action', async () => {
    await mount()
    const trigger = button('Open editor')
    await click(trigger)
    const modal = editor()
    const input = modal.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    expect(document.activeElement).toBe(input)
    expect(modal.getAttribute('aria-modal')).toBe('true')
    const first = button('Open confirmation')
    const last = modal.querySelector<HTMLButtonElement>('[aria-label="从名单里添加工具"]')!
    last.focus()
    expect((await key(last, 'Tab')).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    expect((await key(first, 'Tab', { shiftKey: true })).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
    input.focus()
    await key(input, 'Escape', { isComposing: true })
    expect(editor()).not.toBeNull()
    await key(input, 'Escape')
    expect(closed).toHaveBeenCalledExactlyOnceWith({ type: 'click', target: 'BUTTON' })
    expect(editor()).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('lets a real upper confirmation own Escape and keeps focus when underlying editor is removed', async () => {
    await mount()
    await click(button('Open editor'))
    const trigger = button('Open confirmation')
    await click(trigger)
    const upper = document.querySelector<HTMLElement>('[data-screen-label="二次确认"]')!
    expect(upper.contains(document.activeElement)).toBe(true)
    await key(document.activeElement as HTMLElement, 'Escape')
    expect(document.querySelector('[data-screen-label="二次确认"]')).toBeNull()
    expect(editor()).not.toBeNull()
    expect(closed).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)

    await click(trigger)
    const focused = document.activeElement
    await act(async () => hideEditor())
    expect(document.activeElement).toBe(focused)
    expect(document.querySelector('[data-screen-label="二次确认"]')).not.toBeNull()
  })

  it('blocks stale underlying activation and redirects Tab to a higher menu', async () => {
    await mount({ higherMenu: true })
    await click(button('Open editor'))
    await click(button('Open menu'))
    const close = editor().querySelector<HTMLButtonElement>('[aria-label="关闭"]')!
    close.focus()
    expect((await key(close, 'Enter')).defaultPrevented).toBe(true)
    await key(close, 'Escape')
    expect(closed).not.toHaveBeenCalled()
    expect((await key(close, 'Tab')).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(button('Upper menu action'))
    await key(button('Upper menu action'), 'Escape')
    expect(document.querySelector('[aria-label="Upper menu"]')).toBeNull()
    expect(editor()).not.toBeNull()
  })

  it('does not close the editor under its nested tool picker', async () => {
    await mount()
    await click(button('Open editor'))
    await click(editor().querySelector<HTMLButtonElement>('[aria-label="从名单里添加工具"]')!)
    const picker = editor().querySelector<HTMLDivElement>('[role="dialog"][aria-label="添加哪个工具"]')!
    const input = picker.querySelector<HTMLInputElement>('input')!
    expect(document.activeElement).toBe(input)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  工具 test  ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await key(input, 'Escape', { isComposing: true })
    expect(input.value).toBe('  工具 test  ')
    await click(picker.querySelector<HTMLButtonElement>('button[aria-label="清空输入"]')!)
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    await key(input, 'Escape')
    expect(picker.isConnected).toBe(false)
    expect(document.activeElement).toBe(editor().querySelector('[aria-label="从名单里添加工具"]'))
    expect(closed).not.toHaveBeenCalled()
    expect(editor()).not.toBeNull()
  })

  it('never submits an underlying approval while the editor is present', async () => {
    await mount({ withApproval: true })
    await click(button('Open editor'))
    const allow = document.querySelector<HTMLButtonElement>('[data-hbs-approval-primary]')!
    allow.focus()
    expect((await key(allow, 'Enter')).defaultPrevented).toBe(true)
    await key(allow, 'Escape')
    expect(approval.choose).not.toHaveBeenCalled()
    expect(closed).not.toHaveBeenCalled()
  })

  it.each(['lib', 'asm', 'sub', 'api', 'cli'] as const)('keeps the %s modal on its own close callback and return target', async (modal) => {
    await mount({ modal })
    const trigger = button('Open editor')
    await click(trigger)
    const dialog = document.querySelector<HTMLElement>(`[data-hbs-modal="${modal}"]`)!
    expect(dialog.contains(document.activeElement)).toBe(true)
    await key(document.activeElement as HTMLElement, 'Escape')
    expect(closed).toHaveBeenCalledExactlyOnceWith({ type: 'click', target: 'BUTTON' })
    expect(document.querySelector(`[data-hbs-modal="${modal}"]`)).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})

describe('FileContextMenuTemplate and SearchServiceDialogTemplate', () => {
  const ROOT = '[data-screen-label="文件右键菜单"]'
  const HEADER = `${ROOT} > div:first-child`
  const SEPARATOR = `${ROOT} > div > div`
  const ITEM = `${ROOT} button[role="menuitem"]`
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
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([['host', FileContextMenuTemplate], ['plugin', PluginMenu]] as const)(
    '%s context menu respects disabled items, stacking and available viewport height',
    async (_, Menu) => {
      const click = vi.fn()
      for (const [top, maxHeight] of [[64, 'calc(100vh - 72px)'], ['20%', 'calc(100vh - 16px)']] as const) {
        await act(async () => root.render(<Menu values={{ fmenuTop: top, fmenuZIndex: 240, fmenuItems: [{ label: '打开', disabled: true, click }] }} />))
        const menu = container.querySelector<HTMLElement>(ROOT)!
        expect(menu.style.zIndex).toBe('240')
        expect(menu.style.maxHeight).toBe(maxHeight)
        expect(menu.style.overflowY).toBe('auto')
        const item = container.querySelector<HTMLButtonElement>(ITEM)!
        expect(item.disabled).toBe(true)
        item.click()
        expect(click).not.toHaveBeenCalled()
      }
    },
  )

  it('keeps the file context menu header, separators and items structurally aligned', async () => {
    await act(async () => root.render(<FileContextMenuTemplate values={{ fmenuName: 'HONGBAOSHU.md', fmenuItems: [{ label: '复制路径' }, { sep: true, label: '' }, { label: '打开所在文件夹' }] }} />))
    expect(container.querySelector(HEADER)?.textContent).toBe('HONGBAOSHU.md')
    const separators = container.querySelectorAll(SEPARATOR)
    expect(separators).toHaveLength(1)
    expect((separators[0] as HTMLElement).style.height).toBe('1px')
    expect([...container.querySelectorAll(ITEM)].map((item) => item.textContent)).toEqual(['复制路径', '打开所在文件夹'])
  })

  it('keeps SearchServiceDialog state inline and exposes extra warning on hover and focus', async () => {
    vi.useFakeTimers()
    const warning = '默认复用渠道密钥 · You can also supply a separate search key.'
    const statusText = '等待验证 · Configuration saved locally, pending verification'
    const values: SearchServiceDialogValues = {
      open: true,
      stage: 'add',
      close: vi.fn(),
      addService: vi.fn(),
      candidates: [],
      services: [
        { name: 'First', on: false, configured: false, statusText, tooltip: warning, click: vi.fn() },
        { name: 'Second', on: false, configured: true, statusText: '已配置', click: vi.fn() },
      ],
      name: '', endpoint: '', canRemove: false, remove: vi.fn(), savedKey: 'none', clearSavedKey: vi.fn(),
      keepSavedKey: vi.fn(), keyField: null, count: 1, countChange: vi.fn(), configured: false,
      busy: false, canTest: false, testHint: '', test: vi.fn(), save: vi.fn(),
    }
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><SearchServiceDialogTemplate values={values} /></PrototypeUiProvider></I18nProvider>))
    const [first, second] = container.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    expect(first.textContent).toContain(statusText)
    expect(first.getAttribute('aria-description')).toBe(warning)
    expect(second.textContent).toContain('已配置')
    expect(container.querySelector('[role="radio"][title]')).toBeNull()

    await act(async () => {
      first.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(1200)
    })
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(warning)

    await act(async () => {
      first.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: second }))
      second.focus()
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    await act(async () => { first.focus(); await vi.advanceTimersByTimeAsync(0) })
    expect(document.activeElement).toBe(first)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(warning)

    await act(async () => first.click())
    expect(values.services[0].click).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
  })
})

describe('ShellTemplate orientation and WorkbenchFilesContent selection persistence', () => {
  const originalWorkbench = window.workbench
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    Object.defineProperty(window, 'workbench', { configurable: true, writable: true, value: { getLocalePreference: async () => 'zh-CN' } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    window.getSelection()?.removeAllRanges()
    await act(async () => root.unmount())
    container.remove()
    Object.defineProperty(window, 'workbench', { configurable: true, writable: true, value: originalWorkbench })
    vi.unstubAllGlobals()
  })

  it('keeps DOM focus order aligned when moving ActivityBar + Sidebar to the right and Dock to the bottom', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <ShellTemplate
            values={{ sidebarSide: 'right', dockSide: 'bottom', sbSeamChatOn: true, sbSeamChatTip: true, isDocked: true }}
            slots={{
              TitleBar: <TitleBarTemplate values={{ sidebarSide: 'right', sidebarToggleLabel: '收起侧栏' }} />,
              ActivityBar: <ActivityBarTemplate values={{ side: 'right', railChatOn: true, updOn: true, updMenuOpen: true }} />,
              ChatSidebar: <div data-testid="chat-sidebar">侧栏</div>,
              ChatSurface: <div data-testid="chat-surface">对话区</div>,
              WorkbenchDock: <WorkbenchDockTemplate values={{ dockSide: 'bottom', dockWidthPx: '420px', dockHeightPx: '280px', dockSeamTip: true, panelNoTabs: true }} />,
            }}
          />
        </I18nProvider>,
      )
    })

    const workspace = container.querySelector<HTMLElement>('.hbs-shell-workspace')!
    const activityBar = container.querySelector<HTMLElement>('[data-screen-label="功能轨"]')!
    expect(workspace.dataset.sidebarSide).toBe('right')
    expect(workspace.dataset.dockSide).toBe('bottom')
    expect(Boolean(workspace.compareDocumentPosition(activityBar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    const chatSurface = container.querySelector<HTMLElement>('[data-testid="chat-surface"]')!
    const chatSidebar = container.querySelector<HTMLElement>('[data-testid="chat-sidebar"]')!
    const sidebarHandle = container.querySelector<HTMLElement>('[data-hbs-resize-handle="sidebar"]')!
    expect(Boolean(chatSurface.compareDocumentPosition(sidebarHandle) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(sidebarHandle.compareDocumentPosition(chatSidebar) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    const dock = container.querySelector<HTMLElement>('[data-screen-label="停靠面板"]')!
    const dockHandle = container.querySelector<HTMLElement>('[data-hbs-resize-handle="dock"]')!
    expect(dock.dataset.dockSide).toBe('bottom')
    expect(dock.style.width).toBe('100%')
    expect(dock.style.height).toBe('280px')
    expect(dockHandle.style.cursor).toBe('row-resize')
    expect(dockHandle.textContent).toContain('调整高度')
    expect(container.querySelector('[aria-label="搜索"]')).toBeNull()
    expect(container.querySelector('[aria-label="菜单"]')).toBeNull()
  })

  it('anchors collapsed hover peek drawer to the right edge when sidebarSide is right', () => {
    expect(prototypeSidebarLayoutValues({ width: 280, collapsed: true, peek: true, side: 'left', hold: () => {}, release: () => {} }).sbInset).toBe('36px auto 0 46px')
    expect(prototypeSidebarLayoutValues({ width: 280, collapsed: true, peek: true, side: 'right', hold: () => {}, release: () => {} }).sbInset).toBe('36px 46px 0 auto')
  })

  const renderFiles = async (values: WorkbenchDockTemplateValues) => {
    await act(async () => root.render(<I18nProvider><WorkbenchFilesContent values={values} /></I18nProvider>))
  }
  const lines = () => [...container.querySelectorAll<HTMLElement>('[data-file-line]')]
  const sourceText = (line: HTMLElement) => line.firstElementChild!.lastElementChild!.lastElementChild! as HTMLElement
  const baseFiles: WorkbenchDockTemplateValues = { pfBodyOn: true, isCodeState: true, pfPreviewDisplay: 'block', codeWhite: 'pre', codeBreak: 'normal', codeRowMin: 'max-content', gutterWidth: '42px', gutterPad: '8px', codeIndentPad: '8px' }

  it('keeps cross-line selections through metadata refresh and uses the current selection and annotation actions', async () => {
    const oldAdd = vi.fn(), newAdd = vi.fn(), oldAnnotation = vi.fn(), newAnnotation = vi.fn()
    const rows = [
      { num: 1, code: true, tokens: [{ s: 'const ', c: 'var(--accent)' }, { s: 'value = "中文";  ', c: 'var(--success)' }] },
      { num: 2, code: true, tokens: [{ s: '\t// second line', c: 'var(--text-faint)' }], bubble: true, annoBadge: true, annoNo: 1, annoTip: '查看批注', annoOpen: oldAnnotation },
    ]
    await renderFiles({ ...baseFiles, codeLines: rows, addSelToCtx: oldAdd, selBtnText: '加入会话' })
    const original = lines()
    const first = sourceText(original[0]).firstChild!.firstChild!
    const last = sourceText(original[1]).firstChild!.firstChild!
    const selection = window.getSelection()!
    const range = document.createRange()
    range.setStart(first, 0)
    range.setEnd(last, last.textContent!.length)
    selection.addRange(range)
    const selected = selection.toString()

    await renderFiles({ ...baseFiles, fileDirty: true, fileDirtyLabel: '未保存草稿', codeLines: rows.map((row) => ({ ...row, ...(row.annoBadge ? { annoOpen: newAnnotation } : {}) })), addSelToCtx: newAdd, selBtnText: '加入会话' })
    expect(lines()).toEqual(original)
    expect(selection.getRangeAt(0).startContainer).toBe(first)
    expect(selection.getRangeAt(0).endContainer).toBe(last)
    expect(selection.toString()).toBe(selected)
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '加入会话')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看批注"]')!.click())
    expect(newAdd).toHaveBeenCalledOnce()
    expect(oldAdd).not.toHaveBeenCalled()
    expect(newAnnotation).toHaveBeenCalledOnce()
    expect(oldAnnotation).not.toHaveBeenCalled()
  })

  it('updates source, colors and wrapping without removing lines and preserves selections across badge toggles', async () => {
    const rows = [1, 2].map(num => ({ num, code: true, tokens: [{ s: `完整源码 ${num}`, c: 'var(--text-primary)' }] }))
    await renderFiles({ ...baseFiles, codeLines: rows })
    const original = lines()[0]
    const first = sourceText(original).firstChild!.firstChild!
    const last = sourceText(lines()[1]).firstChild!.firstChild!
    const range = document.createRange()
    range.setStart(first, 1)
    range.setEnd(last, 4)
    window.getSelection()!.addRange(range)
    const selected = window.getSelection()!.toString()

    const open = vi.fn(), add = vi.fn()
    await renderFiles({ ...baseFiles, addSelToCtx: add, selBtnText: '加入会话', codeLines: rows.map(row => ({ ...row, ...(row.num === 2 ? { bubble: true, annoBadge: true, annoNo: 1, annoTip: '批注', annoOpen: open } : {}) })) })
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="批注"]')!.click())
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '加入会话')!.click())
    expect(open).toHaveBeenCalledOnce()
    expect(add).toHaveBeenCalledOnce()
    await renderFiles({ ...baseFiles, codeLines: rows })
    expect(window.getSelection()!.toString()).toBe(selected)
    expect(window.getSelection()!.getRangeAt(0).startContainer).toBe(first)
    expect(window.getSelection()!.getRangeAt(0).endContainer).toBe(last)

    await renderFiles({ ...baseFiles, codeWhite: 'pre-wrap', codeBreak: 'anywhere', codeRowMin: '0', codeLines: [{ num: 1, code: true, numColor: 'var(--accent)', bg: 'var(--accent-soft)', bar: 'var(--accent)', tokens: [{ s: 'updated 完整源码  ', c: 'var(--success)' }] }, { num: 2, code: true, tokens: [{ s: '', c: 'var(--text-primary)' }] }] })
    expect(lines()).toHaveLength(2)
    expect(lines()[0]).toBe(original)
    const text = sourceText(original)
    expect(text.textContent).toBe('updated 完整源码  ')
    expect(text.style.whiteSpace).toBe('pre-wrap')
    expect(text.style.overflowWrap).toBe('anywhere')
  })
})
