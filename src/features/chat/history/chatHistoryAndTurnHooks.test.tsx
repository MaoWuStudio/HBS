// SPDX-License-Identifier: MPL-2.0
import { act, useCallback, useState, type Dispatch, type SetStateAction } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingSessionHistoryRewind, SessionHistoryRewindStatus } from '@shared/chat/chatHistoryRewind'
import type { ChatSteeringAcceptedEvent, ChatTurnControlResult, ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import type { RendererMessagePage, RendererMessagePageRequest } from '@shared/chat/rendererMessagePage'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderNeutralCommandTaskLifecycleSnapshot } from '@shared/runtime/runtimeCommandTask'
import { workbenchConnection } from '@/app/ipcConnection'
import { WorkbenchUiContext, type WorkbenchUi } from '@/components/ui/workbenchUi'
import {
  dispatchProviderNeutralCommandTaskBridgeEvent,
  dispatchRuntimeCommandTaskBridgeEvent,
  dispatchRuntimeTaskNotificationBridgeEvent,
} from '@/features/runtime/runtimeBridgeEvents'
import type { RuntimeTaskNotification } from '@/features/runtime/runtimeTaskNotifications'
import { useWorkbenchBridge } from '@/hooks/useWorkbenchBridge'
import { initialState, useWorkbenchStore } from '@/store'
import { useChatRuntimeTaskController } from '../turn-control/useChatRuntimeTaskController'
import { useChatTurnControl, type ChatTurnControlModel } from '../turn-control/useChatTurnControl'
import { useChatHistoryRewindDraft, type ChatComposerDraft } from './useChatHistoryRewindDraft'
import { RETAINED_TRANSCRIPT_MESSAGE_COUNT, useSessionTranscriptWindow } from './useSessionTranscriptWindow'

const mocks = vi.hoisted(() => ({
  sendChatMessage: vi.fn(),
}))

vi.mock('@/app/workbenchBridge', async (original) => ({
  ...await original<typeof import('@/app/workbenchBridge')>(),
  sendChatMessage: mocks.sendChatMessage,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('useChatHistoryRewindDraft across composer lifetime changes', () => {
  const noRewind: SessionHistoryRewindStatus = { pending: null, markers: [] }
  const blank = (): ChatComposerDraft => ({ text: '', quotes: [], expandedQuotes: {}, attachments: [] })
  const draft = (name: string): ChatComposerDraft => ({
    text: `${name} text`,
    quotes: [{ id: `${name}-quote`, sourceRole: 'assistant', text: `${name} quote`, createdAt: 1 }],
    expandedQuotes: { [`${name}-quote`]: true },
    attachments: [{ id: `${name}-file`, name: `${name}.txt`, type: 'file', mimeType: 'text/plain', size: 2, content: 'aGk=' }],
  })
  const pending = (rewindId: string): PendingSessionHistoryRewind => ({
    rewindId, requestId: `request-${rewindId}`, status: 'pending',
    userMessageId: 'historical-user', prefixAnchorMessageId: null, archivedTurnCount: 1, createdAt: 1,
    draft: {
      messageId: 'historical-user', content: 'Historical text',
      attachments: [{ type: 'file', name: 'historical.txt', mimeType: 'text/plain', content: 'aGk=' }],
      quotes: [{ sourceRole: 'assistant', text: 'Historical quote', scope: 'selection' }],
    },
  })

  let root: Root
  let container: HTMLDivElement
  let sessionId: string
  let editDraft: Dispatch<SetStateAction<ChatComposerDraft>>

  function Harness({ status, initialDraft }: { status: SessionHistoryRewindStatus | undefined; initialDraft: ChatComposerDraft }) {
    const [value, setValue] = useState(initialDraft)
    editDraft = setValue
    const applyDraft = useCallback((next: ChatComposerDraft) => setValue(next), [])
    const rewind = useChatHistoryRewindDraft({ enabled: true, sessionId, status, draft: value, applyDraft })
    return <>
      <output data-testid="draft">{JSON.stringify(value)}</output>
      {rewind.hasSavedDraft && <button type="button" onClick={rewind.insertSavedDraft}>Insert saved draft</button>}
    </>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    sessionId = `rewind-lifetime-${crypto.randomUUID()}`
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const render = (status: SessionHistoryRewindStatus | undefined, initialDraft = blank()) =>
    act(async () => root.render(<Harness status={status} initialDraft={initialDraft} />))
  const currentDraft = () => JSON.parse(container.querySelector('[data-testid="draft"]')!.textContent!) as ChatComposerDraft

  it('restores modified pending edits across remounts, retains post-commit drafts, and preserves original draft on undo', async () => {
    const before = draft('before')
    const rewind = pending('pending-remount')
    const status = { pending: rewind, markers: [rewind] }
    await render(noRewind, before)
    await render(status)
    const changed = draft('edited-pending')
    await act(async () => editDraft(changed))
    await act(async () => root.render(null))
    await render(status)
    expect(currentDraft()).toEqual(changed)
    await render(noRewind)
    expect(currentDraft()).toEqual(before)

    const rewind2 = pending('insert-before-undo')
    await render({ pending: rewind2, markers: [rewind2] })
    await act(async () => container.querySelector('button')!.click())
    expect(currentDraft().text).toContain(before.text)
    await render(noRewind)
    expect(currentDraft()).toEqual(before)

    const rewind3 = pending('committed-remount')
    await render({ pending: rewind3, markers: [rewind3] })
    const committed: SessionHistoryRewindStatus = { pending: null, markers: [{ ...rewind3, status: 'committed', committedMessageId: 'replacement-user' }] }
    await render(committed)
    const fresh = draft('new-unsent-after-commit')
    await act(async () => editDraft(fresh))
    await act(async () => root.render(null))
    await render(committed)
    expect(currentDraft()).toEqual(fresh)
  })

  it('keeps cached pending edits across unknown Host status and temporary remounts until explicit undo', async () => {
    const before = draft('before-unknown')
    const rewind = pending('unknown-status')
    await render(noRewind, before)
    await render({ pending: rewind, markers: [rewind] })
    const editing = draft('editing-unknown')
    await act(async () => editDraft(editing))
    await render(undefined)
    expect(currentDraft()).toEqual(editing)
    await act(async () => root.render(null))
    await render(undefined)
    expect(currentDraft()).toEqual(editing)
    await render(noRewind)
    expect(currentDraft()).toEqual(before)
  })
})

describe('useSessionTranscriptWindow', () => {
  const rows = Array.from({ length: 1024 }, (_, index): ChatMessage & { isComplete: boolean; historySequence: number } => ({
    id: `m-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', content: `${index}:${'正文'.repeat(1024)}`,
    timestamp: index, historySequence: index + 1, isComplete: true,
  }))
  const recent = rows.slice(-64)
  let resolvePending: ((page: RendererMessagePage) => void) | null = null
  let pause = false
  let revision = 1
  let root: Root
  let host: HTMLDivElement
  let controller: ReturnType<typeof useSessionTranscriptWindow>
  let beforeStore: ReturnType<typeof useWorkbenchStore.getState>

  function pageFor({ beforeMessageId, afterMessageId, aroundMessageId, limit = 64 }: RendererMessagePageRequest): RendererMessagePage {
    const index = (id: string | null | undefined) => rows.findIndex(message => message.id === id)
    const newer = index(afterMessageId), older = index(beforeMessageId), around = index(aroundMessageId)
    const start = newer >= 0 ? newer + 1 : around >= 0 ? Math.max(0, around - 32) : older >= 0 ? Math.max(0, older - limit) : rows.length - limit
    const end = older >= 0 ? older : Math.min(rows.length, start + limit)
    return { messages: rows.slice(start, end), hasMore: start > 0, hasNewer: end < rows.length, historyRevision: revision, firstHistorySequence: start + 1, lastHistorySequence: end }
  }

  const loadMessagePage = vi.fn((request: RendererMessagePageRequest) => (pause
    ? new Promise<RendererMessagePage>(resolve => { resolvePending = resolve })
    : Promise.resolve(pageFor(request))))

  function Harness({ sessionId = 'chat', messages = recent }: { sessionId?: string; messages?: readonly ChatMessage[] }) {
    controller = useSessionTranscriptWindow({ sessionId, messages, visible: true, enabled: true, history: { hasMore: true, loading: false, historyRevision: revision } })
    return null
  }
  function StoreHarness() {
    const messages = useWorkbenchStore(state => state.messages)
    const history = useWorkbenchStore(state => state.messageHistoryBySession.chat)
    controller = useSessionTranscriptWindow({ sessionId: 'chat', messages, visible: true, enabled: true, history })
    return null
  }
  function longTurn() {
    const user = { ...rows[0]!, content: 'Compare the images' }
    const steps = Array.from({ length: 270 }, (_, index) => ({ ...rows[index + 1]!, role: 'assistant' as const, content: `step ${index}` }))
    const terminal = { ...steps.at(-1)!, id: 'reply', content: 'Done', historySequence: 272 }
    const streaming: ChatMessage = { ...terminal, content: 'Comparing', historySequence: undefined, isComplete: false }
    const committed = [user, ...steps, terminal]
    const publish = (messages: ChatMessage[], first: number, hasMore: boolean, nextRev: number, latestPageStartId?: string) => {
      useWorkbenchStore.getState().setMessagesForSession('chat', messages, { loading: false, hasMore, historyRevision: nextRev, firstHistorySequence: first, oldestMessageId: messages[0]!.id, latestPageStartId })
    }
    return { user, streaming, committed, publish }
  }

  beforeEach(() => {
    revision = 1; pause = false; resolvePending = null
    loadMessagePage.mockReset().mockImplementation((request: RendererMessagePageRequest) => (pause
      ? new Promise<RendererMessagePage>(resolve => { resolvePending = resolve })
      : Promise.resolve(pageFor(request))))
    beforeStore = useWorkbenchStore.getState()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { supportsBidirectionalMessagePages: true, loadMessagePage })
    host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useWorkbenchStore.setState(beforeStore, true)
    vi.unstubAllGlobals()
  })

  it.each(['whole turn', 'latest page', 'merged index refresh'] as const)('keeps a just-viewed long turn across a %s receipt and releases it on the next turn', async delivery => {
    const { user, streaming, committed, publish } = longTurn()
    useWorkbenchStore.setState({ currentSessionId: 'chat' })
    publish([user, streaming], 1, false, 1)
    await act(async () => root.render(<StoreHarness />))
    const tail = committed.slice(-64)
    if (delivery !== 'whole turn') {
      const pageBefore = (cursor: string) => {
        const end = committed.findIndex(row => row.id === cursor)
        const start = Math.max(0, end - 64)
        return { messages: committed.slice(start, end), firstHistorySequence: start + 1, lastHistorySequence: end, historyRevision: 2, hasMore: start > 0, hasNewer: true }
      }
      let finish!: (page: RendererMessagePage) => void
      loadMessagePage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      for (let cursor = committed.indexOf(tail[0]!) - 64; cursor > 0; cursor -= 64) {
        loadMessagePage.mockImplementationOnce(request => Promise.resolve(pageBefore(request.beforeMessageId!)))
      }
      await act(async () => (delivery === 'merged index refresh'
        ? publish([user, ...tail], 1, false, 2, tail[0]!.id)
        : publish([user, ...tail], tail[0]!.historySequence, true, 2)))
      expect(controller.settling).toBe(true)
      expect(controller.messages).toEqual([user, streaming])
      await act(async () => finish(pageBefore(tail[0]!.id)))
      expect(loadMessagePage.mock.calls.every(([request]) => request.limit === 64 && request.beforeMessageId)).toBe(true)
    } else {
      await act(async () => publish(committed, 1, false, 2))
      expect(loadMessagePage).not.toHaveBeenCalled()
    }
    expect(controller.settling).toBe(false)
    expect(controller.hasOlder).toBe(false)
    expect(controller.messages).toEqual(committed)
    const bounded = useWorkbenchStore.getState().messages
    expect(bounded).toEqual(committed.slice(-RETAINED_TRANSCRIPT_MESSAGE_COUNT))
    const next = { ...user, id: 'next', historySequence: 273 }
    await act(async () => publish([...bounded, next], bounded[0]!.historySequence!, true, 3))
    expect(controller.messages).toEqual([...bounded, next])
    expect(controller.hasOlder).toBe(true)
  })

  it('ignores late gap reads on newer turns, parks readers at remembered anchors, and bounds live Store tails', async () => {
    const { user, streaming, committed, publish } = longTurn()
    useWorkbenchStore.setState({ currentSessionId: 'chat' })
    publish([user, streaming], 1, false, 1)
    await act(async () => root.render(<StoreHarness />))
    const tail = committed.slice(-64)
    pause = true
    await act(async () => publish(tail, tail[0]!.historySequence, true, 2))
    const next = { ...user, id: 'new-turn', historySequence: 273 }
    await act(async () => publish([...tail, next], tail[0]!.historySequence, true, 3))
    await act(async () => resolvePending!({ messages: [user], hasMore: false, firstHistorySequence: 1, lastHistorySequence: 1, historyRevision: 2 }))
    expect(controller.messages).toEqual([...tail, next])
    expect(controller.settling).toBe(false)

    pause = false
    await act(async () => publish([user, streaming], 1, false, 4))
    await act(async () => publish(committed, 1, false, 5))
    controller.rememberAnchor(user.id)
    const boundedTail = useWorkbenchStore.getState().messages
    loadMessagePage.mockResolvedValueOnce({ messages: committed.slice(0, 64), hasMore: false, hasNewer: true, firstHistorySequence: 1, lastHistorySequence: 64, historyRevision: 6 })
    await act(async () => publish([...boundedTail, { ...user, id: 'next-anchor', historySequence: 273 }], boundedTail[0]!.historySequence!, true, 6))
    expect(loadMessagePage).toHaveBeenCalledWith(expect.objectContaining({ aroundMessageId: user.id }))
    expect(controller.detached).toBe(true)
    expect(controller.messages[0]!.id).toBe(user.id)
    expect(controller.hasNewer).toBe(true)

    const live = [...rows.slice(0, 302), { ...rows[303], id: 'pending', historySequence: undefined, isComplete: false as const } satisfies ChatMessage]
    await act(async () => {
      useWorkbenchStore.setState({ currentSessionId: 'chat', messages: live, messagesBySession: { chat: live }, messageHistoryBySession: { chat: { hasMore: false, loading: false, historyRevision: 1 } } })
      root.render(<StoreHarness />)
    })
    const compactedLive = useWorkbenchStore.getState().messages
    expect(compactedLive.length).toBeGreaterThanOrEqual(RETAINED_TRANSCRIPT_MESSAGE_COUNT)
    expect(compactedLive.length).toBeLessThanOrEqual(RETAINED_TRANSCRIPT_MESSAGE_COUNT + 2)
    expect(compactedLive[0]?.role).toBe('user')
    expect(compactedLive.at(-1)?.id).toBe('pending')
    expect(useWorkbenchStore.getState().messageHistoryBySession.chat?.hasMore).toBe(true)
  })

  it('evicts old pages bidirectionally, honors anchor guards, rebases on revision, and keeps live replies attached until evicted', async () => {
    await act(async () => root.render(<Harness />))
    let peak = controller.messages.length
    for (let index = 0; index < 15; index++) {
      await act(async () => { expect(await controller.loadEdge('older')).toBe(true) })
      peak = Math.max(peak, controller.messages.length)
    }
    expect(peak).toBe(RETAINED_TRANSCRIPT_MESSAGE_COUNT)
    expect(controller.messages[0]?.id).toBe('m-0')
    expect(controller.messages.at(-1)?.id).toBe('m-191')
    expect(controller.hasNewer).toBe(true)
    expect(controller.hasOlder).toBe(false)
    for (let index = 0; index < 13; index++) {
      await act(async () => { expect(await controller.loadEdge('newer')).toBe(true) })
      expect(controller.messages).toHaveLength(RETAINED_TRANSCRIPT_MESSAGE_COUNT)
    }
    expect(controller.messages.at(-1)?.id).toBe('m-1023')
    expect(controller.hasNewer).toBe(false)
    await act(async () => { expect(await controller.around('m-130')).toBe(true) })
    expect(controller.messages.some(message => message.id === 'm-130')).toBe(true)
    await act(async () => controller.returnToLatest())
    expect(controller.messages).toBe(recent)
    expect(controller.detached).toBe(false)

    const stillReading = vi.fn(() => false)
    let read!: Promise<boolean>
    pause = true
    await act(async () => { read = controller.loadEdge('older', 'm-965', stillReading) })
    await act(async () => resolvePending!(pageFor({ sessionId: 'chat', beforeMessageId: 'm-960' })))
    await expect(read).resolves.toBe(false)
    expect(stillReading).toHaveBeenCalledOnce()

    pause = false
    loadMessagePage.mockClear()
    await act(async () => { expect(await controller.around('m-300')).toBe(true) })
    revision = 2
    await act(async () => root.render(<Harness />))
    expect(loadMessagePage).toHaveBeenCalledTimes(2)
    expect(loadMessagePage).toHaveBeenLastCalledWith(expect.objectContaining({ aroundMessageId: 'm-300' }))
    pause = true
    await act(async () => { read = controller.loadEdge('older') })
    await act(async () => root.render(<Harness sessionId="another" />))
    await act(async () => resolvePending!(pageFor({ sessionId: 'chat', beforeMessageId: 'm-268' })))
    await expect(read).resolves.toBe(false)

    pause = false
    const streaming: ChatMessage = { id: 'streaming', role: 'assistant', content: 'chunk-1', timestamp: 2000, isComplete: false }
    await act(async () => root.render(<Harness messages={[...recent, streaming]} />))
    expect(controller.detached).toBe(true)
    expect(controller.messages.some(message => message.id === 'm-300')).toBe(true)
    await act(async () => controller.returnToLatest())
    await act(async () => { expect(await controller.loadEdge('older')).toBe(true) })
    expect(controller.messages.at(-1)).toMatchObject({ id: 'streaming', content: 'chunk-1' })
    const updated: ChatMessage = { ...streaming, content: 'chunk-1 chunk-2' }
    await act(async () => root.render(<Harness messages={[...recent, updated]} />))
    expect(controller.messages.at(-1)).toMatchObject({ id: 'streaming', content: 'chunk-1 chunk-2' })
    await act(async () => { expect(await controller.loadEdge('older')).toBe(true) })
    await act(async () => { expect(await controller.loadEdge('older')).toBe(true) })
    expect(controller.messages.some(message => message.id === 'streaming')).toBe(false)
    await act(async () => { expect(await controller.loadEdge('newer')).toBe(true) })
    expect(controller.messages.at(-1)).toMatchObject({ id: 'streaming', content: 'chunk-1 chunk-2' })
  })

  it('counts contiguous same-callId live voice turns as one visual unit without premature live-tail compaction', async () => {
    const normal = Array.from({ length: 100 }, (_, i): ChatMessage => ({
      id: `n-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Normal ${i}`,
      timestamp: i + 1,
      historySequence: i + 1,
      isComplete: true,
    }))
    const voice = Array.from({ length: 132 }, (_, i): ChatMessage => ({
      id: `v-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Voice ${i}`,
      timestamp: 200 + i,
      historySequence: 101 + i,
      isComplete: true,
      meta: {
        hbsLiveVoiceCallTurnV1: {
          schemaVersion: 1,
          callId: 'live-call-retention',
          turnIndex: Math.floor(i / 2),
          startedAt: 200,
        },
      },
    }))
    const combined = [...normal, ...voice]
    useWorkbenchStore.setState({
      currentSessionId: 'chat',
      messages: combined,
      messagesBySession: { chat: combined },
      messageHistoryBySession: { chat: { hasMore: false, loading: false, historyRevision: 1, oldestMessageId: 'n-0', firstHistorySequence: 1 } },
    })
    await act(async () => root.render(<StoreHarness />))
    // 100 normal + 1 coalesced voice call = 101 visual units (< 192), so all 232 raw rows remain intact.
    expect(useWorkbenchStore.getState().messages).toHaveLength(232)
    expect(controller.messages).toHaveLength(232)
    expect(controller.messages[0]?.id).toBe('n-0')
  })
})

describe('useChatRuntimeTaskController', () => {
  let root: Root
  let container: HTMLDivElement
  let controller: ReturnType<typeof useChatRuntimeTaskController>
  let rows: ProviderNeutralCommandTaskLifecycleSnapshot[]
  const list = vi.fn(), remove = vi.fn(), output = vi.fn(), toast = vi.fn()
  const ui = { confirm: vi.fn<WorkbenchUi['confirm']>(), notify: vi.fn(), tip: vi.fn() }
  const messages: [] = []

  function Probe({ sessionId = 'session-a', generating = false, workspacePath = 'F:/fixture' }: { sessionId?: string; generating?: boolean; workspacePath?: string }) {
    controller = useChatRuntimeTaskController({
      visible: true, messages, isGenerating: generating, currentSessionId: sessionId, workspacePath, connectionStatus: 'connected', addToast: toast,
      t: (key, params) => (params?.label ? `${key} ${params.label}` : key),
      selectedBackendType: 'native_agent', selectedModel: 'fixture', currentModel: undefined, thinkingTier: 'off', getConversationContextBeforeSend: () => null,
    })
    return null
  }

  const mount = (sessionId?: string, generating = false, workspacePath?: string) => act(async () => root.render(
    <WorkbenchUiContext.Provider value={ui}><Probe sessionId={sessionId} generating={generating} workspacePath={workspacePath} /></WorkbenchUiContext.Provider>,
  ))

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => { queueMicrotask(callback); return 1 })
    vi.stubGlobal('cancelIdleCallback', vi.fn())
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'session-a', currentWorkspace: { id: 'fixture', name: 'Fixture', path: 'F:/fixture', branch: 'main' } })
    rows = [{ taskId: 'task', status: 'completed', createdAt: '2026-09-18T00:00:00Z', updatedAt: '2026-09-18T00:00:12Z', exitCode: 0 }]
    list.mockReset().mockImplementation(async () => rows)
    remove.mockReset().mockImplementation(async ({ taskIds }) => { rows = rows.filter((task) => !taskIds.includes(task.taskId)); return { ok: true, removedTaskIds: taskIds, skippedTaskIds: [] } })
    output.mockReset(); toast.mockReset(); mocks.sendChatMessage.mockReset().mockResolvedValue(undefined)
    ui.confirm.mockReset().mockResolvedValue(false)
    vi.stubGlobal('workbench', { listProviderNeutralCommandTasks: list, removeProviderNeutralCommandTaskHistory: remove, readProviderNeutralCommandTaskOutput: output })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('aborts pending stop confirmation when a task is replaced or finishes', async () => {
    const cancel = vi.fn()
    Object.assign(window.workbench, { cancelProviderNeutralCommandTask: cancel })
    rows = [{ ...rows[0], status: 'running', description: 'Index files' }]
    await mount()
    for (const replacement of [{ ...rows[0], createdAt: '2026-09-19T00:00:00Z' }, { ...rows[0], createdAt: '2026-09-19T00:00:00Z', status: 'completed' as const }]) {
      const ask = deferred<boolean>()
      ui.confirm.mockReturnValueOnce(ask.promise)
      const stopping = controller.cancelProviderNeutralTask(controller.runtimeTaskCenterPanelTasks[0])
      expect(ui.confirm.mock.lastCall?.[0].body).toContain('Index files')
      await act(async () => dispatchProviderNeutralCommandTaskBridgeEvent({ sessionId: 'session-a', workspacePath: 'F:/fixture', task: replacement }))
      expect(ui.confirm.mock.lastCall?.[0].signal?.aborted).toBe(true)
      await act(async () => { ask.resolve(true); await stopping })
      expect(cancel).not.toHaveBeenCalled()
    }
  })

  it.each(['session', 'workspace', 'unmount'] as const)('discards a pending stop on %s change', async change => {
    rows = [{ ...rows[0], status: 'backgrounded' }]
    const ask = deferred<boolean>()
    const cancel = vi.fn()
    Object.assign(window.workbench, { cancelProviderNeutralCommandTask: cancel })
    ui.confirm.mockReturnValueOnce(ask.promise)
    await mount()
    const stopping = controller.cancelProviderNeutralTask(controller.runtimeTaskCenterPanelTasks[0])
    if (change === 'unmount') await act(async () => root.render(null))
    else if (change === 'workspace') await mount('session-a', false, 'F:/other')
    else await mount('session-b')
    expect(ui.confirm.mock.lastCall?.[0].signal?.aborted).toBe(true)
    await act(async () => { ask.resolve(true); await stopping })
    expect(cancel).not.toHaveBeenCalled()
  })

  it('deduplicates stop clicks and redacts secrets in localized legacy abort dialogs', async () => {
    rows = [{ ...rows[0], status: 'running' }]
    const request = deferred<{ ok: boolean }>()
    const cancel = vi.fn().mockReturnValue(request.promise)
    const abort = vi.fn().mockResolvedValue({ ok: true })
    Object.assign(window.workbench, { cancelProviderNeutralCommandTask: cancel, abortRuntimeCommandTask: abort })
    await mount()
    const task = controller.runtimeTaskCenterPanelTasks[0]
    await controller.cancelProviderNeutralTask(task)
    expect(cancel).not.toHaveBeenCalled()
    const ask = deferred<boolean>()
    ui.confirm.mockReturnValueOnce(ask.promise)
    const stopping = controller.cancelProviderNeutralTask(task)
    await controller.cancelProviderNeutralTask(task)
    expect(ui.confirm).toHaveBeenCalledTimes(2)
    await act(async () => { ask.resolve(true) })
    await controller.cancelProviderNeutralTask(task)
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId: task.taskId, sessionId: 'session-a', workspacePath: 'F:/fixture' })
    await act(async () => { request.resolve({ ok: false }); await stopping })
    expect(toast).toHaveBeenCalledWith({ type: 'warning', message: 'chatView.runtimeTaskActiveCard.cancelFailed' })
    expect(controller.providerNeutralTaskActionKey).toBeNull()

    const legacy = {
      taskId: 'legacy-42', command: 'node test.js sk-notarealkey', sessionId: 'session-a', workspacePath: 'F:/fixture',
      status: 'backgrounded' as const, startedAt: '2026-09-18T01:00:00Z', durationMs: 5000, backgrounded: true, logPath: '',
      outputBytes: 0, foregroundTimeoutMs: 0, timeoutMs: 0, stallWatchdogMs: 0, maxOutputBytes: 0,
    }
    await act(async () => dispatchRuntimeCommandTaskBridgeEvent(legacy))
    const askLegacy = deferred<boolean>()
    ui.confirm.mockReturnValueOnce(askLegacy.promise)
    const legacyStop = controller.runtimeCommandWaitControls!.onAbort(legacy)
    const dialog = ui.confirm.mock.lastCall![0]
    expect(dialog.title).toBe('chatView.runtimeTaskCenter.stop')
    expect(dialog.body).toContain('legacy-42')
    expect(dialog.body).not.toContain('sk-notarealkey')
    await act(async () => dispatchRuntimeCommandTaskBridgeEvent({ ...legacy, status: 'completed' }))
    expect(dialog.signal?.aborted).toBe(true)
    await act(async () => { askLegacy.resolve(true); await legacyStop })
    expect(abort).not.toHaveBeenCalled()
    const next = { ...legacy, taskId: 'legacy-43' }
    await act(async () => dispatchRuntimeCommandTaskBridgeEvent(next))
    ui.confirm.mockResolvedValueOnce(true)
    await act(async () => { await controller.runtimeCommandWaitControls!.onAbort(next) })
    expect(abort).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: 'legacy-43' }))
  })

  it('handles background, cancel, and clear history actions with failure warnings', async () => {
    rows = [{ ...rows[0], status: 'running' }]
    const background = vi.fn(async () => { rows = [{ ...rows[0], status: 'backgrounded' }]; return { ok: true } })
    const cancel = vi.fn(async () => { rows = [{ ...rows[0], status: 'cancelled' }]; return { ok: true } })
    const clear = vi.fn(async () => { rows = []; return { ok: true, failedCount: 0, skippedCount: 0 } })
    Object.assign(window.workbench, { backgroundProviderNeutralCommandTask: background, cancelProviderNeutralCommandTask: cancel, clearProviderNeutralCommandTaskHistory: clear })
    ui.confirm.mockResolvedValueOnce(true)
    await mount()
    await act(async () => controller.backgroundProviderNeutralTask(controller.runtimeTaskCenterPanelTasks[0]))
    expect(controller.runtimeCommandLifecycleForMessageList[0]?.status).toBe('backgrounded')
    expect(toast).not.toHaveBeenCalled()
    background.mockResolvedValueOnce({ ok: false })
    await act(async () => controller.backgroundProviderNeutralTask(controller.runtimeTaskCenterPanelTasks[0]))
    expect(toast).toHaveBeenLastCalledWith({ type: 'warning', message: 'chatView.runtimeTaskActiveCard.backgroundFailed' })
    toast.mockClear()
    await act(async () => controller.cancelProviderNeutralTask(controller.runtimeTaskCenterPanelTasks[0]))
    expect(controller.runtimeCommandLifecycleForMessageList[0]?.status).toBe('cancelled')

    await act(async () => controller.clearProviderNeutralTaskHistory())
    expect(controller.runtimeTaskCenterPanelTasks).toEqual([])
    expect(toast).not.toHaveBeenCalled()
    clear.mockResolvedValueOnce({ ok: true, failedCount: 1, skippedCount: 0 })
    await act(async () => controller.clearProviderNeutralTaskHistory())
    expect(toast).toHaveBeenLastCalledWith({ type: 'warning', message: 'chatView.runtimeTaskCenter.clearPartial' })
  })

  it('rejects stale list/output responses on removal, isolates session switches, and reports removal errors', async () => {
    await mount()
    const previous = [...rows]
    const pendingList = deferred<ProviderNeutralCommandTaskLifecycleSnapshot[]>()
    list.mockReturnValueOnce(pendingList.promise)
    await mount('session-a', true)
    await act(async () => controller.removeProviderNeutralTaskHistory([controller.runtimeTaskCenterPanelTasks[0]!]))
    await act(async () => pendingList.resolve(previous))
    expect(controller.runtimeTaskCenterPanelTasks).toEqual([])

    await act(async () => root.render(null))
    rows = [...previous]
    await mount()
    const pendingOutput = deferred<{ ok: true; status: 'completed'; content: string; nextOffset: number; hasMore: boolean; localEvidenceTruncated: boolean }>()
    output.mockReturnValueOnce(pendingOutput.promise)
    let reading!: Promise<void>
    await act(async () => { reading = controller.loadRuntimeTaskCenterOutput(controller.runtimeTaskCenterPanelTasks[0]!) })
    await act(async () => controller.removeProviderNeutralTaskHistory([controller.runtimeTaskCenterPanelTasks[0]!]))
    await act(async () => { pendingOutput.resolve({ ok: true, status: 'completed', content: 'late bytes', nextOffset: 10, hasMore: false, localEvidenceTruncated: false }); await reading })
    expect(controller.runtimeTaskCenterOutputStateByTaskKey).toEqual({})

    await act(async () => root.render(null))
    rows = [...previous]
    await mount()
    remove.mockResolvedValueOnce({ ok: false, reasonCode: 'task_history_remove_failed' })
    await act(async () => { await expect(controller.removeProviderNeutralTaskHistory(controller.runtimeTaskCenterPanelTasks)).rejects.toThrow('taskHistoryRemoveFailed') })
    expect(controller.runtimeTaskCenterPanelTasks).toHaveLength(1)

    const pendingRemove = deferred<{ ok: true; removedTaskIds: string[]; skippedTaskIds: string[] }>()
    remove.mockReturnValueOnce(pendingRemove.promise)
    let removing!: Promise<void>
    await act(async () => { removing = controller.removeProviderNeutralTaskHistory(controller.runtimeTaskCenterPanelTasks) })
    await act(async () => { useWorkbenchStore.setState({ currentSessionId: 'session-b' }) })
    await mount('session-b')
    await act(async () => { pendingRemove.resolve({ ok: true, removedTaskIds: ['task'], skippedTaskIds: [] }); await removing })
    expect(controller.runtimeTaskCenterPanelTasks.map((task) => task.taskId)).toEqual(['task'])
    expect(controller.providerNeutralTaskHistoryClearBusy).toBe(false)
  })

  it('delegates task notification handling to Main via userTurn without local store writes or legacy fields', async () => {
    const addMessageSpy = vi.fn(useWorkbenchStore.getState().addMessageToSession)
    useWorkbenchStore.setState({ addMessageToSession: addMessageSpy, messages: [] })
    await mount()
    const notification: RuntimeTaskNotification = {
      id: 'notif-1', priority: 'now', kind: 'background_command', taskId: 'task-1', sessionId: 'session-a',
      workspacePath: 'F:/fixture', status: 'failed', title: 'Build failed', message: 'Exit code 1', createdAt: '2026-09-18T00:01:00Z',
    }
    await act(async () => dispatchRuntimeTaskNotificationBridgeEvent(notification))
    expect(controller.visibleRuntimeTaskNotifications.map((item) => item.id)).toEqual(['notif-1'])
    let handled = false
    await act(async () => { handled = await controller.handleRuntimeTaskNotification(notification) })
    expect(handled).toBe(true)
    const [targetSessionId, content, options] = mocks.sendChatMessage.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(targetSessionId).toBe('session-a')
    expect(content).toContain('通知状态：failed')
    expect(options).toMatchObject({ userTurn: { version: 1, messageId: expect.any(String), displayContent: content }, backendType: 'native_agent', model: 'fixture', thinkingTier: 'off' })
    expect(options).not.toHaveProperty('composerQuotes')
    expect(options).not.toHaveProperty('workflowIntent')
    expect(options).not.toHaveProperty('runtimeTaskNotificationAction')
    expect(addMessageSpy).not.toHaveBeenCalled()
    expect(controller.visibleRuntimeTaskNotifications).toEqual([])
  })
})

describe('useChatTurnControl subscriptions and steering receipts', () => {
  const snapshot = (sessionId: string, revision: number): ChatTurnControlSnapshot => ({
    version: 1, sessionId, revision, queue: [], pausedReason: null, active: true, defaultMode: 'queue',
  })
  let root: Root
  let container: HTMLDivElement
  let model: ChatTurnControlModel
  const invoke = vi.fn()
  const listeners = new Set<(snapshot: ChatTurnControlSnapshot) => void>()
  const receipts = new Set<(event: ChatSteeringAcceptedEvent) => void>()
  const renderedReceipts: Array<{ sessionId: string; accepted: string | null }> = []

  function Probe({ sessionId }: { sessionId: string }) {
    model = useChatTurnControl(sessionId)
    renderedReceipts.push({ sessionId, accepted: model.acceptedMessageId })
    return null
  }
  function NullableProbe({ sessionId }: { sessionId: string | null }) {
    model = useChatTurnControl(sessionId)
    return null
  }
  function BridgeProbe() { useWorkbenchBridge(); return null }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(workbenchConnection, 'connect').mockImplementation(() => {})
    vi.spyOn(workbenchConnection, 'disconnect').mockImplementation(() => {})
    invoke.mockReset(); listeners.clear(); receipts.clear(); renderedReceipts.length = 0
    vi.stubGlobal('workbench', {
      chatTurnControl: invoke,
      onChatTurnControlChanged: (listener: (snapshot: ChatTurnControlSnapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      onChatSteeringAccepted: (listener: (event: ChatSteeringAcceptedEvent) => void) => { receipts.add(listener); return () => receipts.delete(listener) },
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    workbenchConnection.onMessage = null
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('guards against stale receipts, stale broadcasts, session switches, and retains admission errors across draft adoption', async () => {
    invoke.mockResolvedValue({ ok: true, snapshot: { ...snapshot('main', 4), active: false } })
    await act(async () => root.render(<Probe sessionId="main" />))
    const delayed = deferred<ChatTurnControlResult>()
    invoke.mockReturnValueOnce(delayed.promise)
    let pending!: Promise<ChatTurnControlResult>
    await act(async () => { pending = model.request({ type: 'read', sessionId: 'main' }) })
    await act(async () => listeners.forEach(listener => listener({ ...snapshot('main', 4), active: false })))
    await act(async () => { delayed.resolve({ ok: true, snapshot: snapshot('main', 4) }); await pending })
    expect(model.snapshot?.active).toBe(false)

    for (const { live, reply, active } of [{ live: 3, reply: 4, active: false }, { live: 4, reply: 5, active: true }]) {
      const receipt = deferred<ChatTurnControlResult>()
      invoke.mockReturnValueOnce(receipt.promise)
      await act(async () => { pending = model.request({ type: 'read', sessionId: 'main' }) })
      await act(async () => listeners.forEach(listener => listener({ ...snapshot('main', live), active: false })))
      await act(async () => { receipt.resolve({ ok: true, snapshot: { ...snapshot('main', reply), active } }); await pending })
      expect(model.snapshot).toMatchObject({ revision: reply, active })
    }

    const slowRead = deferred<ChatTurnControlResult>()
    invoke.mockImplementation(({ sessionId }) => (sessionId === 'main' ? slowRead.promise : Promise.resolve({ ok: true, snapshot: snapshot('side', 2) })))
    await act(async () => root.render(<Probe sessionId="main" />))
    await act(async () => receipts.forEach(listener => listener({ sessionId: 'main', inputMessageId: 'guide' } as ChatSteeringAcceptedEvent)))
    expect(model.acceptedMessageId).toBe('guide')
    await act(async () => root.render(<Probe sessionId="side" />))
    expect(renderedReceipts.filter(entry => entry.sessionId === 'side').every(entry => entry.accepted === null)).toBe(true)
    await act(async () => slowRead.resolve({ ok: true, snapshot: snapshot('main', 99) }))
    expect(model.snapshot?.sessionId).toBe('side')
    await act(async () => listeners.forEach(listener => listener(snapshot('main', 100))))
    await act(async () => listeners.forEach(listener => listener(snapshot('side', 1))))
    expect(model.snapshot?.revision).toBe(2)

    const initialMainRead = deferred<ChatTurnControlResult>()
    invoke.mockReturnValue(initialMainRead.promise)
    await act(async () => root.render(<Probe sessionId="main" />))
    await act(async () => listeners.forEach(listener => listener(snapshot('main', 4))))
    await act(async () => initialMainRead.resolve({ ok: true, snapshot: snapshot('main', 1) }))
    expect(model.snapshot?.revision).toBe(4)
    await act(async () => receipts.forEach(listener => listener({ sessionId: 'side', inputMessageId: 'other' } as ChatSteeringAcceptedEvent)))
    expect(model.acceptedMessageId).toBeNull()
    await act(async () => receipts.forEach(listener => listener({ sessionId: 'main', inputMessageId: 'guide' } as ChatSteeringAcceptedEvent)))
    expect(model.acceptedMessageId).toBe('guide')

    const admission = deferred<ChatTurnControlResult>()
    const initialRead = deferred<ChatTurnControlResult>()
    invoke.mockImplementation((req: { type: string; sessionId?: string }) => {
      if (req.type === 'preferences') return Promise.resolve({ ok: true, defaultMode: 'queue' })
      if (req.type === 'enqueue') return admission.promise
      if (req.type === 'read' && req.sessionId === 'new-session') return initialRead.promise
      return Promise.resolve({ ok: true, snapshot: snapshot(req.sessionId ?? 'new-session', 1) })
    })
    await act(async () => root.render(<NullableProbe sessionId={null} />))
    let pendingEnqueue!: Promise<ChatTurnControlResult>
    await act(async () => {
      pendingEnqueue = model.request({
        type: 'enqueue', sessionId: 'new-session', mode: 'queue',
        send: { sessionId: 'new-session', requestId: 'req-1', content: 'Hello', backendType: 'native_agent', thinkingTier: 'off', userTurn: { version: 1, messageId: 'msg-1', displayContent: 'Hello' } },
      })
    })
    await act(async () => root.render(<NullableProbe sessionId="new-session" />))
    await act(async () => {
      admission.resolve({ ok: false, error: 'chat_turn_admission_rejected' })
      initialRead.resolve({ ok: true, snapshot: snapshot('new-session', 1) })
      await pendingEnqueue
    })
    expect(model.error).toBe('chat_turn_admission_rejected')
    expect(model.snapshot?.sessionId).toBe('new-session')
  })

  it('replaces pre-steering live output with committed history before appending the next segment', async () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 1, isComplete: true }
    const old: ChatMessage = { id: 'final', role: 'assistant', content: 'Before guidance.', timestamp: 2, isComplete: false }
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', messages: [first, old], messagesBySession: { main: [first, old] } })
    await act(async () => root.render(<BridgeProbe />))
    const prefix = { ...old, id: 'prefix', isComplete: true, historySequence: 2 }
    const guide = { id: 'guide', role: 'user', content: 'guide', timestamp: 3, isComplete: true, historySequence: 3 }
    const event = {
      sessionId: 'main', inputMessageId: 'guide', assistantMessageId: 'final',
      history: {
        type: 'session_history_commit', source: 'chat_user_admission', sessionId: 'main', historyRevision: 2, messageCount: 3,
        session: { id: 'main', title: 'main', createdAt: 1, updatedAt: 3, messageCount: 3 },
        messagePage: { messages: [{ ...first, historySequence: 1 }, prefix, guide], hasMore: false, historyRevision: 2, firstHistorySequence: 1, lastHistorySequence: 3 },
      },
    } as ChatSteeringAcceptedEvent
    await act(async () => receipts.forEach(listener => listener(event)))
    expect(useWorkbenchStore.getState().messages.map(message => [message.id, message.content])).toEqual([
      ['u1', 'first'], ['prefix', 'Before guidance.'], ['guide', 'guide'], ['final', ''],
    ])
    await act(async () => workbenchConnection.onMessage?.({ type: 'response', sessionId: 'main', messageId: 'final', content: 'After guidance.', isComplete: false } as never))
    await vi.waitFor(() => {
      expect(useWorkbenchStore.getState().messages.find(message => message.id === 'final')?.content).toBe('After guidance.')
    })
    expect(useWorkbenchStore.getState().messages.find(message => message.id === 'prefix')?.content).toBe('Before guidance.')
  })
})
