// SPDX-License-Identifier: MPL-2.0
import { act, useCallback, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { HbsPermissionConfirmationPrompt } from '@shared/permissions/permissionConfirmation'
import { PermissionConfirmationDialog } from '@/authorization/PermissionConfirmationDialog'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { WorkbenchCommandsProvider } from '@/features/commands/workbenchCommands'
import { WorkbenchNotifications } from '@/features/notifications/WorkbenchNotifications'
import { clampQuickOpenPoint, QUICK_OPEN_CARD, readQuickOpenPoint, resolveQuickOpenAnchor, writeQuickOpenPoint } from '@/features/workbench/quickOpenPosition'
import { I18nProvider } from '@/i18n/I18nProvider'
import { initialState, useWorkbenchStore } from '@/store'
import { FIND_ACTIVE_HIGHLIGHT_NAME, FIND_MATCHES_HIGHLIGHT_NAME } from './domTextFind'
import { PrototypeLinkContextMenu } from './PrototypeLinkContextMenu'
import { PrototypeQuickOpen } from './PrototypeQuickOpen'
import { PrototypeUiProvider, usePrototypeUi } from './PrototypeUi'
import { useSurfaceFindShortcut, WorkbenchFindBar } from './WorkbenchFindBar'

const quickMocks = vi.hoisted(() => ({ activate: vi.fn(async () => ({ ok: true })), extensions: [] as InstalledExtension[] }))
const linkMocks = vi.hoisted(() => ({ openBrowser: vi.fn() }))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({ useHbsSessionActions: () => ({ activate: quickMocks.activate }) }))
vi.mock('@/features/extensions/ExtensionRegistry', () => ({ useInstalledExtensions: () => ({ extensions: quickMocks.extensions }) }))
vi.mock('@/features/browser/browserWorkbenchBridge', () => ({ openBrowserWorkbench: linkMocks.openBrowser }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: vi.fn() }))

describe('PrototypeUi tooltips, toasts, and confirmation dialogs', () => {
  let root: Root
  let container: HTMLDivElement
  let tooltipSize: { width: number; height: number }
  type Rect = { left: number; right: number; top: number; bottom: number }

  function Probe({ rect, help, placement }: { rect: Rect; help?: string; placement?: 'left' | 'right' }) {
    const ui = usePrototypeUi()
    const tip = ui.tip('放大为全页', '', undefined, placement)
    return (
      <button
        type="button"
        data-hbs-tooltip={help}
        ref={(node) => { if (node) node.getBoundingClientRect = () => ({ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON: () => ({}) }) }}
        onMouseEnter={help ? undefined : tip.enter}
        onMouseLeave={help ? undefined : tip.leave}
      >
        锚点
      </button>
    )
  }

  const mountTip = async (rect: Rect, help?: string, placement?: 'left' | 'right') => {
    await act(async () => root.render(null))
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><Probe rect={rect} help={help} placement={placement} /></PrototypeUiProvider></I18nProvider>))
    await act(async () => {
      container.querySelector('button')!.dispatchEvent(new MouseEvent(help ? 'pointerover' : 'mouseover', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(500)
    })
    return document.querySelector<HTMLElement>('[data-screen-label="悬停提示"]')
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true })
    tooltipSize = { width: 100, height: 32 }
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') !== 'tooltip') return originalRect.call(this)
      const { width, height } = tooltipSize
      return { left: 0, right: width, top: 0, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) }
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('undoes a manual archive from its persistent notification in one click', async () => {
    const target = { id: 'undo-target', title: 'My chat', createdAt: 1, updatedAt: 2, messageCount: 3 }
    const bridge = vi.fn(async () => ({ changedIds: [target.id], changedAt: 55, failures: [], restoredSessions: [] }))
    const previous = useWorkbenchStore.getState()
    vi.stubGlobal('workbench', { changeSessionArchives: bridge })
    useWorkbenchStore.setState({ sessions: [target], toasts: [] })
    try {
      await mountTip({ left: 40, right: 50, top: 40, bottom: 55 })
      await act(async () => useWorkbenchStore.getState().archiveSession(target.id))
      const toast = document.querySelector('[data-screen-label="提示 toast"]')!
      expect(toast.textContent).toContain('My chat')
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(toast.isConnected).toBe(true)
      await act(async () => toast.querySelector('button')!.click())
      expect(bridge).toHaveBeenLastCalledWith({ operation: 'restore', entries: [{ sessionId: target.id, expectedArchivedAt: 55 }] })
      expect(document.querySelector('[data-screen-label="提示 toast"]')).toBeNull()
    } finally {
      await act(async () => useWorkbenchStore.setState(previous))
    }
  })

  it('manages tooltip hover/focus/click/Escape lifecycle, preserves aria-describedby, and emits copy live announcements', async () => {
    const view = (value: string) => <I18nProvider><PrototypeUiProvider><button type="button" aria-description={value} aria-describedby="other" data-hbs-tooltip={value}>Filter</button></PrototypeUiProvider></I18nProvider>
    await act(async () => root.render(view('old')))
    const btn = container.querySelector('button')!
    await act(async () => btn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
    await act(async () => root.render(view('updated')))
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('updated')
    expect(btn.getAttribute('aria-describedby')).toBe('other')
    await act(async () => root.render(view('')))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    // Pointer-created focus after click does not reopen tooltip; keyboard Tab focus opens and Escape dismisses without moving focus
    await mountTip({ left: 30, right: 50, top: 30, bottom: 50 }, 'Workspace help')
    const anchor = container.querySelector('button')!
    await act(async () => { anchor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); anchor.focus(); anchor.click(); await vi.advanceTimersByTimeAsync(1000) })
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
    await act(async () => { anchor.blur(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); anchor.focus(); await vi.advanceTimersByTimeAsync(0) })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Workspace help')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
    expect(document.activeElement).toBe(anchor)

    // Detach, scroll, and resize dismiss stale tooltips
    await mountTip({ left: 30, right: 50, top: 30, bottom: 50 }, 'Help')
    await act(async () => window.dispatchEvent(new Event('scroll')))
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    // Immediate anchored copy feedback + polite live region
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><Probe rect={{ left: 30, right: 50, top: 30, bottom: 50 }} help="复制这条回复" /></PrototypeUiProvider></I18nProvider>))
    const copyAnchor = container.querySelector('button')!
    const live = document.querySelector<HTMLElement>('[data-hbs-copy-live]')!
    await act(async () => {
      copyAnchor.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      copyAnchor.click()
      copyAnchor.setAttribute('data-hbs-tooltip', '已复制')
      copyAnchor.setAttribute('data-copied', '')
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('已复制')
    expect(live.textContent).toBe('已复制')
    await act(async () => { copyAnchor.removeAttribute('data-copied'); copyAnchor.setAttribute('data-hbs-tooltip', '复制这条回复'); await vi.advanceTimersByTimeAsync(0) })
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
  })

  it('anchors tooltips within viewport bounds, flips edges, and supports warm 0ms handoff across mode thumbnails', async () => {
    tooltipSize = { width: 290, height: 100 }
    let tip = await mountTip({ left: 800, right: 832, top: 400, bottom: 408 }, undefined, 'right')
    expect(tip!.style.left).toBe('840px')
    tip = await mountTip({ left: 1874, right: 1902, top: 1040, bottom: 1048 }, undefined, 'right')
    expect(tip!.style.left).toBe('1576px')

    tooltipSize = { width: 100, height: 32 }
    tip = await mountTip({ left: 2, right: 30, top: 84, bottom: 112 })
    expect(Number.parseFloat(tip!.style.left)).toBeGreaterThanOrEqual(8)
    tip = await mountTip({ left: 900, right: 928, top: 1040, bottom: 1068 })
    expect(Number.parseFloat(tip!.style.top) + tooltipSize.height).toBeLessThan(1040)

    tooltipSize = { width: 68, height: 30 }
    const rects: Record<string, Rect> = {
      跟随系统: { left: 500, right: 572, top: 180, bottom: 226 },
      浅色: { left: 580, right: 652, top: 180, bottom: 226 },
      深色: { left: 660, right: 732, top: 180, bottom: 226 },
    }
    await act(async () =>
      root.render(
        <I18nProvider>
          <PrototypeUiProvider>
            <div>
              {(['跟随系统', '浅色', '深色'] as const).map((label) => (
                <button
                  key={label} type="button" aria-label={label} data-hbs-tooltip={label} data-hbs-tooltip-placement="top" data-hbs-tooltip-delay="120"
                  ref={(n) => { if (n) { const r = rects[label]; n.getBoundingClientRect = () => ({ ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) }) } }}
                />
              ))}
            </div>
          </PrototypeUiProvider>
        </I18nProvider>,
      ),
    )
    const [sysBtn, lightBtn] = [...container.querySelectorAll('button')]
    await act(async () => { sysBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })); await vi.advanceTimersByTimeAsync(120) })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('跟随系统')
    await act(async () => {
      sysBtn.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: lightBtn }))
      lightBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: sysBtn }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('浅色')
  })

  it('guards confirmations against replacement, plugin preemption, stale clicks, abort signals, and defaults focus to Cancel', async () => {
    const outcome = vi.fn()
    function Owner({ revision }: { revision: number }) {
      const confirm = useScopedConfirmation(revision)
      return <>{['first', 'second'].map((id) => <button key={id} onClick={() => { void confirm(id, { title: id, body: 'Review' }, (latest) => latest === revision).then((ok) => outcome(id, ok)) }}>{id}</button>)}</>
    }
    const drawOwner = (revision?: number) => act(async () => root.render(<I18nProvider><PrototypeUiProvider>{revision !== undefined && <Owner revision={revision} />}</PrototypeUiProvider></I18nProvider>))
    const accept = () => document.querySelector<HTMLButtonElement>('[data-confirm-action=confirm]')
    await drawOwner(1)
    const [first, second] = container.querySelectorAll('button')
    await act(async () => { first.focus(); first.click(); second.click() })
    expect(outcome.mock.calls).toEqual([['first', false]])
    await act(async () => accept()!.click())
    expect(outcome).toHaveBeenLastCalledWith('second', true)
    expect(document.activeElement).toBe(first)
    await act(async () => first.click())
    await drawOwner(2)
    expect(accept()).toBeNull()
    expect(outcome).toHaveBeenLastCalledWith('first', false)

    // Plugin preemption, displaced click, abort signal, and Cancel-default Tab trap
    let ask!: ReturnType<typeof usePrototypeUi>['confirm']
    function Consumer() { ask = usePrototypeUi().confirm; return null }
    await act(async () => root.render(<I18nProvider><PrototypeUiProvider><Consumer /></PrototypeUiProvider></I18nProvider>))
    const hostOutcome = vi.fn()
    await act(async () => { void ask({ title: 'Host action', body: 'Current draft', label: '永久删除' }).then(hostOutcome) })
    const dialog = document.querySelector<HTMLElement>('[data-screen-label="二次确认"]')!
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    expect(document.activeElement).toBe(buttons[0])
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(buttons[1])
    expect(await ask({ title: 'Plugin', body: 'Blocked', pluginSource: 'plugin.example' })).toBe(false)
    expect(hostOutcome).not.toHaveBeenCalled()

    const prevAccept = accept()!
    const nextOutcome = vi.fn()
    await act(async () => { void ask({ title: 'Next', body: 'Next' }).then(nextOutcome); prevAccept.click() })
    expect(hostOutcome).toHaveBeenCalledWith(false)
    expect(nextOutcome).not.toHaveBeenCalled()
    await act(async () => accept()!.click())
    expect(nextOutcome).toHaveBeenCalledWith(true)

    const controller = new AbortController()
    controller.abort()
    expect(await ask({ title: 'Aborted', body: 'Skip', signal: controller.signal })).toBe(false)
  })
})

describe('WorkbenchFindBar, PrototypeQuickOpen, and PrototypeLinkContextMenu', () => {
  class MockHighlight {
    priority = 0
    readonly ranges: AbstractRange[]
    constructor(...ranges: AbstractRange[]) { this.ranges = ranges }
  }
  let root: Root
  let container: HTMLDivElement
  let highlightMap: Map<string, MockHighlight>

  beforeEach(() => {
    window.localStorage.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    quickMocks.activate.mockReset().mockResolvedValue({ ok: true })
    quickMocks.extensions = []
    linkMocks.openBrowser.mockReset().mockResolvedValue({ lastError: null })
    highlightMap = new Map()
    vi.stubGlobal('Highlight', MockHighlight)
    vi.stubGlobal('CSS', {
      highlights: { set: (n: string, v: MockHighlight) => highlightMap.set(n, v), delete: (n: string) => highlightMap.delete(n) },
      supports: () => false,
    })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN' })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', currentWorkspace: null, sessions: [{ id: 's1', title: '重构 ContextBar 组件', createdAt: 1, updatedAt: 2, messageCount: 1 }] })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const setInputValue = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('drives WorkbenchFindBar CSS.highlights, IME safety, cross-span, case/word/regex modes, and Escape cleanup', async () => {
    function FindHarness() {
      const contentRef = useRef<HTMLDivElement>(null)
      const [open, setOpen] = useState(false)
      const [ticket, setTicket] = useState(0)
      const openFind = useCallback(() => { setOpen(true); setTicket((v) => v + 1) }, [])
      useSurfaceFindShortcut(true, openFind)
      return (
        <I18nProvider>
          <WorkbenchFindBar open={open} focusTicket={ticket} containerRef={contentRef} scopeKey="session-1" onClose={() => setOpen(false)} />
          <div ref={contentRef}>
            <p>第一段测试文本，包含 alpha 与 Alpha 以及 alphabet。</p>
            <p><span>config-</span><code>handler.ts</code><span> 第二段测试结果。</span></p>
            <div data-hbs-bar="hover">复制测试按钮忽略</div>
            <details><summary>折叠摘要测试</summary><p>折叠内部隐藏测试不应计数</p></details>
          </div>
        </I18nProvider>
      )
    }

    await act(async () => root.render(<WorkbenchCommandsProvider><FindHarness /></WorkbenchCommandsProvider>))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', altKey: true, bubbles: true, cancelable: true })))
    const bar = container.querySelector<HTMLElement>('[data-hbs-find-bar]')!
    const input = bar.querySelector<HTMLInputElement>('input')!
    expect(document.activeElement).toBe(input)

    await act(async () => setInputValue(input, '测试'))
    expect(bar.getAttribute('data-hbs-find-match-count')).toBe('3')
    expect(highlightMap.get(FIND_MATCHES_HIGHLIGHT_NAME)?.ranges).toHaveLength(3)
    expect(highlightMap.get(FIND_ACTIVE_HIGHLIGHT_NAME)?.priority).toBeGreaterThan(highlightMap.get(FIND_MATCHES_HIGHLIGHT_NAME)!.priority)

    await act(async () => {
      const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(composing, 'isComposing', { value: true })
      input.dispatchEvent(composing)
    })
    expect(bar.querySelector('.hbs-find-count')?.textContent).toBe('1 / 3')
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(bar.querySelector('.hbs-find-count')?.textContent).toBe('2 / 3')

    // Cross-span, Case, Whole Word, Regex (valid, zero-length, invalid)
    await act(async () => setInputValue(input, 'config-handler.ts'))
    expect(bar.getAttribute('data-hbs-find-match-count')).toBe('1')
    await act(async () => setInputValue(input, 'alpha'))
    expect(bar.getAttribute('data-hbs-find-match-count')).toBe('3')
    const caseBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="区分大小写"]')!
    const wordBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="全字匹配"]')!
    const regexBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="使用正则表达式"]')!
    await act(async () => caseBtn.click())
    expect(bar.getAttribute('data-hbs-find-match-count')).toBe('2')
    await act(async () => wordBtn.click())
    expect(bar.getAttribute('data-hbs-find-match-count')).toBe('1')
    await act(async () => { caseBtn.click(); wordBtn.click(); regexBtn.click() })
    await act(async () => setInputValue(input, '.*'))
    expect(Number(bar.getAttribute('data-hbs-find-match-count'))).toBeGreaterThan(0)
    await act(async () => setInputValue(input, '[unclosed'))
    expect(bar.querySelector('.hbs-find-count')?.textContent).toBe('正则无效')

    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(container.querySelector('[data-hbs-find-bar]')).toBeNull()
    expect(highlightMap.size).toBe(0)
  })

  it('supports PrototypeQuickOpen chip/prefix sync, body search, manual headings, file paging, settings deep-links, and extension filter', async () => {
    function CurrentLocation() {
      const location = useLocation()
      return <output data-location data-message={location.state?.hbsMessageId}>{location.pathname}{location.search}{location.hash}</output>
    }
    const mountQuick = (mode: 'search' | 'files') =>
      act(async () => root.render(<MemoryRouter><I18nProvider><PrototypeQuickOpen mode={mode} onClose={vi.fn()} /><CurrentLocation /></I18nProvider></MemoryRouter>))
    const card = () => document.body.querySelector<HTMLElement>('[data-screen-label="快速打开器"]')!
    const chips = () => [...card().querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    const type = (v: string) => act(async () => setInputValue(card().querySelector('input')!, v))

    // Late search discard + paginated body hit navigation
    let finishStale!: (v: unknown) => void
    const cursor = { sessionId: 's1', sequence: 256 }
    const searchSessionText = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { finishStale = r }))
      .mockResolvedValueOnce({ hits: [], nextCursor: cursor, unreadable: 0 })
      .mockResolvedValueOnce({ hits: [{ sessionId: 's1', messageId: 'm2', excerpt: '只在正文出现' }], nextCursor: null, unreadable: 0 })
      .mockResolvedValue({ hits: [], nextCursor: null, unreadable: 0 })
    const home = { path: 'zh-CN/index.md', title: '使用说明', address: '', headings: [], searchText: '' }
    const manualPath = 'zh-CN/参考/斜杠命令.md'
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      searchSessionText,
      listManualCatalog: async () => ({ home, groups: [{ title: '参考', articles: [{ ...home, path: manualPath, title: '斜杠命令', headings: [{ title: '压缩参数', level: 2 }], searchText: '协议' }] }] }),
      listWorkspaceDirectoryPage: async () => ({ nodes: Array.from({ length: 431 }, (_, i) => ({ name: `file-${i}.md`, path: `docs/file-${i}.md`, isFolder: false })), nextCursor: null }),
    })

    await mountQuick('search')
    expect(chips().map((c) => c.textContent)).toEqual(['全部', '会话', '文件', '设置', '命令', '帮助'])
    await type('#旧词')
    await type('#正文')
    await act(async () => finishStale({ hits: [{ sessionId: 's1', messageId: 'm1', excerpt: '旧词' }], nextCursor: null, unreadable: 0 }))
    expect(card().textContent).toContain('只在正文出现')
    expect(card().textContent).not.toContain('旧词')
    await act(async () => card().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(quickMocks.activate).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(container.querySelector('[data-location]')?.getAttribute('data-message')).toBe('m2')

    // Chip strips prefix + manual heading Shift+Enter docks in help panel
    await type('#Context')
    await act(async () => chips().find((c) => c.textContent === '帮助')!.click())
    expect(card().querySelector('input')!.value).toBe('Context')
    await type('压缩参数')
    await act(async () => card().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })))
    expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ open: true, activeSurface: 'help', helpDocument: { path: manualPath, anchor: '压缩参数' } })

    // Settings deep-link search across representative queries + enabled-only extension settings
    quickMocks.extensions = [
      { id: 'notes', packageId: 'notes', name: '便笺', version: '1', enabled: true, installedAt: '2026-09-29', source: 'local', bundledCapabilities: { skills: false, mcp: false }, settings: { folder: 'private-stored-content' }, contributes: { actions: [], apps: [], themes: [], settings: [{ id: 'folder', type: 'string', default: '', label: '存储目录', description: '自动保存便笺的位置' }] } },
      { id: 'disabled', packageId: 'disabled', name: '已停用扩展', version: '1', enabled: false, installedAt: '2026-09-29', source: 'local', bundledCapabilities: { skills: false, mcp: false }, settings: {}, contributes: { actions: [], apps: [], themes: [], settings: [{ id: 'x', type: 'string', default: '', label: '隐藏', description: '自动保存便笺的位置' }] } },
    ]
    await act(async () => root.render(null))
    await mountQuick('search')
    for (const [query, expected] of [
      ['font size', '/settings?section=appearance#appearance.uiFontSize'],
      ['称呼', '/settings?section=conversation#userProfile.name'],
      ['绑定邮箱', '/settings?section=profile#account.localProfileEmail'],
      ['hongbaoshu://settings/appearance#appearance.themePreset', '/settings?section=appearance#appearance.themePreset'],
      ['自动保存便笺', '/settings?section=ext%3Anotes#folder'],
    ]) {
      await type(query)
      await act(async () => card().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(container.querySelector('[data-location]')!.textContent).toBe(expected)
    }
    await type('private-stored-content')
    expect(card().textContent).toContain('没有匹配的结果')

    // Files mode pagination beyond displayed window
    useWorkbenchStore.setState({ currentWorkspace: { id: 'w', name: 'Folder', path: 'F:/folder', branch: 'main' } })
    await act(async () => root.render(null))
    await mountQuick('files')
    expect(chips()).toEqual([])
    const more = () => [...card().querySelectorAll<HTMLButtonElement>('button')].find((r) => r.textContent?.includes('显示更多结果'))
    expect(more()?.textContent).toContain('200 / 431')
    await act(async () => more()!.click())
    expect(more()?.textContent).toContain('400 / 431')
    await type('file-430.md')
    expect(card().querySelector('[title="docs/file-430.md"]')).not.toBeNull()
  })

  it('handles PrototypeLinkContextMenu keyboard ContextMenu/Tab/Escape, session-scoped open, copy, and save states', async () => {
    const external = vi.fn().mockResolvedValue(undefined)
    const save = vi.fn().mockResolvedValue(null)
    const copy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    vi.stubGlobal('workbench', { getLocalePreference: async () => 'zh-CN', browserWorkbenchOpenExternalLink: external, browserWorkbenchSaveLink: save })

    await act(async () =>
      root.render(
        <I18nProvider>
          <PrototypeUiProvider>
            <MemoryRouter initialEntries={['/settings']}>
              <div data-hbs-link-session="side"><a href="https://example.com/docs?q=a#part">文档文字</a></div>
              <PrototypeLinkContextMenu />
            </MemoryRouter>
          </PrototypeUiProvider>
        </I18nProvider>,
      ),
    )
    const link = container.querySelector('a')!
    const openMenu = () => act(async () => { link.dispatchEvent(new MouseEvent('contextmenu', { clientX: 50, clientY: 60, bubbles: true, cancelable: true })) })
    const clickItem = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((i) => i.textContent === label)!.click())

    // ContextMenu key -> End -> Tab restores focus to invoking link
    link.focus()
    await act(async () => link.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })))
    expect(document.activeElement?.textContent).toBe('在内置浏览器中打开')
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })))
    expect(document.activeElement?.textContent).toBe('链接另存为…')
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => document.activeElement!.dispatchEvent(tabEvent))
    expect(tabEvent.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(link)

    await openMenu(); await clickItem('在内置浏览器中打开')
    expect(linkMocks.openBrowser).toHaveBeenCalledExactlyOnceWith({ url: 'https://example.com/docs?q=a#part', sessionId: 'side' })
    expect(useWorkbenchStore.getState().workbenchPanel.activeSurface).toBe('browser')
    await openMenu(); await clickItem('在外部浏览器中打开')
    expect(external).toHaveBeenCalledExactlyOnceWith({ url: 'https://example.com/docs?q=a#part' })
    await openMenu(); await clickItem('复制链接')
    expect(copy).toHaveBeenLastCalledWith('https://example.com/docs?q=a#part')
    await openMenu(); await clickItem('复制链接文字')
    expect(copy).toHaveBeenLastCalledWith('文档文字')

    await openMenu(); await clickItem('链接另存为…')
    expect(save).toHaveBeenCalledExactlyOnceWith({ url: 'https://example.com/docs?q=a#part' })
    expect(useWorkbenchStore.getState().toasts).toHaveLength(0)
    save.mockResolvedValueOnce({ path: 'F:/selected/file.txt' })
    await openMenu(); await clickItem('链接另存为…')
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('链接已保存。')
    save.mockRejectedValueOnce(new Error('download failed'))
    await openMenu(); await clickItem('链接另存为…')
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toBe('未能完成链接操作，请重试。')
  })
})

describe('Notification presentation bridge', () => {
  function Location() {
    const location = useLocation()
    const navigate = useNavigate()
    return (
      <>
        <output>{location.pathname}</output>
        <button type="button" onClick={() => navigate('/agent')}>Agent</button>
        <button type="button" data-testid="other-task" onClick={() => navigate('/', { state: { hbsSessionId: 'newer-task' } })}>Other task</button>
      </>
    )
  }

  let root: Root
  let container: HTMLDivElement
  let open: (event: { sessionId: string }) => void
  const stopOpen = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useWorkbenchStore.setState(initialState)
    quickMocks.activate.mockReset().mockResolvedValue({ ok: true })
    stopOpen.mockClear()
    vi.stubGlobal('workbench', { onNotificationOpenSession: (listener: typeof open) => { open = listener; return stopOpen } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const mount = (path = '/settings') => act(async () => root.render(<MemoryRouter initialEntries={[path]}><WorkbenchNotifications /><Location /></MemoryRouter>))

  it('uses the existing activation action for an explicit system notification click without adding bottom toasts', async () => {
    await mount()
    await act(async () => open({ sessionId: 'target' }))
    expect(quickMocks.activate).toHaveBeenCalledWith({ sessionId: 'target' })
    expect(container.querySelector('output')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().toasts).toEqual([])
  })

  it('does not replace newer navigation when task activation finishes late', async () => {
    let finish!: (result: { ok: true }) => void
    quickMocks.activate.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await mount()
    act(() => open({ sessionId: 'target' }))
    await act(async () => container.querySelector('button')!.click())
    await act(async () => finish({ ok: true }))
    expect(container.querySelector('output')?.textContent).toBe('/agent')
    expect(useWorkbenchStore.getState().toasts).toEqual([])
  })

  it('silently yields to a newer task selection when activation is cancelled on the same route', async () => {
    let finish!: (result: { ok: false; error: { code: 'cancelled'; message: string } }) => void
    quickMocks.activate.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await mount('/')
    act(() => open({ sessionId: 'older-target' }))
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="other-task"]')!.click())
    await act(async () => finish({ ok: false, error: { code: 'cancelled', message: 'Session activation was superseded by a newer selection.' } }))
    expect(container.querySelector('output')?.textContent).toBe('/')
    expect(useWorkbenchStore.getState().toasts).toEqual([])
  })
})

describe('WorkbenchErrorBoundary', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders children directly without extra wrapper elements when healthy', () => {
    act(() => {
      root.render(
        <WorkbenchErrorBoundary boundaryName="healthy-surface">
          <section data-healthy="true">Healthy content</section>
        </WorkbenchErrorBoundary>,
      )
    })

    expect(container.firstElementChild?.tagName).toBe('SECTION')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toBe('Healthy content')
  })

  it('isolates child render throws, logs diagnostic error, and recovers on Retry or resetKeys change', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onReset = vi.fn()
    let shouldThrow = true

    function UnstableSurface() {
      if (shouldThrow) {
        throw new Error('Surface render boom')
      }
      return <div data-recovered="true">Recovered surface</div>
    }

    act(() => {
      root.render(
        <div>
          <aside data-sibling="true">Sibling stays alive</aside>
          <WorkbenchErrorBoundary boundaryName="tasks-surface" onReset={onReset}>
            <UnstableSurface />
          </WorkbenchErrorBoundary>
        </div>,
      )
    })

    expect(container.querySelector('[data-sibling="true"]')?.textContent).toBe('Sibling stays alive')
    const alert = container.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('Surface render boom')
    expect(errorSpy).toHaveBeenCalledWith(
      '[WorkbenchErrorBoundary:tasks-surface]',
      expect.objectContaining({ message: 'Surface render boom' }),
      expect.anything(),
    )

    shouldThrow = false
    const retryButton = alert?.querySelector('button')
    expect(retryButton).not.toBeNull()

    act(() => {
      retryButton?.click()
    })

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[data-recovered="true"]')?.textContent).toBe('Recovered surface')

    // Also verify automatic reset when resetKeys change
    shouldThrow = true
    act(() => {
      root.render(
        <WorkbenchErrorBoundary boundaryName="tasks-surface" resetKeys={['session-a']}>
          <UnstableSurface />
        </WorkbenchErrorBoundary>,
      )
    })
    expect(container.querySelector('[role="alert"]')).not.toBeNull()

    shouldThrow = false
    act(() => {
      root.render(
        <WorkbenchErrorBoundary boundaryName="tasks-surface" resetKeys={['session-b']}>
          <UnstableSurface />
        </WorkbenchErrorBoundary>,
      )
    })
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[data-recovered="true"]')?.textContent).toBe('Recovered surface')
  })
})

describe('permission confirmation dialog', () => {
  const fullAccessPrompt: HbsPermissionConfirmationPrompt = Object.freeze({
    requestId: 'request-1',
    tone: 'danger',
    title: '要开启完全访问权限吗？',
    message: '后续消息将在没有 Sandbox 的情况下运行。',
    detail: '仅在你信任任务内容时启用。',
    bullets: Object.freeze([
      { icon: 'files', title: '文件和文件夹', description: '读取、修改或删除工作区以外的文件' },
      { icon: 'terminal', title: '终端命令', description: '命令不再受工作区 Sandbox 限制' },
    ] as const),
    confirmLabel: '确认',
    cancelLabel: '取消',
    remember: Object.freeze({ label: '以后不再确认', detail: '可在设置中撤销' }),
    theme: 'light',
  })

  function buttonNamed(targetContainer: HTMLElement, label: string): HTMLButtonElement {
    const button = [...targetContainer.querySelectorAll('button')].find((candidate) => candidate.textContent === label)
    if (!button) throw new Error(`Expected a ${label} button`)
    return button
  }

  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('never puts the initial focus on the affirmative action', async () => {
    await act(async () => root.render(
      <PermissionConfirmationDialog prompt={fullAccessPrompt} onRespond={vi.fn()} />,
    ))
    expect(document.activeElement).toBe(buttonNamed(container, '取消'))
  })

  it('reports the remembered authorization only with an affirmative answer', async () => {
    const onRespond = vi.fn()
    await act(async () => root.render(
      <PermissionConfirmationDialog prompt={fullAccessPrompt} onRespond={onRespond} />,
    ))
    const checkbox = container.querySelector('input[type="checkbox"]')!
    act(() => {
      ;(checkbox as HTMLInputElement).click()
    })
    act(() => buttonNamed(container, '取消').click())

    expect(onRespond).toHaveBeenCalledExactlyOnceWith('cancel', false)
  })

  it('answers once even when the buttons are clicked repeatedly within one frame', async () => {
    const onRespond = vi.fn()
    await act(async () => root.render(
      <PermissionConfirmationDialog prompt={fullAccessPrompt} onRespond={onRespond} />,
    ))
    act(() => {
      ;(container.querySelector('input[type="checkbox"]') as HTMLInputElement).click()
    })
    act(() => {
      buttonNamed(container, '确认').click()
      buttonNamed(container, '确认').click()
      buttonNamed(container, '取消').click()
    })

    expect(onRespond).toHaveBeenCalledExactlyOnceWith('confirm', true)
  })

  it('treats Escape as a decline and omits the checkbox when no authorization is offered', async () => {
    const onRespond = vi.fn()
    const { remember: _remember, ...withoutRemember } = fullAccessPrompt
    await act(async () => root.render(
      <PermissionConfirmationDialog prompt={withoutRemember} onRespond={onRespond} />,
    ))
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('cancel', false)
  })
})

describe('quick open placement', () => {
  afterEach(() => { window.localStorage.clear() })

  it('keeps a remembered point inside the viewport after the window shrinks', () => {
    expect(clampQuickOpenPoint({ x: 1400, y: 800 }, { width: 900, height: 600 }))
      .toEqual({ x: 900 - QUICK_OPEN_CARD.width - 8, y: 600 - QUICK_OPEN_CARD.height - 8 })
    expect(clampQuickOpenPoint({ x: -300, y: -300 }, { width: 1600, height: 900 })).toEqual({ x: 8, y: 8 })
    expect(clampQuickOpenPoint({ x: 40, y: 500 }, { width: 900, height: 300 }).y).toBe(8)
  })

  it('centers global search on the window viewport', () => {
    expect(resolveQuickOpenAnchor()).toEqual({ kind: 'window', rect: { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight } })
  })

  it('remembers panel and window positions apart, so dragging in the dock leaves the expanded default alone', () => {
    writeQuickOpenPoint('panel', { x: 1200, y: 120 })
    expect(readQuickOpenPoint('panel')).toEqual({ x: 1200, y: 120 })
    expect(readQuickOpenPoint('window')).toBeNull()
    writeQuickOpenPoint('window', { x: 300, y: 200 })
    expect(readQuickOpenPoint('panel')).toEqual({ x: 1200, y: 120 })
  })

  it('treats unreadable storage as no memory instead of throwing on open', () => {
    window.localStorage.setItem('hbs-quick-open-position', '{ not json')
    expect(readQuickOpenPoint('panel')).toBeNull()
    window.localStorage.setItem('hbs-quick-open-position', JSON.stringify({ panel: { x: 'left', y: 4 } }))
    expect(readQuickOpenPoint('panel')).toBeNull()
  })
})
