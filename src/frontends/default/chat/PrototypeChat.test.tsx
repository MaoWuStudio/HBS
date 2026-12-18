// SPDX-License-Identifier: MPL-2.0
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { WorkspaceFileChangeBatch } from '@shared/workspace/workspaceFiles'
import { WORKSPACE_NOT_A_GIT_REPOSITORY, type WorkspaceGitSummary } from '@shared/workspace/workspaceGitReview'
import { buildOptimisticUserTurnMessage, resetAllPendingUserTurns, setPendingUserTurn } from '@/features/chat/composer/pendingUserTurnProjection'
import type { PrototypeComposerOptions } from '@/features/chat/composer/prototypeComposerModel'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { PrototypeChat, type PrototypeChatProps } from './PrototypeChat'

const ports = vi.hoisted(() => ({
  openFile: vi.fn(),
  openInit: vi.fn(),
  ensure: vi.fn(),
  reset: vi.fn(),
  compact: vi.fn(),
  browser: vi.fn(),
  document: vi.fn(),
  stream: vi.fn(),
  pending: false,
  useWorkspacePath: false,
  setSubmitting: (_value: boolean) => {},
}))

vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ resolvedThemePreset: 'light' }) }))
vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  const t = createTranslator('zh-CN')
  return { useI18n: () => ({ locale: 'zh-CN', t }) }
})
vi.mock('@/features/chat/composer/prototypeComposerModel', () => ({
  usePrototypeComposerModel: () => {
    const [value, setValue] = useState('')
    const [submitting, setSubmitting] = useState(false)
    ports.setSubmitting = setSubmitting
    const workspacePath = useWorkbenchStore((state) => (ports.useWorkspacePath ? state.currentWorkspace?.path ?? null : null))
    const generating = useWorkbenchStore((state) => state.messages.some((message) => message.isComplete === false))
    return { workspacePath, draft: { generating, submitting, value, setValue } }
  },
}))
vi.mock('@/features/chat/composer/PrototypeComposer', () => ({
  PrototypeComposerSurface: ({ model }: { model: { draft: { value: string; setValue: (value: string) => void } } }) => (
    <textarea aria-label="测试输入" value={model.draft.value} onInput={(event) => model.draft.setValue(event.currentTarget.value)} onChange={() => undefined} />
  ),
}))
vi.mock('@/features/chat/composer/prototypeSessionDraft', () => ({
  usePrototypeSessionDraft: () => ({ ensureSessionBeforeSend: ports.ensure, isPendingDraftSession: () => ports.pending }),
}))
vi.mock('@/features/chat/context/useWorkspaceGuideInitializer', () => ({
  useWorkspaceGuideInitializer: () => ({ openInit: ports.openInit, initializer: null }),
}))
vi.mock('../shell/WorkspaceCollections', () => ({ useWorkspaceCollections: () => ({ entries: [] }) }))
vi.mock('../workbench/WorkbenchFileActions', () => ({ useWorkbenchFileActions: () => ({ openFile: ports.openFile }) }))
vi.mock('@/features/extensions/ExtensionActions', () => ({ ExtensionActions: () => null }))
vi.mock('@/features/workbench/nativeSurfaceVisibility', () => ({ useNativeSurfaceOverlay: () => {} }))
vi.mock('../content/PrototypeMarkdown', () => ({
  PrototypeMarkdown: ({ content, workspaceRoot, sessionId }: { content: string; workspaceRoot?: string; sessionId?: string }) => (
    <p data-workspace={workspaceRoot} data-session={sessionId}>{content}</p>
  ),
}))
vi.mock('../content/PrototypeFileIcon', () => ({ PrototypeFileIcon: () => null }))
vi.mock('./PrototypeMessageStream', () => ({
  PrototypeMessageStream: (props: { generating: boolean }) => {
    ports.stream(props)
    return <div data-testid="history" data-generating={props.generating} />
  },
}))
vi.mock('@/features/chat/context/resetChatContext', () => ({ resetChatContext: ports.reset }))
vi.mock('@/features/chat/context/manualContextCompaction', () => ({
  runManualContextCompaction: ports.compact,
  describeManualContextCompactionResult: (result: { status?: string }) =>
    result?.status === 'not_viable' ? { messageKey: 'chatSlash.compactNotViable', type: 'warning' } : { messageKey: 'chatSlash.compactDone', type: 'success' },
}))
vi.mock('@/features/browser/browserWorkbenchBridge', () => ({ openPreferredBrowserLink: ports.browser }))
vi.mock('@/features/documents/documentReferenceNavigation', () => ({ openDocumentReferenceSource: ports.document }))

const noop = () => undefined
function Location() { const value = useLocation(); return <output data-location>{value.pathname}{value.search}</output> }

describe('PrototypeChat composer callbacks and session transitions', () => {
  let root: Root, container: HTMLDivElement, latest: PrototypeComposerOptions
  const receive = (options: PrototypeComposerOptions) => { latest = options }
  const render = async (props: Partial<PrototypeChatProps> = {}) => {
    await act(async () => root.render(
      <MemoryRouter initialEntries={['/chat']}>
        <PrototypeUiProvider>
          <Location />
          <PrototypeChat visible onQuickOpen={noop} onSessionMenu={noop} onWorkspaceMenu={noop} onComposerOptions={receive} {...props} />
        </PrototypeUiProvider>
      </MemoryRouter>,
    ))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {})
    ports.useWorkspacePath = false
    ports.openFile = vi.fn(); ports.openInit = vi.fn(); ports.ensure = vi.fn().mockResolvedValue('created')
    ports.pending = false
    ports.reset.mockReset().mockResolvedValue({ ok: true })
    ports.compact.mockReset().mockResolvedValue({ status: 'compacted' })
    ports.browser.mockReset().mockResolvedValue(undefined)
    ports.document.mockReset()
    ports.stream.mockClear()
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'first', messages: [{ id: 'user', role: 'user', content: 'saved history', timestamp: 1 }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { resetAllPendingUserTurns(); await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  it('delivers current session and service callbacks after the surrounding shell changes', async () => {
    const firstQuick = vi.fn(), nextQuick = vi.fn()
    await render({ onQuickOpen: firstQuick })
    const firstFile = ports.openFile, firstInit = ports.openInit
    await act(async () => latest.onCommand('files'))
    expect(firstQuick).toHaveBeenCalledWith('files')
    ports.openFile = vi.fn(); ports.openInit = vi.fn()
    await act(async () => useWorkbenchStore.setState({ currentSessionId: 'second' }))
    await render({ onQuickOpen: nextQuick })
    const source = { workspacePath: 'F:/project', relativePath: 'notes.md', startLine: 7 }
    await act(async () => {
      await latest.onCommand('files'); await latest.onCommand('resume'); await latest.onCommand('init')
      await latest.onCommand('clear'); await latest.onCommand('compact'); latest.onOpenSource(source)
    })
    expect(nextQuick.mock.calls).toEqual([['files'], ['sessions']])
    expect(ports.openInit).toHaveBeenCalledOnce(); expect(firstInit).not.toHaveBeenCalled()
    expect(ports.openFile).toHaveBeenCalledWith(source); expect(firstFile).not.toHaveBeenCalled()
    expect(ports.reset).toHaveBeenCalledWith('second'); expect(ports.compact).toHaveBeenCalledWith('second')
    expect(useWorkbenchStore.getState().toasts).toHaveLength(0)
    ports.compact.mockResolvedValueOnce({ status: 'not_viable' })
    await act(async () => { await latest.onCommand('compact') })
    expect(useWorkbenchStore.getState().toasts).toHaveLength(1)
    expect(latest.sessionId).toBe('second')
  })

  it('keeps source routing, errors, navigation, workspace menu and preview context available', async () => {
    await render()
    const doc = { workspacePath: 'F:/project', relativePath: 'report.docx', document: { workspaceId: 'ws', documentId: 'doc', referenceId: 'ref' } }
    ports.browser.mockRejectedValueOnce(new Error('browser unavailable'))
    await act(async () => {
      latest.onOpenSource(doc)
      latest.onOpenSource({ kind: 'web', url: 'https://example.test/page' })
    })
    expect(ports.document).toHaveBeenCalledWith(doc)
    expect(ports.browser).toHaveBeenCalledWith({ url: 'https://example.test/page' })
    expect(useWorkbenchStore.getState().toasts.at(-1)).toMatchObject({ message: 'Error: browser unavailable', type: 'error' })
    const sharedOptions = latest
    await act(async () => latest.onOpenPermissions())
    expect(container.querySelector('[data-location]')?.textContent).toBe('/settings?section=conversation')
    await render({ visible: false })
    expect(latest).toBe(sharedOptions)
    await act(async () => latest.onCommand('context'))
    expect(useWorkbenchStore.getState().ledgerDialog.open).toBe(true)
    expect(container.querySelector('[data-location]')?.textContent).toBe('/')
    await render({ visible: true })
    await act(async () => useWorkbenchStore.getState().closeLedgerDialog())
    await act(async () => latest.onOpenLedger())
    expect(useWorkbenchStore.getState().ledgerDialog.open).toBe(true)
    await act(async () => latest.onCommand('workspace'))
    expect(globalThis.document.querySelector('input')).not.toBeNull()
    const html = renderToStaticMarkup(latest.renderPreview!('完整预览', 'F:/other', 'side-session'))
    expect(html).toContain('data-workspace="F:/other"'); expect(html).toContain('data-session="side-session"'); expect(html).toContain('完整预览')
  })

  it('preserves optional session creation and provisional preparation through transitions', async () => {
    await render()
    expect(latest.ensureSessionBeforeSend).toBeUndefined(); expect(latest.prepareSessionBeforeSend).toBeUndefined()
    await act(async () => useWorkbenchStore.setState({ currentSessionId: null, messages: [] }))
    expect(latest.ensureSessionBeforeSend).toBe(ports.ensure); expect(latest.prepareSessionBeforeSend).toBeUndefined()
    ports.pending = true
    await act(async () => useWorkbenchStore.setState({ currentSessionId: 'provisional' }))
    expect(latest.ensureSessionBeforeSend).toBeUndefined(); expect(latest.prepareSessionBeforeSend).toBe(ports.ensure)
    const input = { content: 'next draft', now: 1, onSessionReady: vi.fn() }
    await act(async () => expect(await latest.prepareSessionBeforeSend!(input)).toBe('created'))
    expect(ports.ensure).toHaveBeenCalledWith(input)
    ports.pending = false
    await act(async () => useWorkbenchStore.setState({ messages: [{ id: 'accepted', role: 'user', content: 'next draft', timestamp: 1 }] }))
    expect(latest.prepareSessionBeforeSend).toBeUndefined()
  })

  it('opens a slash command app through the installed package route or its workbench surface', async () => {
    const extension: InstalledExtension = {
      id: 'install-a', packageId: 'my-kit', name: 'Kit', version: '1', source: 'local', installedAt: '', enabled: true,
      contributes: { actions: [], themes: [], settings: [], apps: [{ id: 'notes', title: 'Notes', entry: 'notes.html', placement: 'page' }, { id: 'timer', title: 'Timer', entry: 'timer.html', placement: 'surface' }] },
      settings: {}, bundledCapabilities: { mcp: false, skills: false },
    }
    await render()
    await act(async () => latest.onOpenExtensionApp!(extension, 'notes'))
    expect(container.querySelector('[data-location]')?.textContent).toBe('/apps/install-a/notes')
    await act(async () => latest.onOpenExtensionApp!(extension, 'unregistered'))
    expect(container.querySelector('[data-location]')?.textContent).toBe('/apps/install-a/notes')
    await act(async () => latest.onOpenExtensionApp!(extension, 'timer'))
    expect(container.querySelector('[data-location]')?.textContent).toBe('/')
    expect(Object.values(useWorkbenchStore.getState().workbenchPanel.extensionViews ?? {})).toEqual([expect.objectContaining({ extensionId: 'install-a', appId: 'timer' })])
  })

  it('transitions immediately from the blank welcome state to the active conversation surface when an optimistic first turn is projected', async () => {
    useWorkbenchStore.setState({ ...initialState, currentSessionId: null, messages: [] })
    await render()
    expect(container.textContent).toContain('开始一段新的工作')
    expect(container.querySelector('[data-screen-label="状态C 正在执行"]')).toBeNull()
    await act(async () => {
      setPendingUserTurn('main', {
        scope: 'main', sessionId: null, createdAt: 10,
        message: buildOptimisticUserTurnMessage({ messageId: 'first-turn-1', displayContent: '你好', timestamp: 10, quotes: [], attachments: [] }),
      })
    })
    expect(container.textContent).not.toContain('开始一段新的工作')
    expect(container.querySelector('[data-screen-label="状态C 正在执行"]')).not.toBeNull()
  })
})

describe('PrototypeChat Git environment context', () => {
  const workspace: Workspace = { id: 'workspace-default-local', name: 'Default Workspace', path: 'F:/workspaces/default', branch: 'main' }
  const other: Workspace = { id: 'other', name: 'Other workspace', path: 'F:/workspaces/other', branch: 'main' }
  const summaryRead = vi.fn(), openGit = vi.fn(), openWorkspace = vi.fn()
  const listeners = new Set<(batch: WorkspaceFileChangeBatch) => void>()
  let root: Root, container: HTMLDivElement

  const summary = (branch: string | null, paths: string[] = [], workspacePath = workspace.path): WorkspaceGitSummary => ({
    workspacePath, repositoryPath: workspacePath, branch,
    files: paths.map((path) => ({ path, status: 'modified', indexStatus: ' ', worktreeStatus: 'M' })),
  })
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim() === label)
  const gitButton = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
  function expectGit(branch: string, status: string) {
    const entry = gitButton()
    expect(entry?.getAttribute('aria-label')).toBe(`Git · ${branch} · ${status}`)
    expect(entry?.textContent).toContain(branch)
    expect(entry?.textContent).toContain(status)
    return entry!
  }
  const mount = async () => {
    await act(async () => root.render(
      <MemoryRouter>
        <PrototypeUiProvider>
          <PrototypeChat visible onQuickOpen={noop} onSessionMenu={noop} onWorkspaceMenu={openWorkspace} onComposerOptions={noop} onOpenGit={openGit} />
          <Location />
        </PrototypeUiProvider>
      </MemoryRouter>,
    ))
  }
  const focus = async () => { await act(async () => window.dispatchEvent(new Event('focus'))) }
  const keyboardFocus = async (el: HTMLElement) => {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      el.focus()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    ports.useWorkspacePath = true; ports.pending = false
    summaryRead.mockReset(); openGit.mockReset(); openWorkspace.mockReset(); listeners.clear()
    vi.stubGlobal('workbench', {
      getWorkspaceGitSummary: summaryRead,
      watchWorkspaceFiles: vi.fn().mockResolvedValue(undefined), unwatchWorkspaceFiles: vi.fn().mockResolvedValue(undefined),
      onWorkspaceFileChanged: (listener: (batch: WorkspaceFileChangeBatch) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    })
    useWorkbenchStore.setState({ ...initialState, currentWorkspace: workspace, workspaces: [workspace, other], currentSessionId: 'session', sessions: [], messages: [{ id: 'message', role: 'user', content: 'Hello', timestamp: 1 }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  it('retains the default workspace and local environment without displaying a stored main for a plain folder', async () => {
    let reject!: (error: Error) => void
    summaryRead.mockImplementationOnce(() => new Promise((_, failure) => { reject = failure }))
    await mount()
    expect(button('Default Workspace')).toBeDefined(); expect(button('本地')).toBeDefined(); expect(gitButton()).toBeNull()
    await act(async () => reject(new Error(WORKSPACE_NOT_A_GIT_REPOSITORY)))
    expect(gitButton()).toBeNull()
    await act(async () => button('Default Workspace')!.click())
    expect(openWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id: workspace.id, name: workspace.name, path: workspace.path }), expect.anything(), undefined)
    summaryRead.mockResolvedValue(summary('new-repository'))
    await focus()
    expectGit('new-repository', '干净')
  })

  it('shows observed branches/changes/detached HEAD, refreshes on focus and branch switch, and discards stale or failed reads', async () => {
    summaryRead.mockResolvedValue(summary('feature/current', ['one.txt', 'two.txt']))
    await mount()
    const entry = expectGit('feature/current', '2 处修改')
    let openedAnchor: HTMLElement | null = null
    openGit.mockImplementation((event) => { openedAnchor = event.currentTarget })
    expect([...container.querySelectorAll('button[aria-haspopup="dialog"]')]).toHaveLength(1)
    expect(button('2 处修改')).toBeUndefined()
    await act(async () => entry.click())
    expect(openGit).toHaveBeenCalledOnce()
    expect(openedAnchor).toBe(entry)

    summaryRead.mockResolvedValue(summary(null))
    await focus()
    expectGit('分离 HEAD', '干净')

    summaryRead.mockResolvedValueOnce(summary('feature/verified'))
    const switched = { ...workspace, branch: 'feature/announced' }
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: switched, workspaces: [switched, other] }))
    expectGit('feature/verified', '干净')

    // Late repository result from previous workspace must not leak onto plain workspace
    let resolveLate!: (value: WorkspaceGitSummary) => void
    summaryRead.mockImplementationOnce(() => new Promise((done) => { resolveLate = done })).mockRejectedValueOnce(new Error(WORKSPACE_NOT_A_GIT_REPOSITORY))
    await focus()
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: other }))
    await act(async () => resolveLate(summary('feature/old', ['old.txt'])))
    expect(button('Other workspace')).toBeDefined(); expect(gitButton()).toBeNull()

    // Read failure hides unconfirmed Git entry without removing workspace
    summaryRead.mockResolvedValueOnce(summary('feature/current', ['changed.txt'])).mockRejectedValueOnce(new Error('Git read failed'))
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: workspace }))
    expectGit('feature/current', '1 处修改')
    await focus()
    expect(gitButton()).toBeNull(); expect(button('Default Workspace')).toBeDefined()
  })

  it('orders workspace/host/Git controls, exposes accessible tooltips, keeps worktrees separate from runtime, and formats empty chat state', async () => {
    const branch = 'codex/a-long-branch-name-for-the-current-workspace-and-reader-changes'
    const namedWorkspace = { ...workspace, name: '鸿宝书桌面端工作区的完整名称' }
    useWorkbenchStore.setState({ currentWorkspace: namedWorkspace, workspaces: [namedWorkspace, other] })
    summaryRead.mockResolvedValue(summary(branch, ['one.txt']))
    await mount()
    const entry = expectGit(branch, '1 处修改')
    const workspaceButton = button(namedWorkspace.name)!, hostButton = button('本地')!
    const controls = [...container.querySelectorAll('button')]
    expect(controls.indexOf(hostButton)).toBe(controls.indexOf(workspaceButton) + 1)
    expect(controls.indexOf(entry)).toBe(controls.indexOf(hostButton) + 1)

    await keyboardFocus(workspaceButton)
    const workspaceTooltip = document.getElementById(workspaceButton.getAttribute('aria-describedby') ?? '')
    expect(workspaceTooltip?.textContent).toContain(namedWorkspace.name)
    expect(workspaceTooltip?.textContent).toContain(namedWorkspace.path)

    await keyboardFocus(entry)
    expect(document.activeElement).toBe(entry)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(branch)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('1 处修改')
    await act(async () => entry.querySelector<HTMLSpanElement>('span:last-child span:last-child')!.click())
    expect(openGit).toHaveBeenCalledOnce()

    // Worktree button vs runtime menu
    openGit.mockClear()
    const worktree: Workspace = { ...workspace, id: 'worktree', kind: 'worktree', sessionId: 'session' }
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: worktree, workspaces: [worktree] }))
    summaryRead.mockResolvedValue(summary('feature/worktree'))
    await focus()
    const worktreeButton = button('工作树')!
    expect(worktreeButton.getAttribute('aria-label')).toBe('工作树')
    await keyboardFocus(worktreeButton)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('工作树')
    await keyboardFocus(hostButton)
    expect(document.getElementById(hostButton.getAttribute('aria-describedby') ?? '')?.textContent).toContain('本机运行时')
    await act(async () => { hostButton.click(); await import('../templates/RunLocationMenuTemplate') })
    const environment = document.querySelector('[data-screen-label="运行位置菜单"]')
    expect(environment?.textContent).toContain('本机运行时')
    expect(environment?.textContent).toContain('云端沙箱')
    expect(environment?.textContent).not.toContain('工作树')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    await act(async () => worktreeButton.click())
    expect(container.querySelector('[data-location]')?.textContent).toBe('/settings?section=worktrees')
    expect(openGit).not.toHaveBeenCalled()

    // Empty chat state notice & workspace on separate lines
    await act(async () => useWorkbenchStore.setState({ currentWorkspace: workspace, workspaces: [workspace], currentSessionId: null, messages: [] }))
    const emptyState = container.querySelector('[data-screen-label="状态A 空白会话"]')
    const lines = [...(emptyState?.querySelectorAll(':scope > div:last-child > div > div') ?? [])].map((node) => node.textContent?.trim())
    expect(lines).toEqual(['会话与文件保存在本地', '当前工作区：Default Workspace'])
  })
})

describe('PrototypeChat update isolation', () => {
  let root: Root, container: HTMLDivElement

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', {})
    ports.useWorkspacePath = false; ports.pending = false
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'session', messages: [{ id: 'user', role: 'user', content: '已有历史', timestamp: 1 }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><PrototypeChat visible onQuickOpen={noop} onSessionMenu={noop} onWorkspaceMenu={noop} onComposerOptions={noop} /></PrototypeUiProvider></MemoryRouter>))
    ports.stream.mockClear()
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialState); vi.unstubAllGlobals() })

  it('keeps draft, IME composition, and split-pane resize isolated from re-rendering the message stream while tracking generation state', async () => {
    const input = container.querySelector('textarea')!
    input.focus()
    await act(async () => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    for (const value of ['ni', '你好']) {
      await act(async () => { input.value = value; input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true })) })
    }
    await act(async () => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' })))
    expect(input.value).toBe('你好')
    expect(container.querySelector('textarea')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(ports.stream).not.toHaveBeenCalled()

    for (const dockWidth of [520, 560, 610, 640]) {
      await act(async () => useWorkbenchStore.getState().setWorkbenchPanelDockWidth(dockWidth))
    }
    expect(ports.stream).not.toHaveBeenCalled()

    await act(async () => useWorkbenchStore.setState((state) => ({ messages: [...state.messages, { id: 'reply', role: 'assistant', content: '开始', timestamp: 2, isComplete: false }] })))
    expect(container.querySelector('[data-testid="history"]')?.getAttribute('data-generating')).toBe('true')
    await act(async () => useWorkbenchStore.setState((state) => ({ messages: state.messages.map((message) => ({ ...message, isComplete: true })) })))
    expect(container.querySelector('[data-testid="history"]')?.getAttribute('data-generating')).toBe('false')
  })

  it('keeps the empty chat and editor in place until the first message is admitted', async () => {
    await act(async () => useWorkbenchStore.setState({ messages: [] }))
    const emptyChat = container.querySelector('[data-screen-label="状态A 空白会话"]')
    expect(emptyChat).not.toBeNull()
    const input = container.querySelector('textarea')!
    input.focus()
    await act(async () => { input.value = 'Original draft'; input.dispatchEvent(new InputEvent('input', { bubbles: true })) })
    await act(async () => ports.setSubmitting(true))
    expect(container.querySelector('[data-screen-label="状态A 空白会话"]')).toBe(emptyChat)
    expect(container.querySelector('.hbs-conversation-messages')).toBeNull()
    expect(container.querySelector('textarea')).toBe(input)
    expect(document.activeElement).toBe(input)
    await act(async () => { input.value = 'New text while sending'; input.dispatchEvent(new InputEvent('input', { bubbles: true })) })
    await act(async () => ports.setSubmitting(false))
    expect(container.querySelector('[data-screen-label="状态A 空白会话"]')).toBe(emptyChat)
    expect(input.value).toBe('New text while sending')
    await act(async () => {
      ports.setSubmitting(true)
      useWorkbenchStore.setState({ messages: [{ id: 'accepted', role: 'user', content: 'Original draft', timestamp: 1, isComplete: true }] })
    })
    expect(container.querySelector('[data-screen-label="状态A 空白会话"]')).toBeNull()
    expect(container.querySelector('[data-testid="history"]')).not.toBeNull()
    expect(container.querySelector('textarea')).toBe(input)
  })
})
