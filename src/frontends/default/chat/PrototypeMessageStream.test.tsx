// SPDX-License-Identifier: MPL-2.0
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Link, MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { ChatTurnControlRequest, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import type { SessionHistoryRewindMarker } from '@shared/chat/chatHistoryRewind'
import { ARTIFACT_DELIVERY_RESULT_TYPE } from '@shared/chat/chatArtifactDelivery'
import { CHAT_CONTEXT_RESET_METADATA_KEY } from '@shared/chat/chatContextReset'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { projectWebSource } from '@shared/runtime/readback/webSources'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import { createConversationContext } from '@/features/chat/context/conversationContext'
import { beginManualContextCompactionActivity, finishManualContextCompactionActivity } from '@/features/chat/context/manualContextCompactionActivity'
import { receiveComposerInsertions, type ComposerInsertion } from '@/features/chat/composer/composerInsertion'
import { adoptPendingUserTurnSession, buildOptimisticUserTurnMessage, readPendingUserTurn, resetAllPendingUserTurns, setPendingUserTurn } from '@/features/chat/composer/pendingUserTurnProjection'
import { registerChatMessageEditComposer, writeChatMessageEdit } from '@/features/chat/history/chatMessageEditing'
import { resetSessionViewMemoryForTests } from '@/features/chat/history/sessionViewMemory'
import { cancelSideSessionInheritance } from '@/features/chat/history/sideSessionInheritance'
import { resetAllPendingRetries } from '@/features/chat/turn-control/pendingRetryProjection'
import { rehypeMarkdownSection } from '@/features/content/markdownSections'
import { updateChatNavigationRailPreferences } from '@/features/content/navigationRailPreferences'
import { initialState, useWorkbenchStore } from '@/store'
import { PrototypeUiProvider } from '../shell/PrototypeUi'
import { ChatSurfaceTemplate } from '../templates/ChatSurfaceTemplate'
import { WorkbenchFileActionsProvider } from '../workbench/WorkbenchFileActions'
import { PrototypeMessageStream } from './PrototypeMessageStream'
import type { RunStatusTasks } from './PrototypeRunStatus'

const mocks = vi.hoisted(() => ({ openWeb: vi.fn(), archive: vi.fn(), undo: vi.fn(), rewind: vi.fn(), continueChat: vi.fn(), markdownRender: vi.fn(), markdownSectionRender: vi.fn(), replyTimelineBuild: vi.fn() }))
vi.mock('@/features/chat/activity/chatReplyTimeline', async (original) => {
  const actual = await original<typeof import('@/features/chat/activity/chatReplyTimeline')>()
  return {
    ...actual,
    createReplyTimelineProjector: () => {
      const project = actual.createReplyTimelineProjector()
      return (...args: Parameters<typeof project>) => {
        mocks.replyTimelineBuild(args[0].map((m) => m.id))
        return project(...args)
      }
    },
  }
})
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>()
  const Markdown = actual.default
  return {
    ...actual,
    default: (props: import('react').ComponentProps<typeof Markdown>) => {
      const section = props.rehypePlugins?.some((p) => Array.isArray(p) && p[0] === rehypeMarkdownSection)
      if (section) mocks.markdownSectionRender(props.children)
      else mocks.markdownRender(props.children)
      return <Markdown {...props} />
    },
  }
})
const locale = vi.hoisted(() => {
  let value: 'zh-CN' | 'en-US' = 'zh-CN'
  const listeners = new Set<() => void>()
  return {
    get value() { return value },
    set value(next: typeof value) { value = next; for (const notify of listeners) notify() },
    subscribe: (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify) } },
  }
})
vi.mock('@/features/browser/browserWorkbenchBridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/browser/browserWorkbenchBridge')>(),
  openBrowserWorkbench: mocks.openWeb,
  openPreferredBrowserLink: mocks.openWeb,
}))
vi.mock('@/i18n/I18nProvider', async () => {
  const { createTranslator } = await import('@shared/i18n/core')
  const { useSyncExternalStore } = await import('react')
  return { useI18n: () => { const value = useSyncExternalStore(locale.subscribe, () => locale.value); return { locale: value, t: createTranslator(value) } } }
})
vi.mock('@/theme/ThemeProvider', () => ({ useTheme: () => ({ resolvedThemePreset: 'light' }), useThemeOptional: () => undefined }))
vi.mock('@/components/brand/ProductActivityLogo', () => ({ ProductActivityLogo: ({ active }: { active: boolean }) => <span data-activity-logo={active} /> }))

const initialActions = { undoSessionHistoryRewind: useWorkbenchStore.getState().undoSessionHistoryRewind, beginSessionHistoryRewind: useWorkbenchStore.getState().beginSessionHistoryRewind, addSession: useWorkbenchStore.getState().addSession }
const question = (index: number): ChatMessage => ({ id: `u-${index}`, role: 'user', content: `Question ${index}`, timestamp: index * 2 + 1 })
const answer = (index: number): ChatMessage => ({ id: `a-${index}`, role: 'assistant', content: `Answer ${index}`, timestamp: index * 2 + 2, isComplete: true })
const rect = (left: number, top: number, width: number, height: number): DOMRect => ({ left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) })
function SessionRoute() { return <span data-session-route={useLocation().state?.hbsSessionId} /> }

describe('PrototypeMessageStream core conversation & UI flows', () => {
  let container: HTMLDivElement, root: Root, width: number

  beforeEach(() => {
    locale.value = 'zh-CN'
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
    window.localStorage.clear(); width = 800
    Object.values(mocks).forEach((m) => m.mockReset())
    mocks.openWeb.mockResolvedValue({})
    mocks.undo.mockResolvedValue({ ok: false, error: { code: 'busy', message: 'Wait for the running turn' } })
    mocks.rewind.mockResolvedValue({ ok: false, error: { code: 'busy', message: 'Wait for the running turn' } })
    vi.stubGlobal('workbench', { loadSessionHistoryRewindArchivePage: mocks.archive, readWorkspaceFile: vi.fn(), continueChat: mocks.continueChat })
    const workspace = { id: 'original', name: 'Original', path: 'F:/original', branch: 'main' }
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', sessions: [{ id: 'main', title: 'Main', createdAt: 1, updatedAt: 1, messageCount: 4 }, { id: 'side', title: 'Side', createdAt: 1, updatedAt: 1, messageCount: 4 }], currentWorkspace: { ...workspace, id: 'other', path: 'F:/other' }, workspaces: [workspace], undoSessionHistoryRewind: mocks.undo, beginSessionHistoryRewind: mocks.rewind })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? width : 40 })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 360 : 120 })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-hbs-msgscroll') ? 16000 : this.closest('[data-screen-label="消息节点"]') ? 1040 : 120 })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-hbs-msgscroll')) return rect(0, 20, width, 360)
      const scroll = this.closest<HTMLElement>('[data-hbs-msgscroll]')
      return rect(40, 40 + (Number(this.dataset.messageId?.split('-')[1]) || 0) * 200 - (scroll?.scrollTop ?? 0), width - 80, 120)
    })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { resetAllPendingUserTurns(); resetAllPendingRetries(); resetSessionViewMemoryForTests(); await act(async () => root.unmount()); container.remove(); useWorkbenchStore.setState(initialActions); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const render = async (node: ReactNode) => { await act(async () => root.render(<MemoryRouter><PrototypeUiProvider><WorkbenchFileActionsProvider>{node}</WorkbenchFileActionsProvider></PrototypeUiProvider></MemoryRouter>)); await act(async () => vi.dynamicImportSettled()) }
  const click = async (element: Element | null) => { expect(element).not.toBeNull(); await act(async () => (element as HTMLElement).click()); await act(async () => vi.dynamicImportSettled()) }
  const column = (id: string, messages: readonly ChatMessage[], compact = false) => <div data-hbs-msgscroll={id}><div><PrototypeMessageStream sessionId={id} messages={messages} compact={compact} /></div></div>

  it('reveals quick-open matches and quotes exact chart observations in main and side replies', async () => {
    const messages = [question(1), answer(1), question(2), answer(2)]
    useWorkbenchStore.setState({ messages, messagesBySession: { main: messages }, messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'u-1' } } })
    await act(async () => root.render(
      <MemoryRouter initialEntries={[{ pathname: '/', state: { hbsSessionId: 'main', hbsMessageId: 'a-1' } }]}>
        <PrototypeUiProvider><WorkbenchFileActionsProvider><div data-hbs-msgscroll="main"><div><PrototypeMessageStream sessionId="main" /></div></div></WorkbenchFileActionsProvider></PrototypeUiProvider>
      </MemoryRouter>,
    ))
    await act(async () => vi.dynamicImportSettled())
    await vi.waitFor(() => expect(container.querySelector('[data-message-id="a-1"]')?.getAttribute('data-hbs-flash')).toBe('1'))

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null)
    const chartContent = ['```chart', JSON.stringify({ type: 'line', title: '水位', unit: 'cm', xUnit: 'min', x: [0, 1, 9], series: [{ name: 'A', values: [1, -1.2345, null] }] }), '```'].join('\n')
    for (const scope of ['main', 'side'] as const) {
      const items: ComposerInsertion[] = []
      const close = receiveComposerInsertions((item) => items.push(item), { scope, sessionId: scope })
      try {
        await render(<div data-hbs-msgscroll={scope}><div><PrototypeMessageStream sessionId={scope} compact={scope === 'side'} composerScope={scope} messages={[question(1), { ...answer(1), content: chartContent }]} /></div></div>)
        await click(container.querySelector('.hbs-chart-view button[aria-label="数据"]'))
        await click(container.querySelector('.hbs-chart-view tbody tr:nth-child(2) button'))
        await click(container.querySelector('.hbs-chart-view .hbs-chart-reading button'))
        expect(items).toEqual([{ kind: 'quote', quote: { sourceRole: 'assistant', scope: 'selection', sourceMessageId: 'a-1', text: '水位 · A · 1 min = -1.2345 cm' } }])
        expect(container.querySelector('.hbs-chart-table')?.textContent).toContain('—')
      } finally { close() }
    }
  })

  it.each([
    { scenario: 'opens the saved branch in the main chat', scope: 'main', leave: false },
    { scenario: 'opens the saved branch in the side chat', scope: 'side', leave: false },
    { scenario: 'keeps a later session selection while the branch saves', scope: 'main', leave: true },
  ] as const)('$scenario', async ({ scope, leave }) => {
    const sourceMessages = [question(0), answer(0), question(1), answer(1)]
    const messagePage = { messages: sourceMessages.slice(0, 2), hasMore: false, historyRevision: 1, firstHistorySequence: 1, lastHistorySequence: 2 }
    const session = { id: 'branch', title: 'Branch', createdAt: 2, updatedAt: 2, messageCount: 2, parentSessionId: scope }
    const branch = { session, sessionId: session.id, sourceSessionId: scope, throughMessageId: 'a-0', messageCount: 2, historyRevision: 1, messagePage }
    let resolveBranch!: (result: typeof branch) => void
    const createSessionBranchThrough = vi.fn().mockReturnValue(new Promise<typeof branch>((r) => { resolveBranch = r }))
    vi.stubGlobal('workbench', { ...window.workbench, createSessionBranchThrough, loadMessagePage: vi.fn().mockResolvedValue(messagePage) })
    useWorkbenchStore.setState({ messages: sourceMessages, messagesBySession: { [scope]: sourceMessages } })
    if (scope === 'side') useWorkbenchStore.getState().setWorkbenchPanelSession('side')
    function ActiveStream() {
      const sessionId = useWorkbenchStore((s) => scope === 'main' ? s.currentSessionId : s.workbenchPanel.sessionId)
      const messages = useWorkbenchStore((s) => sessionId ? s.messagesBySession[sessionId] : undefined)
      return <><SessionRoute /><PrototypeMessageStream sessionId={sessionId} messages={messages} composerScope={scope} /></>
    }
    await render(<ActiveStream />)
    await click(container.querySelector('[aria-label="从这里分叉出新会话"]'))
    if (leave) await act(async () => useWorkbenchStore.setState({ currentSessionId: 'side' }))
    await act(async () => resolveBranch(branch))
    expect(createSessionBranchThrough).toHaveBeenCalledWith(expect.objectContaining({ sourceSessionId: scope, throughMessageId: 'a-0' }))
    const state = useWorkbenchStore.getState()
    expect(state.messagesBySession[scope]).toEqual(sourceMessages)
    expect(state.messagesBySession.branch).toEqual(messagePage.messages)
    if (leave) { expect(state.currentSessionId).toBe('side'); expect(container.querySelector('[data-session-route="branch"]')).toBeNull(); return }
    expect(state.currentSessionId).toBe(scope === 'main' ? 'branch' : 'main')
    expect(state.workbenchPanel.sessionId).toBe(scope === 'side' ? 'branch' : null)
    expect(container.querySelector('[data-hbs-live-conversation="branch"]')).not.toBeNull()
    expect(container.textContent).toContain('Answer 0'); expect(container.textContent).not.toContain('Answer 1')
  })

  it('keeps parked user and assistant Markdown intact across page changes and preserves link navigation', async () => {
    const messages = [
      { ...question(0), content: 'Question [link](https://example.com/question)' },
      { ...answer(0), content: 'Answer [link](https://example.com/answer)' },
    ]
    function ChatRoute() {
      const { pathname } = useLocation()
      return <>
        <Link to="/settings">Settings</Link><Link to="/agent">Agent</Link><Link to="/">Chat</Link>
        <div data-hbs-msgscroll="main" data-route={pathname} hidden={pathname !== '/'}>
          <PrototypeMessageStream sessionId="main" messages={messages} visible={pathname === '/'} />
        </div>
      </>
    }
    await render(<ChatRoute />)
    const userLink = container.querySelector('a[href="https://example.com/question"]')
    const replyLink = container.querySelector('a[href="https://example.com/answer"]')
    expect(userLink).not.toBeNull()
    expect(replyLink).not.toBeNull()
    mocks.markdownRender.mockClear(); mocks.markdownSectionRender.mockClear()
    await click(container.querySelector('a[href="/settings"]'))
    expect(container.querySelector('[data-route="/settings"][hidden]')).not.toBeNull()
    mocks.replyTimelineBuild.mockClear()
    await click(container.querySelector('a[href="/agent"]'))
    expect(container.querySelector('[data-route="/agent"][hidden]')).not.toBeNull()
    expect(mocks.replyTimelineBuild).not.toHaveBeenCalled()
    await click(container.querySelector('a[href="/"]'))
    expect(container.querySelector('[data-route="/"]:not([hidden])')).not.toBeNull()
    expect(mocks.markdownRender).not.toHaveBeenCalled()
    expect(mocks.markdownSectionRender).not.toHaveBeenCalled()
    expect(container.querySelector('a[href="https://example.com/question"]')).toBe(userLink)
    expect(container.querySelector('a[href="https://example.com/answer"]')).toBe(replyLink)
    await click(userLink)
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://example.com/question', sessionId: 'main' })
    await click(replyLink)
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://example.com/answer', sessionId: 'main' })
  })

  it('skips re-parsing settled Markdown and defers hidden session and readOnly updates without losing disclosures', async () => {
    const history = Array.from({ length: 20 }, (_, i) => [question(i), { ...answer(i), content: `## Retained ${i}\n\n- saved result` }]).flat()
    const active = { ...answer(20), isComplete: false, content: 'Live output' }
    await render(column('main', [...history, question(20), active]))
    mocks.markdownRender.mockClear(); mocks.markdownSectionRender.mockClear(); mocks.replyTimelineBuild.mockClear()
    await render(column('main', [...history, question(20), { ...active, content: 'Live output continued' }]))
    expect(container.textContent).toContain('Retained 0'); expect(container.textContent).toContain('Live output continued')
    expect(mocks.markdownRender.mock.calls.map(([c]) => c)).toEqual(['Live output continued'])
    expect(mocks.markdownSectionRender).not.toHaveBeenCalled()
    expect(mocks.replyTimelineBuild.mock.calls).toEqual([[['a-20']]])

    // Parks hidden store-backed session and catches up on reveal
    const messages = [question(0), { ...answer(0), content: 'Visible side answer', isComplete: false }]
    useWorkbenchStore.setState({ messagesBySession: { side: messages }, messageHistoryBySession: { side: { hasMore: false, loading: false, oldestMessageId: 'u-0' } } })
    const view = (visible: boolean, sessionId = 'side') => <div data-hbs-msgscroll="side"><PrototypeMessageStream sessionId={sessionId} visible={visible} compact /></div>
    await render(view(true))
    const firstRow = container.querySelector('[data-message-id="u-0"]')
    await render(view(false))
    mocks.replyTimelineBuild.mockClear(); mocks.markdownRender.mockClear()
    for (let i = 1; i <= 8; i++) await act(async () => useWorkbenchStore.setState({ messagesBySession: { side: [messages[0], { ...messages[1], content: `Hidden update ${i}` }] } }))
    expect(mocks.replyTimelineBuild).not.toHaveBeenCalled(); expect(mocks.markdownRender).not.toHaveBeenCalled()
    await render(view(true))
    expect(container.textContent).toContain('Hidden update 8'); expect(container.querySelector('[data-message-id="u-0"]')).toBe(firstRow)

    // Defers hidden readOnly transcript updates while preserving expanded thinking
    const reply: ChatMessage = { ...answer(1), content: 'Initial supplied', thinking: 'Retained thought', isComplete: false }
    const readOnlyView = (visible: boolean, content: string) => <div data-hbs-msgscroll="side"><PrototypeMessageStream sessionId="side" messages={[question(1), { ...reply, content }]} visible={visible} readOnly /></div>
    await render(readOnlyView(true, reply.content))
    await click(container.querySelector('button.hbs-thinking-1'))
    expect(container.textContent).toContain('Retained thought')
    await render(readOnlyView(false, reply.content))
    mocks.replyTimelineBuild.mockClear(); mocks.markdownRender.mockClear()
    await render(readOnlyView(false, 'Final supplied'))
    expect(mocks.replyTimelineBuild).not.toHaveBeenCalled()
    await render(readOnlyView(true, 'Final supplied'))
    expect(container.textContent).toContain('Final supplied'); expect(container.textContent).toContain('Retained thought')
  })

  it('anchors finished and active goal records accurately and keeps unloaded history off detached pages', async () => {
    const activeGoal: NonNullable<ChatTurnControlSnapshot['goal']> = { id: 'active-goal', sessionId: 'main', sourceMessageId: 'u-0', anchorMessageId: 'a-1', text: 'Complete feature', status: 'running', createdAt: 1, updatedAt: 2, intentRevision: 4, knownTokens: 20, usageIncomplete: false, elapsedMs: 1000, durationIncomplete: false, workCount: 1, activeWorkCount: 0, dismissed: false }
    const snapshot: ChatTurnControlSnapshot = {
      version: 1, sessionId: 'main', revision: 1, queue: [], pausedReason: null, active: false, defaultMode: 'queue', goal: activeGoal,
      goalHistory: [{ id: 'old', sessionId: 'main', sourceMessageId: 'u-0', text: 'Earlier goal', status: 'ended', createdAt: 1, updatedAt: 2, intentRevision: 1, knownTokens: 20, usageIncomplete: false, elapsedMs: 1000, durationIncomplete: false, workCount: 1, activeWorkCount: 0, dismissed: true, anchorMessageId: 'a-0' }],
    }
    const control = vi.fn(async (_req: ChatTurnControlRequest) => ({ ok: true as const, snapshot }))
    Object.assign(window.workbench, { chatTurnControl: control, onChatTurnControlChanged: () => () => {} })
    await render(column('main', [question(0), answer(0), question(1), answer(1)]))
    expect(container.querySelector('[data-message-id="u-1"] [aria-label="设为目标"]')).toBeNull()
    expect(container.querySelector('[data-goal-history="old"]')!.compareDocumentPosition(container.querySelector('[data-message-id="u-1"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const activeRec = container.querySelector('[data-goal-history="active-goal"]')!
    await click(activeRec.querySelector('summary'))
    await click([...activeRec.querySelectorAll('button')].find((b) => b.textContent === '标记目标已达成') ?? null)
    expect(control).toHaveBeenLastCalledWith({ type: 'goal_action', action: 'achieved', sessionId: 'main', goalId: 'active-goal', expectedIntentRevision: 4 })

    // Unloaded finished goals stay hidden; unanchored active goal appears on live tail but not detached pages
    const tailSnapshot: ChatTurnControlSnapshot = {
      version: 1, sessionId: 'main', revision: 1, queue: [], pausedReason: null, active: true, defaultMode: 'queue',
      goal: { ...activeGoal, sourceMessageId: 'evicted-u-1', anchorMessageId: undefined },
      goalHistory: [{ ...snapshot.goalHistory![0]!, id: 'finished-goal', sourceMessageId: 'evicted-u-0', anchorMessageId: 'evicted-a-0', status: 'achieved' }],
    }
    Object.assign(window.workbench, {
      supportsBidirectionalMessagePages: true,
      loadMessagePage: vi.fn(async () => ({ messages: [{ ...question(5), historySequence: 11 }, { ...answer(5), historySequence: 12 }], hasMore: true, hasNewer: true, historyRevision: 1, firstHistorySequence: 11, lastHistorySequence: 12 })),
      chatTurnControl: vi.fn(async () => ({ ok: true as const, snapshot: tailSnapshot })),
      onChatTurnControlChanged: () => () => {},
    })
    const tail = [{ ...question(10), historySequence: 21 }, { ...answer(10), historySequence: 22 }]
    useWorkbenchStore.setState({ messages: tail, messagesBySession: { main: tail }, messageHistoryBySession: { main: { hasMore: true, loading: false, historyRevision: 1, oldestMessageId: 'u-10' } } })
    await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream sessionId="main" /></div></div>)
    expect(container.querySelector('[data-goal-history="finished-goal"]')).toBeNull()
    expect(container.querySelector('[data-goal-history="active-goal"]')).not.toBeNull()
    await act(async () => useWorkbenchStore.setState({ chatMessageFocus: { messageId: 'u-5', source: 'chat', updatedAt: Date.now() } }))
    await vi.waitFor(() => expect(container.querySelector('[data-hbs-transcript-page="newer"]')).not.toBeNull())
    expect(container.querySelector('[data-hbs-transcript-page="newer"] button')).toBeNull()
    expect(container.querySelector('[data-hbs-transcript-page="newer"]')?.textContent).toBe('')
    expect(container.querySelector('[data-goal-history="active-goal"]')).toBeNull()
    await act(async () => useWorkbenchStore.setState((prev) => ({
      messageHistoryBySession: { ...prev.messageHistoryBySession, main: { ...prev.messageHistoryBySession.main!, loading: true } },
    })))
    expect(container.querySelector('[data-hbs-transcript-page="newer"][role="status"]')).not.toBeNull()
    expect(container.querySelector('[data-hbs-transcript-page="newer"] .hbs-transcript-edge-dots')).not.toBeNull()
  })

  it('tracks live conversation marks, copies visible reply prose without raw tool JSON, and gates reply toolbars on active work', async () => {
    const view = (visible = true, readOnly = false, sessionId = 'side') => <PrototypeMessageStream sessionId={sessionId} compact visible={visible} readOnly={readOnly} messages={[question(0), answer(0)]} />
    await render(view()); expect(container.querySelector('[data-hbs-live-conversation="side"]')).not.toBeNull()
    await render(view(false)); expect(container.querySelector('[data-hbs-live-conversation]')).toBeNull()
    await render(view(true, true)); expect(container.querySelector('[data-hbs-live-conversation]')).toBeNull()
    await render(view(true, false, 'main')); expect(container.querySelector('[data-hbs-live-conversation="main"]')).not.toBeNull()

    // Async clipboard feedback + multi-step prose-only copy
    let finishCopy!: () => void
    const writeText = vi.fn(() => new Promise<void>((r) => { finishCopy = r }))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await render(column('main', [question(0)]))
    await click(container.querySelector('[aria-label="复制这条消息"]'))
    expect(writeText).toHaveBeenCalledWith('Question 0'); expect(container.querySelector('[aria-label="已复制"]')).toBeNull()
    await act(async () => finishCopy()); expect(container.querySelector('[aria-label="已复制"]')).not.toBeNull()

    writeText.mockReset().mockResolvedValue(undefined)
    const lead: ChatMessage = { ...answer(0), content: '我先做只读巡检。\n', toolCalls: [{ id: 'g1', name: 'grep', arguments: { pattern: 'gemini' }, status: 'completed', result: '{"raw":"grep"}' }] }
    const silent: ChatMessage = { ...answer(1), content: '', toolCalls: [{ id: 'b1', name: 'web_fetch', arguments: { url: 'https://mdn.dev' }, status: 'completed', result: JSON.stringify({ snapshot: 'RAW_GARBAGE' }) }], segments: [{ type: 'tool', toolCallId: 'b1' }] }
    await render(column('main', [question(0), lead, silent, { ...answer(2), content: '## 结论\n\n已完成。' }]))
    await click(container.querySelector('[aria-label="复制这条回复"]'))
    expect(writeText).toHaveBeenCalledWith('我先做只读巡检。\n\n## 结论\n\n已完成。')

    writeText.mockClear()
    await render(column('main', [question(1), { ...answer(3), content: '', toolCalls: [{ id: 's1', name: 'web_search', arguments: { query: 'MDN WebSocket' }, status: 'completed', result: '{"raw":"BLOB"}' }], segments: [{ type: 'tool', toolCallId: 's1' }] }]))
    await click(container.querySelector('[aria-label="复制这条回复"]'))
    expect(writeText).toHaveBeenCalledWith('已搜索网页 MDN WebSocket')

    // Streaming live mark, completion toolbar reveal, and clarification/background-task gating
    const partial: ChatMessage = { ...answer(0), content: '第一段', isComplete: false, segments: [{ type: 'thinking', content: 'Thinking' }, { type: 'text', content: '第一段' }] }
    await render(column('main', [question(0), partial]))
    const footer = container.querySelector('[data-hbs-run-status]')!
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')).toBeNull()
    expect(container.querySelector('[data-activity-logo]')?.getAttribute('data-activity-logo')).toBe('true')
    await render(column('main', [question(0), { ...partial, isComplete: true, content: '第一段完成' }]))
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')!.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('[data-activity-logo]')?.getAttribute('data-activity-logo')).toBe('false')

    // Pending clarification and background task defer reply toolbar until settled
    await act(async () => useWorkbenchStore.getState().enqueuePendingUserQuestion('main', { id: 'q', responseRequestId: 'host-q', source: 'clarify', questions: [{ key: 'choice', title: 'Choice', prompt: 'Choose', options: [{ id: 'one', label: 'One' }], multiSelect: false, allowOther: true }] }))
    await render(<PrototypeMessageStream sessionId="main" messages={[question(0), answer(0)]} generating={false} />)
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')).toBeNull()
    expect(container.querySelector('[data-hbs-run-status] [role="status"]')?.textContent).toBe('等待你的回复')
    await act(async () => useWorkbenchStore.setState({ pendingUserQuestionQueue: initialState.pendingUserQuestionQueue }))
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')).not.toBeNull()

    const taskActivity: RunStatusTasks = { sessionId: 'main', onOpen: vi.fn(), tasks: [{ key: 'task', taskId: 'task', source: 'provider_neutral_command', status: 'backgrounded', section: 'active', authority: 'live', displayLabel: 'Check', canCancel: true, canMoveToBackground: false, canReadOutput: true }] }
    await render(<PrototypeMessageStream sessionId="main" messages={[question(0), answer(0)]} generating={false} taskActivity={taskActivity} />)
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')).toBeNull()
    await render(<PrototypeMessageStream sessionId="main" messages={[question(0), answer(0)]} generating={false} taskActivity={{ ...taskActivity, tasks: [{ ...taskActivity.tasks[0], section: 'finished', status: 'completed' }] }} />)
    expect(container.querySelector('[data-hbs-reply] [data-hbs-bar]')).not.toBeNull()
  })

  it('renders provider search & incomplete retry notices without stacking repeated failures, and honors thinking preferences per session', async () => {
    const activity = { id: 'search-1', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', status: 'incomplete', declared: true, query: 'Current release details', sources: [{ url: 'https://example.com/release', title: 'Release notes' }] }
    const incomplete: ChatMessage = { ...answer(0), content: 'I will search.', segments: [{ type: 'text', content: 'I will search.' }, { type: 'provider_activity', activityId: activity.id }], meta: { providerActivities: [activity], turnOutcome: { status: 'incomplete', reason: 'provider_tool_incomplete', retryable: true }, retryCheckpointId: 'checkpoint-1', providerReportedUsage: { scope: 'request', snapshot: 'final', cost: { field: 'cost_in_usd_ticks', value: 200000000, unit: 'usd_ticks', usdPerUnit: 1e-10 }, toolUnits: { web_search_requests: 3 } } } }
    mocks.continueChat.mockResolvedValue({ ok: true })
    await render(column('side', [question(0), incomplete]))
    expect(container.textContent!.indexOf('I will search.')).toBeLessThan(container.textContent!.indexOf('搜索未完成 · xAI'))
    await click([...container.querySelectorAll('button')].find((b) => b.textContent?.includes('搜索未完成 · xAI')) ?? null)
    expect(container.textContent).toContain('Current release details'); expect(container.textContent).toContain('USD 0.02')
    await click([...container.querySelectorAll('button')].find((b) => b.textContent === '重试本次请求') ?? null)
    expect(mocks.continueChat).toHaveBeenCalledWith({ sessionId: 'side', continuationMessageId: incomplete.id, waitFor: 'admission', continuationReason: 'error_recover', continuationMode: 'append' })

    // Stacked retries keep only the latest notice and disappear when a retry succeeds
    resetAllPendingRetries()
    const failed1: ChatMessage = { ...answer(0), id: 'a-f1', content: 'Discarded partial.', segments: [{ type: 'text', content: 'Discarded partial.' }], meta: { providerVisitedSources: [{ url: 'https://example.com/old', title: 'Discarded source' }], turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_403] denied', retryable: true } } }
    const failed2: ChatMessage = { ...answer(0), id: 'a-f2', content: '', meta: { retryOf: 'cp-1', turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_403] denied 2', retryable: true }, retryCheckpointId: 'cp-2' } }
    await render(column('side', [question(0), failed1, failed2]))
    expect(container.querySelectorAll('.provider-incomplete')).toHaveLength(1)
    expect(container.textContent).not.toContain('Discarded partial.')
    expect(container.textContent).not.toContain('denied 2')
    await click(container.querySelector('.provider-incomplete [aria-haspopup="dialog"]'))
    expect(container.querySelector('.provider-incomplete [role="dialog"]')?.textContent).toContain('denied 2')
    await render(column('side', [question(0), failed1, failed2, { ...answer(0), id: 'a-ok', content: '成功回复。', meta: { retryOf: 'cp-2' } }]))
    expect(container.querySelectorAll('.provider-incomplete')).toHaveLength(0); expect(container.textContent).toContain('成功回复。')

    // Thinking display preferences (main hidden/expanded + independent side session)
    const reply: ChatMessage = { ...answer(0), content: 'Before After', isComplete: false, segments: [{ type: 'text', content: 'Before' }, { type: 'thinking', content: 'Public thought' }, { type: 'text', content: 'After' }] }
    await render(column('main', [reply]))
    expect(container.querySelector('button.hbs-thinking-1')?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => useWorkbenchStore.setState({ thinkingDisplayMode: 'hidden' }))
    expect(container.querySelector('button.hbs-thinking-1')).toBeNull(); expect(container.textContent).toContain('BeforeAfter')
    await act(async () => useWorkbenchStore.setState({ thinkingDisplayMode: 'expanded' }))
    await render(column('main', [{ ...reply, isComplete: true }]))
    expect(container.textContent).toMatch(/Before.*Public thought.*After/s)

    await act(async () => useWorkbenchStore.setState({ thinkingDisplayMode: 'hidden', sessions: useWorkbenchStore.getState().sessions.map((s) => s.id === 'side' ? { ...s, metadata: { preferredThinkingDisplayMode: 'expanded' } } : s) }))
    await render(column('side', [{ ...answer(0), thinking: 'Side public thought' }], true))
    expect(container.textContent).toContain('Side public thought')
  })

  it('renders attachments, sources, verified provider citations, earlier versions, history boundaries, and latest-message editing', async () => {
    const workspace = useWorkbenchStore.getState().workspaces[0]
    const user = { ...question(0), capturedContext: createConversationContext({ surface: 'full-chat', workspace }), attachments: [{ type: 'image' as const, name: 'original.png', content: 'AA==', mimeType: 'image/png' }], meta: { [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion: 1, quotes: [{ text: 'Original quote\r\n  untouched', scope: 'selection', sourceRole: 'user', source: { workspacePath: 'F:/original', relativePath: 'original.md' } }] } } }
    const tools = { ...answer(0), content: '', toolCalls: [
      { id: 'delivery', name: 'deliver_artifact', arguments: {}, status: 'completed' as const, result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: { id: 'artifact', kind: 'md', path: 'F:/original/result.md', workspacePath: 'F:/original', name: 'Finished report' } }) },
      { id: 'search', name: 'web_search', arguments: { query: 'source' }, status: 'completed' as const, result: JSON.stringify({ ok: true, toolName: 'web_search', data: { results: [{ url: 'https://docs.example.com/page', title: 'Actual source' }] } }) },
    ] }
    await render(column('main', [user, tools, { ...answer(1), content: 'Final reply' }]))
    expect(container.querySelector('[data-message-id="u-0"] img')?.getAttribute('alt')).toBe('original.png')
    await click(container.querySelector('[aria-label="Finished report"]'))
    expect(useWorkbenchStore.getState().filesWorksurface).toMatchObject({ workspacePath: 'F:/original', selectedPath: 'result.md' })
    await click(container.querySelector('[data-hbs-reply-member="a-0"] [aria-label="查看 1 个来源"]'))
    await click(document.querySelector('[data-screen-label="全部来源"] [aria-label="Actual source · docs.example.com"]'))
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://docs.example.com/page', sessionId: 'main' })

    // Verified provider citations + Google search suggestions
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const firstText = 'Alpha\uE200cite\uE202turn688481search0\uE202turn688481search1\uE201 '
    const content = firstText + 'Beta'
    const citations = { schemaVersion: 1, contentLength: content.length, contentFingerprint: webCitationContentFingerprint(content), googleSearchSuggestions: ['<div>Google Search</div>'], citations: [
      { offset: firstText.length - 1, source: projectWebSource({ url: 'https://first.example.com/page', title: 'First source' })! },
      { offset: content.length, source: projectWebSource({ url: 'https://second.example.com/page', title: 'Second source' })! },
    ] }
    const citedReply: ChatMessage = { ...answer(0), content, meta: { providerWebCitations: citations }, segments: [{ type: 'text', content: firstText }, { type: 'thinking', content: 'Thought' }, { type: 'text', content: 'Beta' }] }
    await render(column('side', [question(0), citedReply], true))
    expect(container.textContent).not.toContain('turn688481search')
    expect([...container.querySelectorAll('sup')].map((e) => e.textContent)).toEqual(['1', '2'])
    expect(container.querySelectorAll('iframe[title="Google Search"]')).toHaveLength(1)
    await click([...container.querySelectorAll('sup [aria-label]')].find((e) => e.getAttribute('aria-label')?.includes('Second source')) ?? null)
    expect(mocks.openWeb).toHaveBeenCalledWith({ url: 'https://second.example.com/page', sessionId: 'side' })
    await render(column('side', [question(0), { ...citedReply, content: 'Edited body' }], true))
    expect(container.querySelectorAll('sup')).toHaveLength(0)

    // Earlier-version viewer: locale translation without reload, chained pagination, delete confirm, retry error, and clear-context marker
    const firstM: SessionHistoryRewindMarker = { rewindId: 'first', userMessageId: 'draft-a', prefixAnchorMessageId: 'a-0', archivedTurnCount: 1, createdAt: 1, status: 'committed', committedMessageId: 'draft-b' }
    const secondM: SessionHistoryRewindMarker = { rewindId: 'second', userMessageId: 'draft-b', prefixAnchorMessageId: 'a-0', archivedTurnCount: 1, createdAt: 2, status: 'committed', committedMessageId: 'u-1' }
    const status = (markers: SessionHistoryRewindMarker[]) => ({ main: { hasMore: false, loading: false, oldestMessageId: 'u-0', rewindStatus: { pending: null, markers } } })
    const deleteVersion = vi.fn(async () => { useWorkbenchStore.setState({ messageHistoryBySession: status([secondM]) }); return { ok: true as const, value: { sessionId: 'main', historyRevision: 3, rewindStatus: { pending: null, markers: [secondM] } } } })
    useWorkbenchStore.setState({ messageHistoryBySession: status([firstM, secondM]), deleteSessionHistoryRewindArchive: deleteVersion })
    mocks.archive.mockImplementation(async ({ rewindId, beforeMessageId }: { rewindId: string; beforeMessageId: string | null }) => rewindId === 'second'
      ? beforeMessageId === null
        ? { ok: true, value: { sessionId: 'main', rewindId, messagePage: { messages: [answer(5)], hasMore: true } } }
        : { ok: true, value: { sessionId: 'main', rewindId, messagePage: { messages: [{ ...question(5), content: 'SECOND ORIGINAL' }], hasMore: false } } }
      : { ok: true, value: { sessionId: 'main', rewindId, messagePage: { messages: [{ ...question(4), content: 'FIRST ORIGINAL' }], hasMore: false } } })
    const msgs = [question(0), answer(0), question(1), answer(1)]
    await render(column('main', msgs))
    await click(container.querySelector('[data-message-id="u-1"] [aria-label="编辑前的版本 · 2 个"]'))
    const dialog = document.querySelector('[role="dialog"][aria-label="编辑前的版本"]')!
    expect(dialog.textContent).toContain('2/2'); expect(dialog.textContent).toContain('SECOND ORIGINAL')
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
    expect(dialog.textContent).toContain('1/2'); expect(dialog.textContent).toContain('FIRST ORIGINAL')
    locale.value = 'en-US'; await render(column('main', [...msgs]))
    expect(document.querySelector('[role="dialog"][aria-label="Earlier versions"]')).toBe(dialog)
    expect(dialog.textContent).toContain('FIRST ORIGINAL')
    locale.value = 'zh-CN'; await render(column('main', [...msgs]))
    await click([...dialog.querySelectorAll('button')].find((b) => b.textContent === '删除这个版本') ?? null)
    await click([...document.querySelector('[role="alertdialog"]')!.querySelectorAll('button')].find((b) => b.textContent === '删除') ?? null)
    expect(deleteVersion).toHaveBeenCalledWith('main', 'first')
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="dialog"][aria-label="编辑前的版本"]')).toBeNull()

    // Unloaded rewind boundary + clear-context marker + retryable archive read failure
    const unloaded: SessionHistoryRewindMarker = { rewindId: 'only', userMessageId: 'draft', prefixAnchorMessageId: null, archivedTurnCount: 1, createdAt: 1, status: 'committed', committedMessageId: 'u-0' }
    useWorkbenchStore.setState({ messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'u-0', rewindStatus: { pending: null, markers: [unloaded, { rewindId: 'earlier', userMessageId: 'x', prefixAnchorMessageId: 'unloaded', archivedTurnCount: 2, createdAt: 1, status: 'committed' }] } } } })
    mocks.archive.mockReset().mockResolvedValueOnce({ ok: false, error: { code: 'busy', message: 'History is busy' } }).mockResolvedValueOnce({ ok: true, value: { sessionId: 'main', rewindId: 'only', messagePage: { messages: [{ ...question(9), content: 'RECOVERED ORIGINAL' }], hasMore: false } } })
    const reset = { version: 1, requestId: 'clear', checkpointId: 'cp', boundaryMessageId: 'a-0', anchorMessageId: 'a-0', boundaryHistorySequence: 2, sourceMessageCount: 2, createdAt: 2 }
    await render(column('main', [question(0), { ...answer(0), meta: { [CHAT_CONTEXT_RESET_METADATA_KEY]: reset } }, question(1)]))
    expect(container.querySelector('[data-hbs-rewind="earlier"]')).toBeNull()
    expect(container.querySelector('[data-hbs-rewind="context-reset:cp"]')).not.toBeNull()
    await click(container.querySelector('[data-message-id="u-0"] [aria-label="编辑前的版本 · 1 个"]'))
    const retryDialog = document.querySelector('[role="dialog"][aria-label="编辑前的版本"]')!
    expect(retryDialog.querySelector('[role="alert"]')?.textContent).toContain('History is busy')
    await click([...retryDialog.querySelectorAll('button')].find((b) => b.textContent === '重试') ?? null)
    expect(retryDialog.textContent).toContain('RECOVERED ORIGINAL')
    await act(async () => retryDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

    // Latest-message edit confirmation for writes/commands + edit-in-progress cancel + stop-before-edit on generating turn
    const composer = { stop: vi.fn(async () => {}), begin: vi.fn(), cancel: vi.fn() }
    const releaseEdit = registerChatMessageEditComposer('side', 'side', composer)
    try {
      const write = { id: 'w', name: 'file_write', arguments: { path: 'src/a.ts' }, status: 'completed' as const, result: JSON.stringify({ ok: true, toolName: 'file_write', data: { workspaceFile: 'src/a.ts' } }) }
      const read = { id: 'r', name: 'file_read', arguments: { path: 'src/b.ts' }, status: 'completed' as const, result: JSON.stringify({ ok: true, toolName: 'file_read', data: { path: 'src/b.ts' } }) }
      const cmd = { id: 'c', name: 'run_command', arguments: { command: 'npm test' }, status: 'completed' as const, result: 'passed' }
      const stream = (m: readonly ChatMessage[], generating = false) => <div data-hbs-msgscroll="side"><div><PrototypeMessageStream sessionId="side" messages={m} compact composerScope="side" generating={generating} /></div></div>
      await render(stream([question(0), { ...answer(0), toolCalls: [read] }, question(1), { ...answer(1), toolCalls: [write, read, cmd] }]))
      expect(container.querySelector('[data-message-id="u-0"] [aria-label="编辑这条消息"]')).toBeNull()
      await click(container.querySelector('[data-message-id="u-1"] [aria-label="编辑这条消息"]'))
      const confirm = document.querySelector('[role="dialog"][aria-label="编辑这条消息？"]')!
      expect(confirm.textContent).toContain('src/a.ts'); expect(confirm.textContent).toContain('npm test'); expect(confirm.textContent).not.toContain('src/b.ts')
      await click([...confirm.querySelectorAll('button')].find((b) => b.textContent === '编辑') ?? null)
      expect(composer.begin).toHaveBeenCalledOnce()
      await act(async () => writeChatMessageEdit('side', 'side', { messageId: 'u-1', stash: null }))
      await click(container.querySelector('[data-message-id="u-1"] [aria-label="取消编辑"]'))
      expect(composer.cancel).toHaveBeenCalledOnce()
      await act(async () => writeChatMessageEdit('side', 'side', null))
      const deliver = { id: 'del', name: 'deliver_artifact', arguments: { path: 'F:/original/report.md' }, status: 'completed' as const, result: JSON.stringify({ type: ARTIFACT_DELIVERY_RESULT_TYPE, schemaVersion: 1, artifact: { id: 'rep', kind: 'md', path: 'F:/original/report.md', workspacePath: 'F:/original', name: 'report.md' } }) }
      await render(stream([question(0), answer(0), question(1), { ...answer(1), isComplete: false, toolCalls: [read, deliver] }], true))
      await click(container.querySelector('[data-message-id="u-1"] [aria-label="编辑这条消息"]'))
      expect(composer.stop).toHaveBeenCalledOnce(); expect(composer.begin).toHaveBeenCalledTimes(2)
    } finally { await act(async () => { writeChatMessageEdit('side', 'side', null); releaseEdit() }) }
  })

  it('isolates side navigation & focus jumps, projects optimistic & mid-turn steer messages, and handles selection menus', async () => {
    updateChatNavigationRailPreferences({ style: 'fisheye' })
    const messages = Array.from({ length: 40 }, (_, i) => [question(i), answer(i)]).flat().map((m) => m.id === 'u-3' ? { ...m, meta: { [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion: 1, quotes: [{ text: 'Earlier answer', sourceRole: 'assistant', scope: 'selection', sourceMessageId: 'a-2', sourceLabel: '引用回答' }] } } } : m)
    await render(<>{column('main', messages)}{column('side', messages, true)}</>)
    const main = container.querySelector<HTMLElement>('[data-hbs-msgscroll="main"]')!, side = container.querySelector<HTMLElement>('[data-hbs-msgscroll="side"]')!
    main.scrollTop = 500; side.scrollTop = 900
    const rail = document.querySelector('[data-screen-label="消息节点"][data-session-id="side"]')!
    await click(rail.querySelector('[aria-label="跳到回合：Question 2"][aria-hidden="false"]'))
    expect(side.scrollTop).toBe(400); expect(main.scrollTop).toBe(500)
    await click([...side.querySelectorAll('button')].find((b) => b.textContent === '来自 引用回答') ?? null)
    expect(side.scrollTop).toBe(400); expect(main.scrollTop).toBe(500)

    // Restored focus is ignored; live focus jumps; narrow width honors preference & hides when invisible
    useWorkbenchStore.setState({ chatMessageFocus: { messageId: 'u-2', source: 'chat', updatedAt: Date.now() } })
    width = 420
    await render(column('main', Array.from({ length: 6 }, (_, i) => [question(i), answer(i)]).flat()))
    const narrowMain = container.querySelector<HTMLElement>('[data-hbs-msgscroll="main"]')!
    expect(narrowMain.scrollTop).toBe(0); expect(document.querySelector('[data-screen-label="消息节点"]')).toBeNull()
    await act(async () => { updateChatNavigationRailPreferences({ show: 'always', side: 'right' }); useWorkbenchStore.setState({ chatMessageFocus: { messageId: 'u-3', source: 'diff', updatedAt: Date.now() } }) })
    await vi.waitFor(() => expect(narrowMain.scrollTop).toBe(600))
    expect(document.querySelector('[data-screen-label="消息节点"]')).not.toBeNull()
    width = 800

    // Optimistic user turn handoff + provisional isolation + mid-turn steer editQueued recall
    const initial = [question(0), answer(0)]
    useWorkbenchStore.setState({ messages: initial, messagesBySession: { main: initial } })
    await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream sessionId="main" /></div></div>)
    await act(async () => {
      setPendingUserTurn('main', { scope: 'main', sessionId: null, createdAt: 99, message: buildOptimisticUserTurnMessage({ messageId: 'prov', displayContent: 'Private provisional', timestamp: 99, quotes: [], attachments: [] }) })
      setPendingUserTurn('main', { scope: 'main', sessionId: 'main', createdAt: 100, message: buildOptimisticUserTurnMessage({ messageId: 'u-opt', displayContent: 'Instant optimistic', timestamp: 100, quotes: [], attachments: [] }) })
      adoptPendingUserTurnSession('main', 'prov', 'other-draft')
    })
    expect(container.textContent).not.toContain('Private provisional')
    expect(container.querySelector<HTMLElement>('[data-hbs-message-block="u-opt"]')?.dataset.hbsOptimisticTurn).toBe('1')
    expect(readPendingUserTurn('main', 'other-draft')?.message.id).toBe('prov')
    const committed: ChatMessage[] = [...initial, { id: 'u-opt', role: 'user', content: 'Instant optimistic', timestamp: 105, isComplete: true }]
    await act(async () => useWorkbenchStore.setState({ messages: committed, messagesBySession: { main: committed } }))
    expect(container.querySelectorAll('[data-message-id="u-opt"]')).toHaveLength(1)

    const steerItem = { id: 'q-steer-1', mode: 'steer' as const, status: 'queued' as const, createdAt: 100, send: { sessionId: 'main', requestId: 'req-1', content: '跳过不可生图的部分', backendType: 'native_agent' as const, thinkingTier: 'high' as const, userTurn: { version: 1 as const, messageId: 'u-steer-1', displayContent: '跳过不可生图的部分' } } }
    const editQueuedSpy = vi.fn().mockResolvedValue(undefined), stopSpy = vi.fn().mockResolvedValue(undefined)
    const releaseSteer = registerChatMessageEditComposer('main', 'main', { begin: vi.fn(), cancel: vi.fn(), stop: stopSpy, editQueued: editQueuedSpy })
    try {
      const liveMsgs: ChatMessage[] = [question(0), { ...answer(0), content: '检查素材…', isComplete: false }]
      useWorkbenchStore.setState({ messages: liveMsgs, messagesBySession: { main: liveMsgs }, messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'u-0' } } })
      vi.stubGlobal('workbench', { ...window.workbench, chatTurnControl: vi.fn().mockResolvedValue({ ok: true, snapshot: { version: 1, sessionId: 'main', revision: 3, pausedReason: null, active: true, defaultMode: 'steer', queue: [steerItem] } }), onChatTurnControlChanged: vi.fn(() => () => {}), onChatSteeringAccepted: vi.fn(() => () => {}) })
      await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream key="steer" sessionId="main" /></div></div>)
      await vi.waitFor(() => expect(container.querySelector('[data-message-id="u-steer-1"]')).not.toBeNull())
      expect(container.querySelector('[data-message-id="u-0"] [aria-label="编辑这条消息"]')).toBeNull()
      await click(container.querySelector('[data-message-id="u-steer-1"] [aria-label="编辑这条消息"]'))
      expect(editQueuedSpy).toHaveBeenCalledWith(steerItem); expect(stopSpy).not.toHaveBeenCalled()
    } finally { releaseSteer() }
  })

  it('routes selection floating menus across main/side columns, child sessions, slow history inheritance, and outside selections', async () => {
    const selectText = (node: Element | null, text: string) => {
      expect(node).not.toBeNull()
      const range = document.createRange(); range.selectNodeContents(node!); range.getBoundingClientRect = () => rect(60, 200, 180, 18)
      vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false, rangeCount: 1, toString: () => text, getRangeAt: () => range, removeAllRanges: () => {} } as unknown as Selection)
    }
    const raise = async () => { await act(async () => { document.dispatchEvent(new Event('pointerup')) }); await act(async () => vi.dynamicImportSettled()) }
    const bar = () => document.body.querySelector('[data-screen-label="主会话选中菜单"], [data-screen-label="侧边会话选中菜单"]')
    const barLabels = () => [...(bar()?.querySelectorAll('button') ?? [])].map((b) => b.textContent)
    const barButton = (label: string) => [...(bar()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label) ?? null

    // Main menu labels + quote to own composer + ignore outside selection
    const mainQuotes: ComposerInsertion[] = [], sideQuotes: ComposerInsertion[] = []
    const rMain = receiveComposerInsertions((i) => mainQuotes.push(i)), rSide = receiveComposerInsertions((i) => sideQuotes.push(i), { scope: 'side', sessionId: 'side' })
    try {
      await render(column('main', [question(0), answer(0)]))
      const outside = document.createElement('p'); outside.textContent = 'Elsewhere'; document.body.append(outside)
      selectText(outside, 'Elsewhere'); await raise(); expect(bar()).toBeNull(); outside.remove()

      selectText(container.querySelector('[data-hbs-turn]'), 'Question 0'); await raise()
      expect(barLabels()).toEqual(['添加到对话', '在侧边会话中提问'])
      await click(barButton('添加到对话'))
      expect(mainQuotes).toEqual([{ kind: 'quote', quote: { sourceRole: 'user', sourceMessageId: 'u-0', scope: 'selection', text: 'Question 0' } }])

      // Side menu labels, quote to own side composer, and add-to-main with toast only when main composer is hidden
      mainQuotes.length = 0
      await render(column('side', [question(0), answer(0)], true))
      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      expect(barLabels()).toEqual(['添加到对话', '添加到主会话'])
      await click(barButton('添加到对话'))
      expect(sideQuotes).toHaveLength(1); expect(mainQuotes).toHaveLength(0)

      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      await click(barButton('添加到主会话'))
      expect(document.querySelector('[data-screen-label="提示 toast"]')).not.toBeNull()
      expect(mainQuotes).toHaveLength(1)

      await render(<><div data-hbs-live-main-composer="" />{column('side', [question(0), answer(0)], true)}</>)
      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      await click(barButton('添加到主会话'))
      expect(mainQuotes).toHaveLength(2)
    } finally { rMain(); rSide() }

    // Ask-in-side: creates provisional child with inherited context, reuses existing child, and supports cancelling slow inheritance
    const childQuotes: ComposerInsertion[] = []
    const rChild = receiveComposerInsertions((i) => childQuotes.push(i), { scope: 'side', sessionId: 'child' })
    const addSession = vi.fn().mockResolvedValue({ session: { id: 'child', title: '新对话', createdAt: 2, updatedAt: 2, messageCount: 0 } })
    useWorkbenchStore.setState({ addSession, messages: [question(0), answer(0)], messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'u-0' } } })
    try {
      await render(column('main', [question(0), answer(0)]))
      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      await click(barButton('在侧边会话中提问'))
      expect(addSession).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: 'main' }), { provisional: true })
      expect(useWorkbenchStore.getState().workbenchPanel).toMatchObject({ activeSurface: 'session', sessionId: 'child' })
      await vi.waitFor(() => expect(childQuotes).toHaveLength(2))
      expect(childQuotes[1]).toMatchObject({ kind: 'quote', quote: { sourceLabel: '主会话记录 · 2 条' } })

      // Reuses already-open child session
      addSession.mockClear()
      useWorkbenchStore.setState({ sessions: [...useWorkbenchStore.getState().sessions, { id: 'child', title: '新对话', createdAt: 2, updatedAt: 2, messageCount: 0, parentSessionId: 'main' }] })
      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      await click(barButton('在侧边会话中提问'))
      expect(addSession).not.toHaveBeenCalled()
    } finally { rChild() }

    // Slow parent history delivers selection immediately and respects cancelSideSessionInheritance
    let finishPage!: (page: RendererMessagePage) => void
    const loadMessagePage = vi.fn(() => new Promise<RendererMessagePage>((r) => { finishPage = r }))
    vi.stubGlobal('workbench', { ...window.workbench, loadMessagePage })
    const slowQuotes: ComposerInsertion[] = []
    const rSlow = receiveComposerInsertions((i) => slowQuotes.push(i), { scope: 'side', sessionId: 'child-slow' })
    useWorkbenchStore.setState({ addSession: vi.fn().mockResolvedValue({ session: { id: 'child-slow', title: '新对话', createdAt: 2, updatedAt: 2, messageCount: 0 } }), messages: [question(0), answer(0)], messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'u-0' } }, workbenchPanel: initialState.workbenchPanel })
    try {
      await render(column('main', [question(0), answer(0)]))
      selectText(container.querySelector('[data-hbs-reply]'), 'Answer 0'); await raise()
      await click(barButton('在侧边会话中提问'))
      await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledOnce())
      expect(slowQuotes).toHaveLength(1)
      cancelSideSessionInheritance('child-slow')
      await act(async () => finishPage({ messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null }))
      expect(slowQuotes).toHaveLength(1)
    } finally { rSlow() }
  })

  it('renders context compaction rows cleanly and parks/resumes ChatSurfaceTemplate without losing reading state', async () => {
    const compacted = { ...answer(0), content: 'Answer body', meta: { contextCompactionFold: { id: 'fold-1', title: '上下文已压缩', summary: 'Kept the essentials', trigger: 'manual' } } }
    await render(column('main', [question(0), compacted]))
    const row = container.querySelector<HTMLElement>('[data-hbs-compaction="fold-1"]')!
    expect(row.closest('[data-hbs-reply]')).toBeNull()
    expect(row.textContent).toContain('上下文已压缩'); expect(row.textContent).not.toContain('Kept the essentials')
    await click(row.querySelector('button')); expect(row.textContent).toContain('Kept the essentials')

    const manualOnly: ChatMessage = { ...answer(0), content: '', meta: { projectMemory: { workspaceId: 'original', workspacePath: 'F:/original', relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready', sourceVersion: 'sha256:captured' } }, segments: [{ type: 'context-compaction', fold: { id: 'memory-fold', summary: '保留执行纪要。', trigger: 'manual_user' } }] }
    await render(column('main', [question(0), manualOnly]))
    expect(container.querySelector('[data-hbs-compaction="memory-fold"]')).not.toBeNull()
    expect(container.querySelector('[data-hbs-reply]')).toBeNull()

    const activity = beginManualContextCompactionActivity('main')
    const deliveredReply: ChatMessage = {
      ...answer(0),
      toolCalls: [{
        id: 'edit-call-1',
        name: 'file_edit',
        arguments: { path: 'src/app.ts' },
        status: 'completed',
        result: JSON.stringify({ ok: true, data: { path: 'src/app.ts', addedLines: 3, removedLines: 1 } }),
      }],
    }
    await render(<>{column('main', [question(0), deliveredReply])}{column('side', [question(0), answer(0)], true)}</>)
    expect(container.querySelector('[data-hbs-msgscroll="main"] [data-hbs-compacting]')?.textContent).toContain('正在压缩上下文')
    expect(container.querySelector('[data-hbs-msgscroll="side"] [data-hbs-compacting]')).toBeNull()
    // Settled reply toolbar and edited-files summary stay mounted during manual compaction
    expect(container.querySelector('[data-hbs-msgscroll="main"] [data-hbs-reply] [data-hbs-bar]')).not.toBeNull()
    expect(container.querySelector('[data-hbs-msgscroll="main"] [data-hbs-edited-files]')).not.toBeNull()
    await act(async () => finishManualContextCompactionActivity(activity))
    expect(container.querySelector('[data-hbs-compacting]')).toBeNull()

    // ChatSurfaceTemplate: parks split size, toggles jump-to-latest, and retains expanded quote across running state
    const resizeCallbacks: ResizeObserverCallback[] = []
    vi.stubGlobal('ResizeObserver', class { constructor(cb: ResizeObserverCallback) { resizeCallbacks.push(cb) } observe() {} unobserve() {} disconnect() {} })
    const jump = vi.fn()
    const userWithQuote = { ...question(0), meta: { [CHAT_USER_TURN_QUOTES_METADATA_KEY]: { schemaVersion: 1, quotes: [{ text: 'First\nSecond\nThird', sourceRole: 'assistant', scope: 'selection' }] } } }
    const drawSurface = (visible: boolean, running = false, up = false) => render(
      <ChatSurfaceTemplate values={{ chatSurfaceDisplay: visible ? 'flex' : 'none', isChat: !running, isRunning: running, readingWidthPx: '720px', scrollBottomOpacity: up ? '1' : '0', scrollBottomHit: up ? 'auto' : 'none', scrollBottomTitle: '回到底部', onScrollBottom: jump }} slots={{ Messages: <PrototypeMessageStream sessionId="main" messages={[userWithQuote, answer(0)]} /> }} />,
    )
    await drawSurface(true, false, false)
    const chatCol = container.querySelector<HTMLElement>('[data-surface="chat"]')!
    const beforeLabel = container.querySelector('[data-screen-label="状态B 长会话"]')!
    expect(container.querySelector<HTMLElement>('[aria-label="回到底部"]')?.style.pointerEvents).toBe('none')
    await click(container.querySelector('[data-hbs-cap="quote:0"]'))
    await drawSurface(true, true, true)
    expect(container.querySelector('[data-screen-label="状态C 正在执行"]')).toBe(beforeLabel)
    expect(container.querySelector('[data-hbs-cap="quote:0"]')?.getAttribute('aria-expanded')).toBe('true')
    await click(container.querySelector('[aria-label="回到底部"]')); expect(jump).toHaveBeenCalledOnce()

    for (const cb of resizeCallbacks) cb([{ target: chatCol, contentRect: chatCol.getBoundingClientRect(), contentBoxSize: [], devicePixelContentBoxSize: [], borderBoxSize: [{ inlineSize: 662.5, blockSize: 542 }] }], {} as ResizeObserver)
    await drawSurface(false)
    expect(chatCol.style.getPropertyValue('--hbs-chat-width')).toBe('662.5px'); expect(chatCol.hasAttribute('inert')).toBe(true)
    await drawSurface(true)
    expect(container.querySelector('[data-surface="chat"]')).toBe(chatCol); expect(chatCol.style.width).toBe('')
  })

  it('auto-loads older history when an underfilled scroller shows only a collapsed voice call while staying attached', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hbs-msgscroll') ? 680 : 132
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-hbs-msgscroll') ? 180 : 132
    })
    const voiceTail: ChatMessage[] = Array.from({ length: 6 }, (_, i) => ({
      id: `v-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Voice line ${i}`,
      timestamp: 100 + i,
      historySequence: 50 + i,
      isComplete: true,
      meta: {
        hbsLiveVoiceCallTurnV1: {
          schemaVersion: 1,
          callId: 'live-call-underfill',
          turnIndex: Math.floor(i / 2),
          startedAt: 100,
        },
      },
    }))
    const originalLoadOlder = useWorkbenchStore.getState().loadOlderMessagesForSession
    const loadOlderMessagesForSession = vi.fn().mockResolvedValue(undefined)
    useWorkbenchStore.setState({
      messages: voiceTail,
      messagesBySession: { main: voiceTail },
      messageHistoryBySession: { main: { hasMore: true, loading: false, historyRevision: 1, oldestMessageId: 'v-0', firstHistorySequence: 50 } },
      loadOlderMessagesForSession,
    })
    try {
      await render(<div data-hbs-msgscroll="main"><div><PrototypeMessageStream sessionId="main" /></div></div>)
      await vi.waitFor(() => expect(loadOlderMessagesForSession).toHaveBeenCalledWith('main'))
      expect(container.querySelector('[data-hbs-transcript-page="newer"]')).toBeNull()
    } finally {
      useWorkbenchStore.setState({ loadOlderMessagesForSession: originalLoadOlder })
    }
  })
})
