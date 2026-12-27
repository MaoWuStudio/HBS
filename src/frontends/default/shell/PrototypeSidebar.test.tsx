// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { HbsToolApprovalRequestedEvent, HbsToolApprovalResolvedEvent } from '@shared/permissions/toolApprovals'
import { resetActiveComposerDraftSessionsForTests } from '@/features/chat/composer/composerDraftPersistence'
import { resetSessionNavigationOutlineCacheForTests, seedSessionNavigationOutlineForTests } from '@/features/chat/history/sessionNavigationOutlineStore'
import * as paging from '@/features/sessions/sessionGroupPaging'
import { createLegacyApprovalController } from '@/frontend-runtime/legacyApprovalController'
import { SessionConversationRuntimeProvider } from '@/frontend-runtime/SessionConversationRuntime'
import { initialState, useWorkbenchStore } from '@/store'
import { ChatSurfaceTemplate } from '../templates/ChatSurfaceTemplate'
import { PrototypeSidebar } from './PrototypeSidebar'
import { PrototypeUiProvider } from './PrototypeUi'
import { SessionActivityIndicator, useSidebarTurnActivity } from './SessionActivityIndicator'
import { buildSidebarModel } from './sidebarModel'
import { placeSidebarItem, updateSidebarOrganization, type SidebarOrganization } from './sidebarOrganization'
import { usePrototypeSessionMenu } from './usePrototypeSessionMenu'
import type { ResolvedWorkspaceCollection } from './WorkspaceCollections'

const mocked = vi.hoisted(() => ({
  activate: vi.fn(),
  beginDraft: vi.fn(),
  entries: [] as ResolvedWorkspaceCollection[],
  open: vi.fn(),
  togglePin: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('./WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ entries: mocked.entries, open: mocked.open, togglePin: mocked.togglePin, remove: mocked.remove }) }))
vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsSessions: () => ({ items: [], activeSessionId: 'source' }),
  useHbsSessionActions: () => ({ activate: mocked.activate, beginDraft: mocked.beginDraft }),
}))
vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  return { useI18n: () => ({ t: createTranslator('zh-CN'), locale: 'zh-CN' }) }
})

const session = (id: string, updatedAt = 1, extra: Partial<SessionInfo> = {}): SessionInfo => ({ id, title: id, createdAt: 1, updatedAt, messageCount: 1, ...extra })

describe('PrototypeSidebar ordering, management, and group folding', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.clear()
    resetActiveComposerDraftSessionsForTests()
    mocked.entries = []
    mocked.activate.mockReset().mockResolvedValue({ ok: true })
    mocked.beginDraft.mockReset()
    mocked.open.mockReset()
    mocked.togglePin.mockReset().mockResolvedValue(undefined)
    mocked.remove.mockReset()
    useWorkbenchStore.setState(initialState)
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

  const defaultLayout = { width: 252, collapsed: false, peek: false, hold: vi.fn(), release: vi.fn() }
  const renderSidebar = async (extra: Partial<Parameters<typeof PrototypeSidebar>[0]> = {}) => {
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><PrototypeSidebar visible layout={defaultLayout} openSessionMenu={vi.fn()} openWorkspaceMenu={vi.fn()} {...extra} /></PrototypeUiProvider></MemoryRouter>))
  }

  it('skips row paging on hidden navigation, preserves parked rows, and prefetches missing/stale outlines', async () => {
    const page = vi.spyOn(paging, 'pageSessionGroupRows')
    const readTitle = vi.fn(() => 'source')
    const source = Object.defineProperty(session('source', 1), 'title', { get: readTitle })
    useWorkbenchStore.setState({ sessions: [source] })
    let go!: ReturnType<typeof useNavigate>
    function RouteControl() { go = useNavigate(); return null }
    const firstMenu = vi.fn(), nextMenu = vi.fn()
    const draw = (visible: boolean, openSessionMenu = firstMenu) =>
      act(async () => root.render(<MemoryRouter><PrototypeUiProvider><RouteControl /><PrototypeSidebar visible={visible} layout={defaultLayout} openSessionMenu={openSessionMenu} openWorkspaceMenu={vi.fn()} /></PrototypeUiProvider></MemoryRouter>))

    await draw(true, firstMenu)
    const row = container.querySelector<HTMLElement>('[data-sess-id="source"]')!
    expect(page).toHaveBeenCalled()
    page.mockClear()
    readTitle.mockClear()

    await draw(false, nextMenu)
    expect(row.closest('[inert]')?.getAttribute('data-surface')).toBe('chat-sidebar')
    await act(async () => go('/settings?section=profile'))
    expect(page).not.toHaveBeenCalled()

    await draw(true, nextMenu)
    expect(container.querySelector('[data-sess-id="source"]')).toBe(row)
    expect(readTitle).not.toHaveBeenCalled()
    await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="会话操作"]')!.click())
    expect(nextMenu).toHaveBeenCalledOnce()
    expect(firstMenu).not.toHaveBeenCalled()

    // Outline prefetch: fetches missing/stale, skips current complete outline
    const loadSessionNavigationOutline = vi.fn().mockResolvedValue(null)
    vi.stubGlobal('workbench', { loadSessionNavigationOutline })
    try {
      useWorkbenchStore.setState({
        currentSessionId: 'source',
        sessions: [session('source', 1), session('target', 2)],
        messageHistoryBySession: { target: { historyRevision: 8, hasMore: false, loading: false, oldestMessageId: null } },
      })
      await renderSidebar()
      const btn = container.querySelector<HTMLButtonElement>('[data-sess-id="target"] .hbs-sidebar-row-main')!
      const press = () => act(async () => { btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); await vi.dynamicImportSettled() })
      await press()
      seedSessionNavigationOutlineForTests({ sessionId: 'target', historyRevision: 7, turns: [] })
      await press()
      expect(loadSessionNavigationOutline).toHaveBeenCalledTimes(2)
      seedSessionNavigationOutlineForTests({ sessionId: 'target', historyRevision: 8, turns: [] })
      await press()
      expect(loadSessionNavigationOutline).toHaveBeenCalledTimes(2)
    } finally {
      resetSessionNavigationOutlineCacheForTests()
    }
  })

  it.each(['Enter', ' '])('keeps %s on nested session-menu button from activating row, and supports row archive + toolbar controls', async (key) => {
    const openMenu = vi.fn(), openSearch = vi.fn()
    const archiveSession = vi.fn().mockResolvedValue(undefined)
    const unarchiveSession = vi.fn().mockResolvedValue(undefined)
    useWorkbenchStore.setState({ sessions: [session('source', 1), session('filed', 2, { archivedAt: 5 })], archiveSession, unarchiveSession })
    await renderSidebar({ openSessionMenu: openMenu, openSearch, searchShortcut: 'Ctrl+K' })

    const row = container.querySelector<HTMLElement>('[data-sess-id="source"]')!
    const more = row.querySelector<HTMLButtonElement>('button[aria-label="会话操作"]')!
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await act(async () => { more.focus(); more.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(false)
    expect(actionsActivated()).toBe(0)
    await act(async () => more.click())
    expect(openMenu).toHaveBeenCalledWith('source', expect.anything())

    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="归档"]')!.click())
    expect(archiveSession).toHaveBeenCalledExactlyOnceWith('source')
    expect(actionsActivated()).toBe(0)

    await act(async () => { row.querySelector<HTMLButtonElement>('.hbs-sidebar-row-main')!.click() })
    expect(mocked.activate).toHaveBeenCalledExactlyOnceWith({ sessionId: 'source' })

    const toolbarButtons = [...container.querySelectorAll<HTMLButtonElement>('.hbs-sidebar-toolbar-actions button')]
    expect(toolbarButtons.map((n) => n.getAttribute('aria-label'))).toEqual(['归档', '整理侧栏', '搜索'])
    await act(async () => toolbarButtons[2]!.click())
    expect(openSearch).toHaveBeenCalledOnce()

    expect(container.querySelector('[data-sess-id="filed"]')).toBeNull()
    await act(async () => toolbarButtons[0]!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[data-sess-id="filed"] button[aria-label="取消归档"]')!.click())
    expect(unarchiveSession).toHaveBeenCalledExactlyOnceWith('filed')

    await act(async () => toolbarButtons[1]!.click())
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    await act(async () => {
      radios.find((i) => i.name === 'sidebar-view' && !i.checked)!.click()
      radios.find((i) => i.name === 'sidebar-sort' && !i.checked)!.click()
    })
    expect(JSON.parse(localStorage.getItem('hbs-sidebar-organization')!)).toMatchObject({ view: 'combined', sort: 'manual' })
  })
  const actionsActivated = () => mocked.activate.mock.calls.length

  it('orders branches beside their source, handles cycles/pins/active collapsed previews, shows activity/draft badges, and folds groups', async () => {
    vi.stubGlobal('workbench', { listActiveComposerDraftSessions: vi.fn().mockResolvedValue(['draft-sess']) })
    mocked.entries = [{ id: 'project', name: 'Project', explicit: true, workspaceIds: ['workspace'], roots: [{ id: 'workspace', name: 'Project', path: 'F:/project', branch: 'main' }] }]
    useWorkbenchStore.setState({
      connectionStatus: 'connected',
      currentSessionId: 'running-sess',
      messages: [{ id: 'm1', role: 'assistant', content: 'working', timestamp: 1, isComplete: false }],
      sessions: [
        session('idle-sess', 1, { metadata: { preferredWorkspacePath: 'F:/project' } }),
        session('draft-sess', 2, { metadata: { preferredWorkspacePath: 'F:/project' } }),
        session('running-sess', 3, { metadata: { preferredWorkspacePath: 'F:/project' } }),
      ],
    })
    await renderSidebar()
    expect(container.querySelector('.hbs-sidebar-project-children [data-sess-id="idle-sess"] .hbs-session-light')).toBeNull()
    expect(container.querySelector('.hbs-sidebar-project-children [data-sess-id="running-sess"] [data-session-activity]')?.getAttribute('data-session-activity')).toBe('working')
    expect(container.querySelector('.hbs-sidebar-project-children [data-sess-id="draft-sess"] [data-has-draft]')?.getAttribute('data-has-draft')).toBe('true')

    mocked.entries = []
    useWorkbenchStore.setState({ sessions: [session('branch', 100, { parentSessionId: 'source' }), session('other', 40), session('source', 20), session('pinned', 1, { pinned: true })] })
    await renderSidebar()
    const ids = () => [...container.querySelectorAll('[data-sess-id]')].map((row) => row.getAttribute('data-sess-id'))
    expect(ids()).toEqual(['pinned', 'other', 'source', 'branch'])

    useWorkbenchStore.setState({ sessions: [session('a', 3, { parentSessionId: 'b' }), session('b', 2, { parentSessionId: 'a' }), session('orphan', 1, { parentSessionId: 'missing' })] })
    await renderSidebar()
    expect(new Set(ids())).toEqual(new Set(['a', 'b', 'orphan']))

    useWorkbenchStore.setState({ currentSessionId: 'source', sessions: [session('branch', 100, { parentSessionId: 'source' }), session('source', 1), ...Array.from({ length: 9 }, (_, i) => session(`other-${i}`, 20 + i))] })
    await renderSidebar()
    expect(ids().slice(-2)).toEqual(['source', 'branch'])

    // Group pagination (5 -> 15 -> 20) + collapse + provisional draft visibility
    useWorkbenchStore.setState({ currentSessionId: null, sessions: Array.from({ length: 20 }, (_, i) => session(`s-${i}`, 100 - i)) })
    await renderSidebar()
    expect(ids()).toHaveLength(5)
    const expandBtn = () => [...container.querySelectorAll('button')].find((n) => n.textContent === '展开显示') ?? null
    await act(async () => expandBtn()!.click())
    expect(ids()).toHaveLength(15)
    await act(async () => expandBtn()!.click())
    expect(ids()).toHaveLength(20)
    expect(expandBtn()).toBeNull()

    await act(async () => container.querySelector<HTMLElement>('[data-sidebar-section="recent"] .hbs-sidebar-section-toggle')!.click())
    expect(ids()).toEqual([])
    await act(async () => container.querySelector<HTMLElement>('[data-sidebar-section="recent"] .hbs-sidebar-section-toggle')!.click())

    const provisionalDraft = { schemaVersion: 1 as const, kind: 'empty_chat_draft' as const, ownerToken: 'tok-1', createdAt: 10 }
    useWorkbenchStore.setState({
      sessions: [
        session('source', 100),
        session('provisional-root', 120, { title: '新对话', messageCount: 0, provisionalDraft }),
        session('provisional-side', 110, { title: '新对话', messageCount: 0, parentSessionId: 'source', provisionalDraft }),
        session('renamed-draft', 90, { title: '草稿已命名', messageCount: 0, provisionalDraft }),
      ],
    })
    await renderSidebar()
    expect(ids()).toEqual(['source', 'renamed-draft'])
    await act(async () => useWorkbenchStore.setState({ sessions: [session('source', 100), session('provisional-side', 130, { title: '首条消息标题', messageCount: 1, parentSessionId: 'source' })] }))
    expect(ids()).toEqual(['source', 'provisional-side'])
    expect(container.querySelector('[data-sess-id="provisional-side"]')?.hasAttribute('data-sess-side')).toBe(true)
  })

  it('supports drag-and-drop project placement, family reordering, rejected/external drop guards, and pin focus preservation', async () => {
    mocked.entries = [{ id: 'project', name: 'Project', explicit: true, workspaceIds: ['workspace'], roots: [{ id: 'workspace', name: 'Project', path: 'F:/project', branch: 'main' }] }]
    function ManagedSidebar() {
      const menu = usePrototypeSessionMenu()
      return <><PrototypeSidebar visible layout={defaultLayout} openSessionMenu={menu.open} openWorkspaceMenu={menu.openWorkspace} />{menu.overlay}</>
    }
    const renderManaged = () => act(async () => root.render(<MemoryRouter><PrototypeUiProvider><ManagedSidebar /></PrototypeUiProvider></MemoryRouter>))
    const transfer = () => {
      const data = new Map<string, string>()
      return { setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? '', effectAllowed: '', dropEffect: '' }
    }
    const drag = async (node: Element, type: string, dataTransfer: ReturnType<typeof transfer>, clientY = 16) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY })
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
      await act(async () => { node.dispatchEvent(event) })
    }

    const setSessionPinned = vi.fn(async (id: string, pinned: boolean) => useWorkbenchStore.setState((s) => ({ sessions: s.sessions.map((item) => (item.id === id ? { ...item, pinned } : item)) })))
    useWorkbenchStore.setState({ sessions: [session('source', 1, { workspaceCollectionId: 'project' })], setSessionPinned })
    updateSidebarOrganization((c) => ({ ...c, collapsed: ['pinned'] }))
    await renderManaged()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-sess-id="source"] button[aria-label="会话操作"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === '置顶')!.click())
    expect(container.querySelector('[data-sidebar-section="pinned"] [data-sess-id="source"]')).not.toBeNull()
    expect(document.activeElement).toBe(container.querySelector('[data-sess-id="source"] .hbs-sidebar-row-main'))

    // Drag into project preserves execution binding; external drag & rejected drop are ignored
    localStorage.clear()
    const original = session('older', 1, { workspacePath: 'F:/original' })
    useWorkbenchStore.setState({ sessions: [original, ...Array.from({ length: 8 }, (_, i) => session(`recent-${i}`, 100 - i, { workspaceCollectionId: 'project' }))] })
    await renderManaged()
    const header = container.querySelector('[data-ws-id="project"]')!
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 252, bottom: 32, width: 252, height: 32, toJSON() {} })
    const extData = transfer()
    extData.setData('application/x-hbs-sidebar-item', 'session:older')
    await drag(header, 'dragover', extData)
    await drag(header, 'drop', extData)
    expect(localStorage.getItem('hbs-sidebar-organization')).toBeNull()

    const data = transfer()
    await drag(container.querySelector('[data-sess-id="older"]')!, 'dragstart', data)
    await drag(header, 'dragover', data)
    await drag(header, 'drop', data)
    expect(container.querySelector('[data-project-block="project"] [data-sess-id="older"]')).not.toBeNull()
    expect(useWorkbenchStore.getState().sessions.find((item) => item.id === 'older')).toEqual(original)

    // Move parent + branch family past next family
    localStorage.clear()
    mocked.entries = []
    useWorkbenchStore.setState({ sessions: [session('source', 100), session('source-child', 90, { parentSessionId: 'source' }), session('other', 50), session('other-child', 40, { parentSessionId: 'other' })] })
    await renderManaged()
    const otherChild = container.querySelector('[data-sess-id="other-child"]')!
    vi.spyOn(otherChild, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, right: 252, bottom: 28, width: 252, height: 28, toJSON() {} })
    const famData = transfer()
    await drag(container.querySelector('[data-sess-id="source"]')!, 'dragstart', famData)
    await drag(otherChild, 'dragover', famData, 24)
    await drag(otherChild, 'drop', famData, 24)
    expect([...container.querySelectorAll('[data-sess-id]')].map((r) => r.getAttribute('data-sess-id'))).toEqual(['other', 'other-child', 'source', 'source-child'])
  })
})

describe('usePrototypeSessionMenu actions, submenus, hover cards, rename, fork, and export', () => {
  const rootA = { id: 'root-a', name: 'Root', path: 'F:/root-a', branch: 'main' }
  let root: Root
  let container: HTMLDivElement

  function Scene() {
    const menu = usePrototypeSessionMenu()
    return (
      <>
        <PrototypeSidebar visible layout={{ width: 252, collapsed: false, peek: false, hold: () => {}, release: () => {} }} openSessionMenu={menu.open} openWorkspaceMenu={menu.openWorkspace} sessionHover={menu.hover} workspaceHover={menu.hoverWorkspace} hoverLeave={menu.hoverLeave} />
        {menu.overlay}
      </>
    )
  }

  function MenuToggleScene({ kind }: { kind: 'session' | 'workspace' }) {
    const menu = usePrototypeSessionMenu()
    return <><button data-menu-trigger onClick={(e) => (kind === 'session' ? menu.open('session', e) : menu.openWorkspace(rootA, e))}>More</button>{menu.overlay}</>
  }

  const renderScene = () => act(async () => root.render(<MemoryRouter><PrototypeUiProvider><Scene /></PrototypeUiProvider></MemoryRouter>))
  const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]')].find((b) => b.textContent === label || b.textContent?.includes(label))!
  const clickMenu = (label: string) => act(async () => menuItem(label).click())
  const openSessionMenu = (id?: string) => act(async () => {
    const row = id ? `[data-sess-id="${id}"]` : '[data-sess-id]'
    container.querySelector<HTMLButtonElement>(`${row} [aria-label="会话操作"]`)!.click()
  })
  const openProjectMenu = () => act(async () => container.querySelector<HTMLButtonElement>('[data-ws-id] [aria-label="工作区操作"]')!.click())

  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    mocked.entries = [{ id: 'project', name: '工作区', explicit: true, workspaceIds: ['root-a', 'root-b'], roots: [rootA, { ...rootA, id: 'root-b', path: 'F:/root-b' }] }]
    mocked.togglePin.mockReset().mockResolvedValue(undefined)
    mocked.open.mockReset()
    mocked.remove.mockReset().mockImplementation(async () => { mocked.entries = [] })
    mocked.activate.mockReset().mockResolvedValue({ ok: true, value: { sessionId: 'session' } })
    useWorkbenchStore.setState({ ...initialState, workspaces: [rootA], sessions: [{ id: 'session', title: '会话', createdAt: 1, updatedAt: 1, workspacePath: 'F:/root-a', workspaceCollectionId: 'project', messageCount: 1 }] })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useWorkbenchStore.setState(initialState)
  })

  it('handles keyboard submenu stability, multi-root explorer/copy, Escape restoration, workspace deletion, and scoped archive', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    const openPath = vi.fn().mockResolvedValue({ ok: true })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.stubGlobal('workbench', { openPathInSystem: openPath })

    await renderScene()
    await openSessionMenu()
    const fork = menuItem('分叉'), copy = menuItem('复制')
    await act(async () => { fork.focus(); fork.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    await act(async () => copy.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
    expect(document.querySelector('[role="menu"][aria-label="分叉"]')).not.toBeNull()
    await act(async () => copy.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })))
    expect(document.querySelector('[role="menu"][aria-label="复制"]')).not.toBeNull()

    await openProjectMenu()
    await clickMenu('复制路径')
    await clickMenu('F:/root-b')
    expect(writeText).toHaveBeenLastCalledWith('F:/root-b')
    await openProjectMenu()
    await clickMenu('复制路径')
    await clickMenu('复制全部路径')
    expect(writeText).toHaveBeenLastCalledWith('F:/root-a\nF:/root-b')

    // Multi-root keyboard open + Escape unwinds submenu then menu
    await openProjectMenu()
    const dir = menuItem('在资源管理器中打开')
    await act(async () => { dir.focus(); dir.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(menuItem('F:/root-b'))
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(document.activeElement).toBe(dir)
    await clickMenu('在资源管理器中打开')
    await clickMenu('F:/root-b')
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ folderPath: 'F:/root-b', relativePath: '.' })

    // Scoped archive of bound active conversations (including pins)
    const base = useWorkbenchStore.getState().sessions[0]
    const archive = vi.fn().mockResolvedValue({ failures: [] })
    useWorkbenchStore.setState({ changeSessionArchives: archive, sessions: [base, { ...base, id: 'pinned', pinned: true }, { ...base, id: 'archived', archivedAt: 1 }, { ...base, id: 'other', workspaceCollectionId: undefined, workspacePath: 'F:/other' }] })
    await renderScene()
    await openProjectMenu()
    await clickMenu('归档此工作区的对话…')
    const confirm = document.querySelector('[data-screen-label="二次确认"]')!
    expect(confirm.textContent).toContain('2 个未归档对话（包括置顶对话）')
    await act(async () => [...confirm.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '归档')!.click())
    expect(archive).toHaveBeenCalledExactlyOnceWith({ operation: 'archive', entries: [{ sessionId: 'session' }, { sessionId: 'pinned' }] })

    // Delete workspace directly keeps sessions in Recent
    await openProjectMenu()
    await clickMenu('删除工作区')
    expect(mocked.remove).toHaveBeenCalledExactlyOnceWith('project')
    await renderScene()
    expect(container.querySelector('[data-ws-id="project"]')).toBeNull()
    expect(container.querySelector('[data-sidebar-section="recent"] [data-sess-id="session"]')).not.toBeNull()
  })

  it('uses the same complete action list for overflow and context menus', async () => {
    await renderScene()
    const row = container.querySelector('[data-sess-id]')!
    await openSessionMenu()
    const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim())
    const overflow = labels()
    expect(overflow).toContain('置顶'); expect(overflow).toContain('归档')
    expect(overflow).not.toContain('分区'); expect(overflow).toContain('复制')
    expect(overflow).not.toContain('复制会话 ID')
    expect(overflow).not.toContain('缓存维护')
    expect(labels()).toContain('重命名'); expect(labels()).not.toContain('删除'); expect(labels()).not.toContain('永久删除')
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
    expect(labels()).toEqual(overflow)
    expect(mocked.activate).not.toHaveBeenCalled()
  })

  it('offers unarchive and permanent delete on archived sessions instead of moving active sessions to Trash', async () => {
    const removeSession = vi.fn().mockResolvedValue(undefined)
    const trashDeletePermanent = vi.fn().mockResolvedValue({ item: null, items: [] })
    vi.stubGlobal('workbench', { trashDeletePermanent })
    const archivedSession = { ...useWorkbenchStore.getState().sessions[0], archivedAt: 42 }
    useWorkbenchStore.setState({ sessions: [archivedSession], removeSession })
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><MenuToggleScene kind="session" /></PrototypeUiProvider></MemoryRouter>))
    await act(async () => container.querySelector<HTMLButtonElement>('[data-menu-trigger]')!.click())
    const labels = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim())
    expect(labels).toContain('取消归档')
    expect(labels).not.toContain('缓存维护')
    expect(labels).toContain('永久删除')
    expect(labels).not.toContain('删除')
    await clickMenu('永久删除')
    const confirm = document.querySelector('[data-screen-label="二次确认"]')!
    expect(confirm.textContent).toContain('将被永久删除')
    await act(async () => [...confirm.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === '永久删除')!.click())
    expect(removeSession).toHaveBeenCalledExactlyOnceWith('session')
    expect(trashDeletePermanent).toHaveBeenCalledExactlyOnceWith({ itemId: 'session', kind: 'session' })
  })

  it('pins a workspace from its card and cancels a pending session hover', async () => {
    await renderScene()
    const row = container.querySelector('[data-sess-id]')!
    const header = container.querySelector('[data-ws-id]')!
    await act(async () => { header.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(450) })
    const wsCard = document.querySelector('[data-screen-label="工作区悬停卡"]')!
    expect(wsCard.textContent).toContain('F:/root-b')
    await act(async () => wsCard.querySelector<HTMLButtonElement>('[aria-label="置顶此工作区"]')!.click())
    expect(mocked.togglePin).toHaveBeenCalledWith('project')
    await act(async () => { wsCard.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); vi.advanceTimersByTime(180) })
    expect(document.querySelector('[data-screen-label="工作区悬停卡"]')).toBeNull()

    await act(async () => { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); vi.advanceTimersByTime(100); row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); vi.advanceTimersByTime(500) })
    expect(document.querySelector('[data-screen-label="会话悬停卡"]')).toBeNull()
  })

  const mediaGrant = { id: '12c0574b-f3d6-457b-a5c1-3ff9295db92c', source: 'cover.png', destination: 'google', purpose: 'upscale', created: 1 }

  it('lists and revokes media grants for the chosen chat without activating it or reloading its grants', async () => {
    vi.useRealTimers()
    const imageTransferPermissions = vi.fn().mockResolvedValueOnce([mediaGrant]).mockResolvedValue([])
    vi.stubGlobal('workbench', { imageTransferPermissions })
    useWorkbenchStore.setState({
      currentSessionId: 'source',
      sessions: [session('source'), session('target', 2, { title: '海报设计', workspacePath: rootA.path, workspaceCollectionId: 'project' })],
    })
    await renderScene()
    await openProjectMenu()
    expect(imageTransferPermissions).not.toHaveBeenCalled()
    await openSessionMenu('target')
    expect(imageTransferPermissions).toHaveBeenCalledExactlyOnceWith({ action: 'list', sessionId: 'target' })
    await clickMenu('素材发送授权')
    await act(async () => { await vi.dynamicImportSettled() })
    const dialog = document.querySelector<HTMLDialogElement>('dialog.hbs-generation-details')!
    expect(dialog.textContent).toContain('海报设计')
    expect(dialog.textContent).toContain('cover.png')
    expect(imageTransferPermissions).toHaveBeenCalledOnce()
    await act(async () => dialog.querySelector<HTMLButtonElement>('article button')!.click())
    expect(imageTransferPermissions).toHaveBeenLastCalledWith({ action: 'revoke', sessionId: 'target', id: mediaGrant.id })
    expect(dialog.querySelector('article')).toBeNull()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('source')
    expect(mocked.activate).not.toHaveBeenCalled()
    await act(async () => dialog.querySelector<HTMLButtonElement>('header button')!.click())
    await openSessionMenu('target')
    expect(imageTransferPermissions).toHaveBeenNthCalledWith(3, { action: 'list', sessionId: 'target' })
    expect(menuItem('素材发送授权')).toBeUndefined()
  })

  it('hides media grants in an empty chat even when another chat finishes loading late', async () => {
    let finish!: (rows: typeof mediaGrant[]) => void
    const pending = new Promise<typeof mediaGrant[]>(resolve => { finish = resolve })
    const imageTransferPermissions = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce([])
    vi.stubGlobal('workbench', { imageTransferPermissions })
    useWorkbenchStore.setState({
      sessions: [...useWorkbenchStore.getState().sessions, session('other', 2, { workspacePath: rootA.path, workspaceCollectionId: 'project' })],
    })
    await renderScene()
    await openSessionMenu('session')
    expect(imageTransferPermissions).toHaveBeenCalledExactlyOnceWith({ action: 'list', sessionId: 'session' })
    expect(menuItem('素材发送授权')).toBeUndefined()
    await openSessionMenu('other')
    expect(imageTransferPermissions).toHaveBeenLastCalledWith({ action: 'list', sessionId: 'other' })
    expect(menuItem('素材发送授权')).toBeUndefined()
    await act(async () => { finish([mediaGrant]) })
    expect(menuItem('重命名')).toBeDefined()
    expect(menuItem('素材发送授权')).toBeUndefined()
  })

  it('toggles and opens Gemini recording for the chosen session', async () => {
    let recordingEnabled = false
    const setRec = vi.fn(async (input: { enabled: boolean }) => { recordingEnabled = input.enabled; return { sessionId: 'session', supported: true, enabled: recordingEnabled, directory: 'host-owned', activeRequests: 0 } })
    const openRec = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('workbench', {
      getProviderResponseRecording: vi.fn(async () => ({ sessionId: 'session', supported: true, enabled: recordingEnabled, directory: 'host-owned', activeRequests: 0 })),
      setProviderResponseRecording: setRec,
      openProviderResponseRecordings: openRec,
    })

    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><MenuToggleScene kind="session" /></PrototypeUiProvider></MemoryRouter>))
    const trigger = container.querySelector<HTMLButtonElement>('[data-menu-trigger]')!
    await act(async () => trigger.click())
    await clickMenu('原始响应记录')
    await clickMenu('开启 Gemini 原始响应记录')
    expect(setRec).toHaveBeenLastCalledWith({ sessionId: 'session', enabled: true })
    await act(async () => trigger.click())
    await clickMenu('原始响应记录')
    await clickMenu('打开原始响应记录目录')
    expect(openRec).toHaveBeenCalledWith({ sessionId: 'session' })
  })

  it('keeps the worktree session when editing the workspace', async () => {
    const tree = { ...rootA, kind: 'worktree' as const, path: 'F:/private/task-tree', baseWorkspaceId: rootA.id, basePath: rootA.path, sessionId: 'task' }
    useWorkbenchStore.setState({ sessionWorktrees: { task: tree } })
    function WorktreeMenu() { const menu = usePrototypeSessionMenu(); return <><button onClick={(e) => menu.openWorkspace(tree, e, 'project')}>WT</button>{menu.overlay}</> }
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><WorktreeMenu /></PrototypeUiProvider></MemoryRouter>))
    await act(async () => container.querySelector('button')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('编辑工作区'))!.click())
    expect(mocked.open).toHaveBeenLastCalledWith('project', { memorySessionId: 'task' })
  })

  it('supports inline header rename (IME-safe), local/worktree branching, empty-session fork guard, and paginated Markdown export', async () => {
    const renameSession = vi.fn(async (id: string, title: string) => useWorkbenchStore.setState((s) => ({ sessions: s.sessions.map((e) => (e.id === id ? { ...e, title } : e)) })))
    useWorkbenchStore.setState({ currentSessionId: 'session', sessions: [{ id: 'session', title: '初始标题', createdAt: 1, updatedAt: 1, messageCount: 1 }], renameSession })
    function InlineHeaderScene() {
      const menu = usePrototypeSessionMenu()
      const current = useWorkbenchStore((s) => s.sessions.find((e) => e.id === s.currentSessionId))
      const isRenaming = Boolean(menu.rename && menu.rename.sessionId === (current?.id ?? ''))
      return (
        <ChatSurfaceTemplate
          values={{
            chatSurfaceDisplay: 'flex', ctxTitle: current?.title ?? '新对话', sessRenameOff: !isRenaming, sessRenameOn: isRenaming, sessRenameVal: menu.rename?.value,
            sessRenameClick: () => menu.startRename(current?.id ?? '', current?.title ?? '新对话'),
            sessRenameInput: (e) => { if (e.currentTarget instanceof HTMLInputElement) menu.updateRename(e.currentTarget.value) },
            sessRenameCommit: menu.commitRename,
            sessRenameKey: (e) => {
              const native = 'nativeEvent' in e ? (e.nativeEvent as KeyboardEvent) : (e as unknown as KeyboardEvent)
              if (native.key === 'Enter' && !native.isComposing) { e.preventDefault(); menu.commitRename() }
              else if (native.key === 'Escape' && !native.isComposing) { e.preventDefault(); menu.cancelRename() }
            },
          }}
          slots={{ Composer: () => null }}
        />
      )
    }
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><InlineHeaderScene /></PrototypeUiProvider></MemoryRouter>))
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => container.querySelector<HTMLButtonElement>('.hbs-chatsurface-title')!.click())
    const input = container.querySelector<HTMLInputElement>('input[aria-label="重命名会话"]')!
    await act(async () => { setter.call(input, '  新的会话标题  '); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
    expect(renameSession).not.toHaveBeenCalled()
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(renameSession).toHaveBeenCalledExactlyOnceWith('session', '新的会话标题')

    // Local & git worktree branching + empty-session fork disabled
    const makeForkMock = (id: string, extraMeta: Record<string, unknown> = {}) => vi.fn(async (_src: string, target: { title: string; metadata?: Record<string, unknown> | null }) => {
      const created = { id, title: target.title, createdAt: 2, updatedAt: 2, workspacePath: 'F:/root-a', workspaceCollectionId: 'project', messageCount: 3, metadata: { ...(target.metadata ?? {}), ...extraMeta } }
      useWorkbenchStore.setState((s) => ({ sessions: [created, ...s.sessions] }))
      return { sessionId: id, sourceSessionId: 'session', throughMessageId: 'm3', messageCount: 3, historyRevision: 1, messagePage: { messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null }, rendererHydrated: true, session: created }
    })
    const localClone = makeForkMock('branch-local')
    useWorkbenchStore.setState({ workspaces: [rootA], sessions: [{ id: 'session', title: '会话', createdAt: 1, updatedAt: 1, workspacePath: 'F:/root-a', workspaceCollectionId: 'project', messageCount: 1 }], cloneMessagesToBranch: localClone })
    await renderScene()
    await openSessionMenu()
    await clickMenu('分叉')
    expect(menuItem('在新工作树中创建聊天分支').disabled).toBe(true)
    await clickMenu('创建聊天分支')
    expect(mocked.activate).toHaveBeenCalledWith({ sessionId: 'branch-local' })

    const gitRoot = { ...rootA, isGitRepo: true }
    const ensureSessionWorktree = vi.fn().mockResolvedValue({ created: true, workspace: { id: 'wt-1', name: 'Root · branch', path: 'F:/worktrees/branch-wt', branch: 'hbs/branch-wt', isGitRepo: true, kind: 'worktree' as const, baseWorkspaceId: gitRoot.id, basePath: gitRoot.path, sessionId: 'branch-wt' } })
    vi.stubGlobal('workbench', { ensureSessionWorktree })
    useWorkbenchStore.setState({ workspaces: [gitRoot], cloneMessagesToBranch: makeForkMock('branch-wt', { preferredWorkspaceId: gitRoot.id, preferredWorkspacePath: gitRoot.path, preferredUseWorktree: true, preferredExecEnvironment: 'local' }) })
    await renderScene()
    await openSessionMenu()
    await clickMenu('分叉')
    await clickMenu('在新工作树中创建聊天分支')
    expect(ensureSessionWorktree).toHaveBeenCalledWith({ folderPath: 'F:/root-a', sessionId: 'branch-wt', workspaceId: 'root-a' })
    expect(useWorkbenchStore.getState().sessionWorktrees['branch-wt']?.path).toBe('F:/worktrees/branch-wt')

    useWorkbenchStore.setState({ sessions: [{ id: 'session', title: '空会话', createdAt: 1, updatedAt: 1, workspacePath: 'F:/root-a', workspaceCollectionId: 'project', messageCount: 0 }] })
    await renderScene()
    await openSessionMenu()
    expect(menuItem('分叉').disabled).toBe(true)
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    // Paginated Markdown export
    vi.useRealTimers()
    const loadMessagePage = vi.fn()
      .mockResolvedValueOnce({ messages: [{ id: 'm-2', role: 'assistant', content: 'NEWER_REPLY', timestamp: 2 }], hasMore: true, historyRevision: 7, firstHistorySequence: 2, lastHistorySequence: 2 })
      .mockResolvedValueOnce({ messages: [{ id: 'm-1', role: 'user', content: 'OLDER_QUESTION', timestamp: 1 }], hasMore: false, historyRevision: 7, firstHistorySequence: 1, lastHistorySequence: 1 })
    const saveConversationExport = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('workbench', { loadMessagePage, readToolResultText: vi.fn(), saveConversationExport })
    useWorkbenchStore.setState({ sessions: [{ id: 'session', title: '会话', createdAt: 1, updatedAt: 1, workspacePath: 'F:/root-a', workspaceCollectionId: 'project', messageCount: 2 }] })
    await renderScene()
    await openSessionMenu()
    await clickMenu('导出为 Markdown 文件')
    await act(async () => { await vi.dynamicImportSettled() })
    expect(saveConversationExport).toHaveBeenCalledOnce()
    const saved = saveConversationExport.mock.calls[0]![0] as { content: string; extension: string }
    expect(saved.extension).toBe('md')
    expect(saved.content).toContain('OLDER_QUESTION')
    expect(saved.content.indexOf('OLDER_QUESTION')).toBeLessThan(saved.content.indexOf('NEWER_REPLY'))
  })

  for (const kind of ['session', 'workspace'] as const) {
    it.each(['outside', 'escape', 'trigger'])(`closes sidebar ${kind} menu via %s`, async (action) => {
      await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><MenuToggleScene kind={kind} /></PrototypeUiProvider></MemoryRouter>))
      const trigger = container.querySelector<HTMLButtonElement>('[data-menu-trigger]')!
      await act(async () => trigger.click())
      expect(document.querySelector('[data-screen-label="会话菜单"]')).not.toBeNull()
      if (action === 'trigger') {
        await act(async () => trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
        await act(async () => trigger.click())
      } else {
        await act(async () => document.body.dispatchEvent(action === 'escape' ? new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) : new MouseEvent('mousedown', { bubbles: true })))
      }
      expect(document.querySelector('[data-screen-label="会话菜单"]')).toBeNull()
    })
  }
})

describe('sidebarModel organization and SessionActivityIndicator', () => {
  const preferences = (): SidebarOrganization => ({ version: 1, view: 'projects', sort: 'recent', sections: [], placements: {}, order: {}, collapsed: [] })
  const projects: ResolvedWorkspaceCollection[] = [
    { id: 'a', name: 'Alpha', explicit: true, workspaceIds: ['root-a'], roots: [{ id: 'root-a', name: 'Alpha', path: 'F:/a', branch: 'main' }], pinned: true },
    { id: 'b', name: 'Beta', explicit: true, workspaceIds: ['root-b'], roots: [{ id: 'root-b', name: 'Beta', path: 'F:/b', branch: 'main' }] },
  ]
  const allIds = (model: ReturnType<typeof buildSidebarModel>) =>
    model.sections.flatMap((sec) => sec.items.flatMap((item) => (item.kind === 'session' ? [item.row.session.id] : item.rows.map((r) => r.session.id))))

  it('filters secretary sessions, handles pinned/moved/manual branch ordering, archived views, and unreadable storage', () => {
    localStorage.clear()
    const contacts = ['secretary-chief', 'secretary-specialist', 'secretary-topic'].map((p) => session(p, 1, { metadata: { sessionProfile: p, workspaceContext: 'disabled' } }))
    expect(allIds(buildSidebarModel([session('eng'), ...contacts, session('bg', 1, { sessionKind: 'secretary' })], projects, preferences(), false))).toEqual(['eng'])

    const list = [session('pin', 1, { pinned: true, workspacePath: 'F:/a' }), session('a', 1, { workspacePath: 'f:\\a' }), session('b', 1, { workspaceCollectionId: 'b' }), session('free'), session('archived', 1, { archivedAt: 42 })]
    const model = buildSidebarModel(list, projects, preferences(), false)
    expect(model.sections[0].items.map((i) => i.key)).toEqual(['session:pin', 'project:a'])
    expect(allIds(model).sort()).toEqual(['a', 'b', 'free', 'pin'])
    expect(allIds(buildSidebarModel(list, projects, preferences(), true))).toEqual(['archived'])

    const placed = placeSidebarItem(preferences(), 'session:parent', 'project:b', [])
    const moved = buildSidebarModel([session('parent', 1, { workspacePath: 'F:/a' }), session('child', 1, { workspacePath: 'F:/a', parentSessionId: 'parent' })], projects, placed, false)
    expect(moved.projects[1].rows.map((r) => r.session.id)).toEqual(['parent', 'child'])

    const manual: SidebarOrganization = { ...preferences(), sort: 'manual', order: { recent: ['session:parent', 'session:other', 'session:branch'] } }
    const manualModel = buildSidebarModel([session('parent'), session('other'), session('branch', 1, { parentSessionId: 'parent' }), session('new-branch', 1, { parentSessionId: 'parent' })], [], manual, false)
    expect(allIds(manualModel)).toEqual(['parent', 'new-branch', 'other', 'branch'])

    for (const raw of ['{broken', '{"version":2,"privateLayout":[1,2]}']) {
      localStorage.setItem('hbs-sidebar-organization', raw)
      expect(() => updateSidebarOrganization((c) => ({ ...c, sort: 'manual' }))).toThrow()
      expect(localStorage.getItem('hbs-sidebar-organization')).toBe(raw)
    }
  })

  it('tracks live turn status, unread background completion, approvals, pending questions, and disconnects', async () => {
    const listeners = new Set<(snapshot: ChatTurnControlSnapshot) => void>()
    const requested = new Set<(event: HbsToolApprovalRequestedEvent) => void>()
    const resolved = new Set<(event: HbsToolApprovalResolvedEvent) => void>()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { onChatTurnControlChanged: (l: (s: ChatTurnControlSnapshot) => void) => { listeners.add(l); return () => { listeners.delete(l) } } })
    useWorkbenchStore.setState({ ...initialState, connectionStatus: 'connected', currentSessionId: 'main', sessions: ['main', 'side'].map((id) => session(id)) })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const response = { id: 'response', role: 'assistant' as const, content: 'working', timestamp: 1, isComplete: false }
    const emit = (active: boolean, revision = 1, extra: Partial<ChatTurnControlSnapshot> = {}) =>
      act(async () => { for (const l of listeners) l({ version: 1, sessionId: 'main', revision, active, defaultMode: 'queue', queue: [], pausedReason: null, ...extra }) })
    const status = (id: string) => container.querySelector(`[data-session="${id}"] [data-session-activity]`)?.getAttribute('data-session-activity')
    function Rows() {
      const turns = useSidebarTurnActivity()
      return <>{['main', 'side'].map((id) => <div key={id} data-session={id}><SessionActivityIndicator sessionId={id} turn={turns[id]} /></div>)}</>
    }
    const controller = createLegacyApprovalController({
      host: {
        onHbsToolApprovalRequested: (l) => { requested.add(l); return () => { requested.delete(l) } },
        onHbsToolApprovalResolved: (l) => { resolved.add(l); return () => { resolved.delete(l) } },
        respondHbsToolApproval: vi.fn(),
      },
      getActivePublicSessionId: () => 'main', isPublicSessionId: () => true, translator: (key) => key,
    })
    const release = controller.attach()
    try {
      await act(async () => root.render(<SessionConversationRuntimeProvider approval={controller}><Rows /></SessionConversationRuntimeProvider>))
      expect(status('main')).toBe('idle')
      await emit(true, 2)
      expect(status('main')).toBe('working')
      await emit(false, 1) // stale revision ignored
      expect(status('main')).toBe('working')
      await emit(true, 3, { waitingForTools: ['tool'] })
      expect(status('main')).toBe('tools')
      await emit(false, 4)

      // Background completion marks unread until viewed; user_stopped goes directly to idle
      await emit(true, 1, { sessionId: 'side' })
      await emit(false, 2, { sessionId: 'side' })
      expect(status('side')).toBe('completed')
      await act(async () => useWorkbenchStore.setState({ currentSessionId: 'side' }))
      expect(status('side')).toBe('idle')
      await act(async () => useWorkbenchStore.setState({ currentSessionId: 'main' }))

      await emit(true, 3, { sessionId: 'side' })
      await emit(false, 4, { sessionId: 'side', pausedReason: 'user_stopped' })
      expect(status('side')).toBe('idle')

      // Background approval takes precedence over running, restores working on resolution
      await emit(true, 5, { sessionId: 'side' })
      await act(async () => useWorkbenchStore.setState({ messagesBySession: { side: [response] } }))
      await act(async () => {
        for (const l of requested) l({ schemaVersion: 2, requestId: 'approval', sessionId: 'side', turnId: 't', principalKind: 'root-agent', principalId: 'root-agent:main', expiresAt: '2099-01-01T00:00:00Z', toolName: 'run_command', requestKind: 'full_access', command: 'echo hi', canonicalWorkdir: 'F:/workspace', workdirOutsideWorkspace: false, justification: 'test', activeProfileId: ':workspace', requestedProfileId: ':danger-full-access' })
      })
      expect(status('side')).toBe('waiting')
      await act(async () => { for (const l of resolved) l({ schemaVersion: 1, requestId: 'approval', sessionId: 'side', status: 'rejected', reasonCode: 'user_rejected' }) })
      expect(status('side')).toBe('working')

      // Pending question precedence + latest turn error only + disconnect cleanup
      await emit(true, 5, { sessionId: 'main' })
      await act(async () => {
        useWorkbenchStore.setState({ messages: [response] })
        useWorkbenchStore.getState().enqueuePendingUserQuestion('main', { id: 'q', source: 'clarify', questions: [{ key: 'c', title: 'C', prompt: 'C', options: [], multiSelect: false, allowOther: true }] })
      })
      expect(status('main')).toBe('waiting')
      await act(async () => useWorkbenchStore.getState().removePendingUserQuestion('main', 'q'))
      expect(status('main')).toBe('working')
      await emit(false, 6, { sessionId: 'main' })
      await act(async () => useWorkbenchStore.setState({ messages: [{ ...response, isComplete: true, meta: { turnError: { source: 'bridge', code: 'failed', message: 'failed', occurredAt: 1 } } }] }))
      expect(status('main')).toBe('error')
      await act(async () => useWorkbenchStore.setState({ connectionStatus: 'disconnected' }))
      expect(listeners.size).toBe(0)
    } finally {
      release()
      await act(async () => root.unmount())
      container.remove()
      useWorkbenchStore.setState(initialState)
      vi.unstubAllGlobals()
    }
  })
})
