// SPDX-License-Identifier: MPL-2.0
import { unchangedMessagePrefix } from '@shared/chat/messageArrayUpdate'
import type {
  SessionHistoryRewindMutationResult,
  SessionHistoryRewindResult,
  SessionHistoryRewindStatus,
} from '@shared/chat/chatHistoryRewind'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { initialState, useWorkbenchStore } from './index'

const session: SessionInfo = {
  id: 'session-150',
  title: 'Long history',
  createdAt: 1,
  updatedAt: 2,
  messageCount: 150,
}

function chatMessage(index: number, sessionId = session.id): ChatMessage {
  return {
    id: `m${index}`,
    role: index % 2 === 1 ? 'user' : 'assistant',
    content: `message ${index}`,
    timestamp: index,
    isComplete: true,
    meta: { sessionId },
  }
}

function historyMessage(index: number, sessionId = session.id): ChatMessage {
  return {
    ...chatMessage(index, sessionId),
    historySequence: index,
  }
}

function range<T>(start: number, end: number, project: (index: number) => T): T[] {
  return Array.from({ length: end - start + 1 }, (_, offset) => project(start + offset))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('Main-owned paged history mutations', () => {
  const editSessionUserMessageAndTruncate = vi.fn()
  const truncateSessionMessagesFrom = vi.fn()
  const createSessionBranchThrough = vi.fn()
  const loadMessagePage = vi.fn()
  const patchSessionState = vi.fn()
  const updateSessionMeta = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      workbench: {
        editSessionUserMessageAndTruncate,
        truncateSessionMessagesFrom,
        createSessionBranchThrough,
        loadMessagePage,
        patchSessionState,
        updateSessionMeta,
      },
    })
    const visibleMessages = range(55, 150, (index) => ({
      ...chatMessage(index),
      historySequence: index,
    }))
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: session.id,
      sessions: [session],
      messages: visibleMessages,
      messagesBySession: { [session.id]: visibleMessages },
      messageHistoryBySession: {
        [session.id]: {
          hasMore: true,
          loading: false,
          oldestMessageId: 'm55',
        },
      },
    })
  })

  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('publishes concurrent live messages together and keeps the viewed histories intact', () => {
    const backgrounds = Array.from({ length: 8 }, (_, index) => `background-${index}`)
    const base = useWorkbenchStore.getState()
    const backgroundMessages = Object.fromEntries(backgrounds.map((id) => [id, [
      { ...historyMessage(1, id), isComplete: true },
      { ...historyMessage(2, id), isComplete: false },
    ]]))
    useWorkbenchStore.setState({
      sessions: [...base.sessions, ...backgrounds.map((id) => ({ ...session, id }))],
      messagesBySession: { ...base.messagesBySession, ...backgroundMessages },
      workbenchPanel: { ...base.workbenchPanel, tabs: ['session'], sessionId: backgrounds[0] },
    })
    const before = useWorkbenchStore.getState()
    const observed: string[][] = []
    const unsubscribe = useWorkbenchStore.subscribe((state) => {
      observed.push(backgrounds.map((id) => state.messagesBySession[id]?.at(-1)?.content ?? 'missing'))
    })
    try {
      before.updateMessagesInSessions([
        { sessionId: session.id, id: 'm150', partial: { content: 'foreground' } },
        ...backgrounds.map((id) => ({ sessionId: id, id: 'm2', partial: { content: id, thinking: 'reasoning' } })),
      ], { deferProjection: true, ephemeral: true })
    } finally {
      unsubscribe()
    }
    expect(observed).toEqual([backgrounds])
    const after = useWorkbenchStore.getState()
    expect(after.currentSessionId).toBe(session.id)
    expect(after.messages).toHaveLength(96)
    expect(after.messages.at(-1)?.content).toBe('foreground')
    expect(after.messagesBySession[session.id]).toBe(after.messages)
    expect(after.messages[0]).toBe(before.messages[0])
    expect(unchangedMessagePrefix(before.messages, after.messages)).toBe(before.messages.length - 1)
    for (const id of backgrounds) {
      expect(after.messagesBySession[id].at(-1)).toMatchObject({ content: id, thinking: 'reasoning', isComplete: false })
      expect(before.messagesBySession[id].at(-1)?.content).toBe('message 2')
    }
    expect(patchSessionState).not.toHaveBeenCalled()
    expect(updateSessionMeta).not.toHaveBeenCalled()
  })

  it('applies ordered identity changes within a batch without reviving deleted rows', () => {
    const before = useWorkbenchStore.getState()
    before.updateMessagesInSessions([
      { sessionId: session.id, id: 'm150', partial: { id: 'durable-tail', content: 'first' } },
      { sessionId: session.id, id: 'durable-tail', partial: { thinking: 'later' } },
      { sessionId: session.id, id: 'm150', partial: { content: 'stale' } },
      { sessionId: 'deleted-session', id: 'm1', partial: { content: 'stale' } },
    ], { ephemeral: true })
    const after = useWorkbenchStore.getState()
    expect(after.messages.at(-1)).toMatchObject({ id: 'durable-tail', content: 'first', thinking: 'later' })
    expect(after.messagesBySession['deleted-session']).toBeUndefined()
    after.updateMessageInSession(session.id, 'durable-tail', { content: 'next flush' }, { ephemeral: true })
    expect(useWorkbenchStore.getState().messages.at(-1)?.content).toBe('next flush')
    expect(before.messages.at(-1)?.id).toBe('m150')
  })

  it('reports idempotent, concurrent and stale earlier-page outcomes without reading Main', async () => {
    useWorkbenchStore.setState((state) => ({
      messageHistoryBySession: {
        ...state.messageHistoryBySession,
        [session.id]: { ...state.messageHistoryBySession[session.id], hasMore: false },
      },
    }))
    await expect(useWorkbenchStore.getState().loadOlderMessagesForSession(session.id))
      .resolves.toBe('exhausted')

    useWorkbenchStore.setState((state) => ({
      messageHistoryBySession: {
        ...state.messageHistoryBySession,
        [session.id]: { ...state.messageHistoryBySession[session.id], hasMore: true, loading: true },
      },
    }))
    await expect(useWorkbenchStore.getState().loadOlderMessagesForSession(session.id))
      .resolves.toBe('already_loading')
    await expect(useWorkbenchStore.getState().loadOlderMessagesForSession('other-session'))
      .resolves.toBe('superseded')
    expect(loadMessagePage).not.toHaveBeenCalled()
  })

  it('loads an open secondary conversation without changing the main conversation or losing its page to cache pruning', async () => {
    const main = { ...session, id: 'main-session' }
    const mainMessages = [historyMessage(999, main.id)]
    useWorkbenchStore.setState((state) => ({
      currentSessionId: main.id,
      sessions: [main, session],
      messages: mainMessages,
      messagesBySession: { ...state.messagesBySession, [main.id]: mainMessages },
      workbenchPanel: { ...state.workbenchPanel, open: true, tabs: ['session'], activeSurface: 'session', sessionId: session.id },
    }))
    loadMessagePage.mockResolvedValueOnce({ messages: range(1, 54, historyMessage), hasMore: false })
    await expect(useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)).resolves.toBe('loaded')
    expect(useWorkbenchStore.getState().messages).toBe(mainMessages)
    expect(useWorkbenchStore.getState().currentSessionId).toBe(main.id)
    expect(useWorkbenchStore.getState().messagesBySession[session.id]).toHaveLength(150)
    useWorkbenchStore.getState().updateMessageInSession(main.id, 'm999', { content: 'Main changed' }, { ephemeral: true })
    expect(useWorkbenchStore.getState().messagesBySession[session.id]).toHaveLength(150)
  })

  it('rejects an earlier-page response when the secondary column has changed sessions', async () => {
    const response = deferred<{ messages: ChatMessage[]; hasMore: boolean }>()
    const mainMessages = [historyMessage(999, 'main-session')]
    useWorkbenchStore.setState((state) => ({
      currentSessionId: 'main-session',
      messages: mainMessages,
      workbenchPanel: { ...state.workbenchPanel, open: true, tabs: ['session'], activeSurface: 'session', sessionId: session.id },
    }))
    loadMessagePage.mockReturnValueOnce(response.promise)
    const request = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)
    useWorkbenchStore.setState((state) => ({ workbenchPanel: { ...state.workbenchPanel, sessionId: 'other-side' } }))
    response.resolve({ messages: range(1, 54, historyMessage), hasMore: false })
    await expect(request).resolves.toBe('superseded')
    expect(useWorkbenchStore.getState().messages).toBe(mainMessages)
    expect(useWorkbenchStore.getState().messagesBySession[session.id]?.[0].id).toBe('m55')
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(false)
  })

  it('edits by durable anchor without replacing the 64-row Renderer page', async () => {
    editSessionUserMessageAndTruncate.mockResolvedValue({
      sessionId: session.id,
      messageCount: 121,
      historyRevision: 152,
    })
    loadMessagePage.mockResolvedValue({
      messages: range(58, 121, historyMessage),
      hasMore: true,
    })

    await useWorkbenchStore.getState().editMessageAndTruncateSession(session.id, 'm121', 'edited')

    expect(editSessionUserMessageAndTruncate).toHaveBeenCalledWith({
      sessionId: session.id,
      messageId: 'm121',
      content: 'edited',
      timestamp: expect.any(Number),
    })
    expect(loadMessagePage).toHaveBeenCalledWith({
      sessionId: session.id,
      limit: 64,
      beforeMessageId: null,
    })
    const state = useWorkbenchStore.getState()
    expect(state.messages).toHaveLength(64)
    expect(state.messages[0]?.id).toBe('m58')
    expect(state.messages.at(-1)?.id).toBe('m121')
    expect(state.messageHistoryBySession[session.id]?.hasMore).toBe(true)
    expect(state.sessions[0]?.messageCount).toBe(121)
  })

  it('truncates durable messages (loaded or unloaded) with and without replayUser restoration', async () => {
    truncateSessionMessagesFrom.mockResolvedValueOnce({
      sessionId: session.id,
      messageCount: 139,
      historyRevision: 152,
      replayUser: {
        id: 'm139',
        content: 'message 139',
        modelContent: 'canonical model prompt 139',
        attachments: [{
          type: 'image',
          name: 'diagram.png',
          mimeType: 'image/png',
          content: 'cGl4ZWxz',
        }],
      },
    })
    loadMessagePage.mockResolvedValueOnce({
      messages: range(76, 139, historyMessage),
      hasMore: true,
    })

    const replayResult = await useWorkbenchStore.getState()
      .truncateMessagesFromSession(session.id, 'm140', { prepareReplayUser: true })

    expect(replayResult.replayUser).toEqual({
      id: 'm139',
      content: 'message 139',
      modelContent: 'canonical model prompt 139',
      attachments: [{
        type: 'image',
        name: 'diagram.png',
        mimeType: 'image/png',
        content: 'cGl4ZWxz',
      }],
    })
    expect(truncateSessionMessagesFrom).toHaveBeenCalledWith({
      sessionId: session.id,
      messageId: 'm140',
      timestamp: expect.any(Number),
      prepareReplayUser: true,
    })
    expect(useWorkbenchStore.getState().sessions[0]?.messageCount).toBe(139)

    truncateSessionMessagesFrom.mockResolvedValueOnce({
      sessionId: session.id,
      messageCount: 20,
      historyRevision: 153,
      messagePage: {
        messages: range(1, 20, historyMessage),
        hasMore: false,
        historyRevision: 153,
        firstHistorySequence: 1,
        lastHistorySequence: 20,
      },
    })

    await useWorkbenchStore.getState().truncateMessagesFromSession(session.id, 'm21')

    expect(truncateSessionMessagesFrom).toHaveBeenLastCalledWith({
      sessionId: session.id,
      messageId: 'm21',
      timestamp: expect.any(Number),
      prepareReplayUser: false,
    })
    expect(useWorkbenchStore.getState().messages).toHaveLength(20)
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]).toMatchObject({
      hasMore: false,
      oldestMessageId: 'm1',
      firstHistorySequence: 1,
      lastHistorySequence: 20,
    })
  })

  it('hydrates a branch from Main for loaded or unloaded anchors and leaves local state untouched on rejection', async () => {
    const targetSessionId = 'branch-session'
    createSessionBranchThrough.mockResolvedValueOnce({
      sessionId: targetSessionId,
      sourceSessionId: session.id,
      throughMessageId: 'm130',
      messageCount: 130,
      historyRevision: 1,
      messagePage: {
        messages: range(67, 130, (index) => historyMessage(index, targetSessionId)),
        hasMore: true,
        historyRevision: 1,
        firstHistorySequence: 35,
        lastHistorySequence: 130,
      },
      session: {
        id: targetSessionId,
        title: 'Branch',
        createdAt: 3,
        updatedAt: 4,
        messageCount: 130,
        metadata: {
          parentSessionId: session.id,
          branchedFromMessageId: 'm130',
        },
      },
    })

    await useWorkbenchStore.getState().cloneMessagesToBranch(session.id, {
      title: 'Branch',
      metadata: { parentSessionId: session.id, branchedFromMessageId: 'm130' },
    }, 'm130')

    const state = useWorkbenchStore.getState()
    expect(createSessionBranchThrough).toHaveBeenCalledWith(expect.objectContaining({
      sourceSessionId: session.id,
      throughMessageId: 'm130',
      title: 'Branch',
      initialMetadata: expect.objectContaining({
        parentSessionId: session.id,
        branchedFromMessageId: 'm130',
      }),
    }))
    expect(createSessionBranchThrough.mock.calls[0]?.[0]).not.toEqual(expect.objectContaining({
      targetSession: expect.anything(),
      timestamp: expect.anything(),
    }))
    expect(state.messagesBySession[session.id]?.[0]?.id).toBe('m55')
    expect(state.messagesBySession[targetSessionId]).toHaveLength(64)
    expect(state.messageHistoryBySession[targetSessionId]?.hasMore).toBe(true)
    expect(state.sessions.find((candidate) => candidate.id === targetSessionId)?.messageCount).toBe(130)
    expect(loadMessagePage).not.toHaveBeenCalled()

    createSessionBranchThrough.mockRejectedValueOnce(new Error('stale anchor'))
    await expect(useWorkbenchStore.getState().cloneMessagesToBranch(session.id, {
      title: 'Failed branch',
    }, 'missing')).rejects.toThrow('stale anchor')
    expect(useWorkbenchStore.getState().sessions.some((candidate) => candidate.title === 'Failed branch'))
      .toBe(false)
  })

  it('hydrates compacted inactive source session metadata when whole-session forking from the sidebar', async () => {
    const targetSessionId = 'whole-branch-inactive'
    const getSessionMetadata = vi.fn().mockResolvedValue({
      preferredModelId: 'gemini-4-argon',
      preferredBackendType: 'native_agent',
      preferredApiProvider: 'google-vertex-ai',
      preferredThinkingTier: 'high',
      preferredWorkspaceId: 'ws-b',
      preferredWorkspacePath: 'F:/repo-b',
      preferredProjectPath: 'F:/repo-b',
      preferredUseWorktree: false,
      preferredExecEnvironment: 'local',
    })
    ;(globalThis.window as unknown as { workbench: Record<string, unknown> }).workbench.getSessionMetadata = getSessionMetadata
    useWorkbenchStore.setState((state) => ({
      currentSessionId: 'active-other',
      currentWorkspace: { id: 'ws-a', name: 'Repo A', path: 'F:/repo-a', branch: 'main', isGitRepo: true },
      useWorktree: true,
      selectedModel: 'claude-opus-4-6',
      workspaces: [
        { id: 'ws-a', name: 'Repo A', path: 'F:/repo-a', branch: 'main', isGitRepo: true },
        { id: 'ws-b', name: 'Repo B', path: 'F:/repo-b', branch: 'main', isGitRepo: true },
      ],
      sessions: [
        ...state.sessions,
        {
          id: 'inactive-source',
          title: '后台会话',
          createdAt: 10,
          updatedAt: 20,
          messageCount: 2,
          workspacePath: 'F:/repo-b',
          model: 'gemini-4-argon',
          backendType: 'native_agent',
        },
      ],
    }))
    createSessionBranchThrough.mockResolvedValue({
      sessionId: targetSessionId,
      sourceSessionId: 'inactive-source',
      throughMessageId: 'm2',
      messageCount: 2,
      historyRevision: 1,
      messagePage: {
        messages: range(1, 2, (index) => historyMessage(index, targetSessionId)),
        hasMore: false,
        historyRevision: 1,
        firstHistorySequence: 1,
        lastHistorySequence: 2,
      },
      session: {
        id: targetSessionId,
        title: '后台会话 · 分叉',
        createdAt: 21,
        updatedAt: 21,
        messageCount: 2,
      },
    })

    await useWorkbenchStore.getState().cloneMessagesToBranch('inactive-source', {
      title: '后台会话 · 分叉',
      parentSessionId: 'inactive-source',
      metadata: {
        parentSessionId: 'inactive-source',
        preferredUseWorktree: false,
      },
    })

    expect(getSessionMetadata).toHaveBeenCalledExactlyOnceWith('inactive-source')
    const sent = createSessionBranchThrough.mock.calls[0]?.[0] as Record<string, unknown>
    expect(sent).not.toHaveProperty('throughMessageId')
    expect(sent).toMatchObject({
      sourceSessionId: 'inactive-source',
      title: '后台会话 · 分叉',
      initialMetadata: expect.objectContaining({
        parentSessionId: 'inactive-source',
        preferredModelId: 'gemini-4-argon',
        preferredApiProvider: 'google-vertex-ai',
        preferredThinkingTier: 'high',
        preferredWorkspaceId: 'ws-b',
        preferredWorkspacePath: 'F:/repo-b',
        preferredUseWorktree: false,
      }),
    })
  })

  it('serializes same-session history mutations and continues after a rejection', async () => {
    const first = deferred<never>()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    truncateSessionMessagesFrom
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({
        sessionId: session.id,
        messageCount: 148,
        historyRevision: 152,
        messagePage: {
          messages: range(53, 148, historyMessage),
          hasMore: true,
          historyRevision: 152,
          firstHistorySequence: 53,
          lastHistorySequence: 148,
        },
      })

    const firstMutation = useWorkbenchStore.getState().truncateMessagesFromSession(session.id, 'm150')
    const secondMutation = useWorkbenchStore.getState().truncateMessagesFromSession(session.id, 'm149')
    await Promise.resolve()

    expect(truncateSessionMessagesFrom).toHaveBeenCalledTimes(1)
    first.reject(new Error('first mutation failed'))
    await expect(firstMutation).rejects.toThrow('first mutation failed')
    const secondResult = await secondMutation

    expect(truncateSessionMessagesFrom.mock.calls.map((call) => call[0].messageId)).toEqual(['m150', 'm149'])
    expect(secondResult).toMatchObject({ messageCount: 148, rendererHydrated: true })
    expect(errorSpy).toHaveBeenCalledWith(
      '[Store] Durable history mutation failed:',
      expect.objectContaining({ message: 'first mutation failed' }),
    )
    errorSpy.mockRestore()
  })

  it('keeps ephemeral overlays and projection metadata visible without persisting to Main', async () => {
    const canonicalSession = useWorkbenchStore.getState().sessions[0]
    await useWorkbenchStore.getState().addMessageToSession(session.id, {
      id: 'assistant-overlay',
      role: 'assistant',
      content: 'live overlay',
      timestamp: 151,
      isComplete: false,
    }, { ephemeral: true })
    useWorkbenchStore.getState().updateMessageInSession(
      session.id,
      'assistant-overlay',
      {
        content: 'updated overlay',
        isComplete: true,
        meta: {
          turnError: { code: 'provider_failed' },
          contextCompactionFold: { id: 'context-compaction:checkpoint-1', segmentId: 'checkpoint-1' },
        },
      },
      { deferProjection: true, ephemeral: true },
    )
    await Promise.resolve()

    expect(useWorkbenchStore.getState().messages.at(-1)).toMatchObject({
      id: 'assistant-overlay',
      content: 'updated overlay',
      isComplete: true,
      meta: {
        turnError: { code: 'provider_failed' },
        contextCompactionFold: { segmentId: 'checkpoint-1' },
      },
    })
    expect(useWorkbenchStore.getState().sessions[0]).toMatchObject({
      id: canonicalSession.id,
      title: canonicalSession.title,
      updatedAt: canonicalSession.updatedAt,
      messageCount: canonicalSession.messageCount,
    })
    expect(updateSessionMeta).not.toHaveBeenCalled()
    expect((window.workbench as unknown as Record<string, unknown>).upsertMessage).toBeUndefined()
  })

  it('updates late and first-duplicate rows without publishing missing-row patches', () => {
    const longMessages = range(1, 1482, chatMessage)
    longMessages[47] = { ...longMessages[47], id: 'duplicate' }
    longMessages[1400] = { ...longMessages[1400], id: 'duplicate' }
    useWorkbenchStore.setState({
      messages: longMessages,
      messagesBySession: { [session.id]: longMessages },
    })

    useWorkbenchStore.getState().updateMessageInSession(
      session.id, 'm1482', { content: 'late update' }, { deferProjection: true, ephemeral: true },
    )
    const afterLateUpdate = useWorkbenchStore.getState().messages
    expect(afterLateUpdate).not.toBe(longMessages)
    expect(afterLateUpdate[1481]).toMatchObject({ id: 'm1482', content: 'late update' })
    expect(afterLateUpdate[1480]).toBe(longMessages[1480])

    useWorkbenchStore.getState().updateMessageInSession(
      session.id, 'duplicate', { content: 'first duplicate only' }, { deferProjection: true, ephemeral: true },
    )
    const afterDuplicateUpdate = useWorkbenchStore.getState().messages
    expect(afterDuplicateUpdate[47]?.content).toBe('first duplicate only')
    expect(afterDuplicateUpdate[1400]?.content).toBe('message 1401')

    useWorkbenchStore.getState().updateMessageInSession(
      session.id, 'm1482', { id: 'renamed-late-message' }, { deferProjection: true, ephemeral: true },
    )
    useWorkbenchStore.getState().updateMessageInSession(
      session.id, 'renamed-late-message', { content: 'updated after rename' }, { deferProjection: true, ephemeral: true },
    )
    const afterRenameUpdate = useWorkbenchStore.getState().messages
    expect(afterRenameUpdate[1481]).toMatchObject({ id: 'renamed-late-message', content: 'updated after rename' })

    useWorkbenchStore.getState().updateMessageInSession(
      session.id, 'missing', { content: 'unreachable' }, { deferProjection: true, ephemeral: true },
    )
    const afterMissingUpdate = useWorkbenchStore.getState()
    expect(afterMissingUpdate.messages).toBe(afterRenameUpdate)
    expect(afterMissingUpdate.messagesBySession[session.id]).toBe(afterMissingUpdate.messages)
  })

  it('settles streaming or running-tool rows on forceStop without touching later rows or persisting metadata', async () => {
    const runningAssistant: ChatMessage = {
      id: 'assistant-running-tool',
      role: 'assistant',
      content: 'Waiting for the tool',
      timestamp: 151,
      isComplete: true,
      toolCalls: [{ id: 'tool-running', name: 'read_file', arguments: {}, status: 'running' }],
      meta: { runtimeActivity: { status: 'running' } },
    }
    const laterSystem: ChatMessage = {
      id: 'later-system-row',
      role: 'system',
      content: 'Activity marker',
      timestamp: 152,
      isComplete: true,
    }
    useWorkbenchStore.setState((state) => {
      const messages = [
        ...state.messages.map((message) => (
          message.id === 'm150' ? { ...message, content: 'partial answer', isComplete: false } : message
        )),
        runningAssistant,
        laterSystem,
      ]
      return { messages, messagesBySession: { ...state.messagesBySession, [session.id]: messages } }
    })

    useWorkbenchStore.getState().forceStopGeneration({ sessionId: session.id, messageId: runningAssistant.id })
    useWorkbenchStore.getState().forceStopGeneration()
    await Promise.resolve()

    const messages = useWorkbenchStore.getState().messages
    expect(messages.at(-1)).toBe(laterSystem)
    expect(messages.find((message) => message.id === runningAssistant.id)).toMatchObject({
      isComplete: true,
      toolCalls: [{ status: 'failed' }],
      meta: { runtimeActivity: { status: 'failed' } },
    })
    expect(messages.find((message) => message.id === 'm150')).toMatchObject({ isComplete: true })
    expect(messages.find((message) => message.id === 'm150')?.content).toContain('partial answer')
    expect(patchSessionState).not.toHaveBeenCalled()
    expect(updateSessionMeta).not.toHaveBeenCalled()
  })

  it('merges terminal and optimistic rows into a newer authoritative suffix', async () => {
    useWorkbenchStore.setState((state) => {
      const currentMessages = state.messages.map((message) => (
        message.id === 'm150' ? { ...message, content: 'live', isComplete: false } : message
      ))
      const optimisticComplete: ChatMessage = {
        id: 'optimistic-user',
        role: 'user',
        content: 'not committed yet',
        timestamp: 151,
        isComplete: true,
      }
      const nextMessages = [...currentMessages, optimisticComplete]
      return {
        messages: nextMessages,
        messagesBySession: { ...state.messagesBySession, [session.id]: nextMessages },
        messageHistoryBySession: {
          ...state.messageHistoryBySession,
          [session.id]: { ...state.messageHistoryBySession[session.id], historyRevision: 150 },
        },
      }
    })
    const terminalMessage = { ...historyMessage(150), content: 'authoritative terminal payload', isComplete: true }
    loadMessagePage
      .mockResolvedValueOnce({
        messages: range(1, 54, historyMessage),
        hasMore: false,
        historyRevision: 151,
        firstHistorySequence: 1,
        lastHistorySequence: 54,
      })
      .mockResolvedValueOnce({
        messages: range(56, 151, (index) => (index === 150 ? terminalMessage : historyMessage(index))),
        hasMore: true,
        historyRevision: 151,
        firstHistorySequence: 56,
        lastHistorySequence: 151,
      })

    const outcome = await useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)

    const state = useWorkbenchStore.getState()
    expect(state.messages.some((message) => message.id === 'm55')).toBe(false)
    expect(state.messages.find((message) => message.id === 'm150')).toMatchObject({
      content: 'authoritative terminal payload',
      historySequence: 150,
      isComplete: true,
    })
    expect(state.messages.at(-1)).toMatchObject({ id: 'optimistic-user', isComplete: true })
    expect(outcome).toBe('superseded')
  })

  it('discards an older-page response invalidated by a history rewrite, session switch, or reselection', async () => {
    useWorkbenchStore.setState((state) => ({
      messageHistoryBySession: {
        ...state.messageHistoryBySession,
        [session.id]: { ...state.messageHistoryBySession[session.id], historyRevision: 150 },
      },
    }))
    const olderPage = deferred<any>()
    loadMessagePage.mockReturnValueOnce(olderPage.promise)
    const loadingOlder = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)

    truncateSessionMessagesFrom.mockResolvedValue({
      sessionId: session.id,
      messageCount: 99,
      historyRevision: 151,
      messagePage: {
        messages: range(4, 99, historyMessage),
        hasMore: true,
        historyRevision: 151,
        firstHistorySequence: 4,
        lastHistorySequence: 99,
      },
    })
    await useWorkbenchStore.getState().truncateMessagesFromSession(session.id, 'm100')

    olderPage.resolve({
      messages: range(1, 54, historyMessage),
      hasMore: false,
      historyRevision: 150,
      firstHistorySequence: 1,
      lastHistorySequence: 54,
    })
    await expect(loadingOlder).resolves.toBe('superseded')
    expect(useWorkbenchStore.getState().messages.some((message) => message.id === 'm1')).toBe(false)
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.historyRevision).toBe(151)

    const nextSession: SessionInfo = { id: 'session-next', title: 'Next session', createdAt: 3, updatedAt: 4, messageCount: 1 }
    useWorkbenchStore.setState((state) => ({ sessions: [...state.sessions, nextSession] }))
    const switchedPage = deferred<any>()
    loadMessagePage.mockImplementation((request: { sessionId: string; beforeMessageId?: string | null }) => {
      if (request.sessionId === session.id && request.beforeMessageId) return switchedPage.promise
      return Promise.resolve({
        messages: [historyMessage(1, nextSession.id)],
        hasMore: false,
        historyRevision: 1,
        firstHistorySequence: 1,
        lastHistorySequence: 1,
      })
    })
    const switchedLoad = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)
    await vi.waitFor(() => expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(true))
    await useWorkbenchStore.getState().switchSession(nextSession.id)
    switchedPage.resolve({
      messages: range(1, 3, historyMessage),
      hasMore: false,
      historyRevision: 151,
      firstHistorySequence: 1,
      lastHistorySequence: 3,
    })
    await expect(switchedLoad).resolves.toBe('superseded')
    expect(useWorkbenchStore.getState().currentSessionId).toBe(nextSession.id)
    const retained = useWorkbenchStore.getState().messagesBySession[session.id]!
    expect(retained).toHaveLength(65)
    expect(retained[0]).toMatchObject({ id: 'm35', role: 'user' })
    expect(retained.at(-1)?.id).toBe('m99')
    expect(retained.map(row => row.id)).toEqual(range(35, 99, index => `m${index}`))
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(false)
  })

  it('releases loading and allows retry when a mutation fails or revision repair is superseded by reselection', async () => {
    const olderPage = deferred<any>()
    loadMessagePage.mockReturnValueOnce(olderPage.promise)
    const loadingOlder = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)
    await vi.waitFor(() => expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(true))

    const mutation = deferred<any>()
    truncateSessionMessagesFrom.mockReturnValueOnce(mutation.promise)
    const mutating = useWorkbenchStore.getState().truncateMessagesFromSession(session.id, 'm100')
    await vi.waitFor(() => expect(truncateSessionMessagesFrom).toHaveBeenCalledOnce())
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(false)
    await expect(useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)).resolves.toBe('busy')
    expect(loadMessagePage).toHaveBeenCalledOnce()

    mutation.reject(new Error('mutation rejected'))
    await expect(mutating).rejects.toThrow('mutation rejected')

    const retrying = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(true)
    olderPage.resolve({
      messages: range(1, 54, historyMessage),
      hasMore: false,
      historyRevision: 150,
      firstHistorySequence: 1,
      lastHistorySequence: 54,
    })
    await expect(loadingOlder).resolves.toBe('superseded')
    await expect(retrying).resolves.toBe('loaded')

    useWorkbenchStore.setState((state) => ({
      messageHistoryBySession: {
        ...state.messageHistoryBySession,
        [session.id]: { ...state.messageHistoryBySession[session.id], hasMore: true, oldestMessageId: 'm55', historyRevision: 1 },
      },
    }))
    const latestPage = deferred<any>()
    loadMessagePage
      .mockResolvedValueOnce({
        messages: range(1, 54, historyMessage),
        hasMore: false,
        historyRevision: 2,
        firstHistorySequence: 1,
        lastHistorySequence: 54,
      })
      .mockReturnValueOnce(latestPage.promise)
    const repairLoad = useWorkbenchStore.getState().loadOlderMessagesForSession(session.id)
    await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledTimes(3))
    await expect(useWorkbenchStore.getState().switchSession(session.id)).resolves.toBe('activated')
    latestPage.resolve({
      messages: range(87, 150, historyMessage),
      hasMore: true,
      historyRevision: 2,
      firstHistorySequence: 87,
      lastHistorySequence: 150,
    })
    await expect(repairLoad).resolves.toBe('superseded')
    expect(useWorkbenchStore.getState().messageHistoryBySession[session.id]?.loading).toBe(false)
  })
})

describe('Host-authoritative session history rewind', () => {
  const primary = 'rewind-session'
  const other = 'other-session'
  const noRewind: SessionHistoryRewindStatus = { pending: null, markers: [] }
  const beginSessionHistoryRewind = vi.fn()
  const undoSessionHistoryRewind = vi.fn()
  const getSessionHistoryRewindStatus = vi.fn()
  const loadMessagePage = vi.fn()

  function rewindMessages(sessionId: string, count = 6): ChatMessage[] {
    return Array.from({ length: count }, (_, index) => ({
      id: `${sessionId}-${index + 1}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message ${index + 1}`,
      timestamp: index + 1,
      historySequence: index + 1,
      isComplete: true,
    }))
  }

  function rewindSession(id: string, count = 6): SessionInfo {
    return { id, title: id, createdAt: 1, updatedAt: 10, messageCount: count }
  }

  function rewindPage(rows: ChatMessage[], revision: number, rewindStatus = noRewind, hasMore = false): RendererMessagePage {
    return {
      messages: rows.map((message) => ({ ...message, isComplete: true })),
      hasMore,
      historyRevision: revision,
      firstHistorySequence: rows[0]?.historySequence ?? null,
      lastHistorySequence: rows.at(-1)?.historySequence ?? null,
      rewindStatus,
    }
  }

  function pending(rewindId = 'rewind-1', index = 3): SessionHistoryRewindStatus {
    const marker = {
      rewindId,
      userMessageId: `${primary}-${index}`,
      prefixAnchorMessageId: index > 1 ? `${primary}-${index - 1}` : null,
      archivedTurnCount: Math.ceil((7 - index) / 2),
      createdAt: 100,
      status: 'pending' as const,
    }
    return {
      pending: {
        ...marker,
        requestId: `request-${rewindId}`,
        draft: {
          messageId: marker.userMessageId,
          content: `editable ${index}`,
          attachments: [{ type: 'image', name: 'diagram.png', mimeType: 'image/png', content: 'aW1hZ2U=' }],
          quotes: [{ sourceRole: 'assistant', scope: 'selection', text: 'quoted source' }],
        },
      },
      markers: [marker],
    }
  }

  function rewindMutation(rows: ChatMessage[], revision: number, rewindStatus: SessionHistoryRewindStatus, sessionId = primary): SessionHistoryRewindMutationResult {
    return {
      sessionId,
      historyRevision: revision,
      messageCount: rows.length,
      session: { ...rewindSession(sessionId, rows.length), updatedAt: revision },
      messagePage: rewindPage(rows, revision, rewindStatus),
      rewindStatus,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      workbench: {
        beginSessionHistoryRewind,
        undoSessionHistoryRewind,
        getSessionHistoryRewindStatus,
        loadMessagePage,
        patchSessionState: vi.fn(),
        updateSessionMeta: vi.fn(),
        setLastSessionId: vi.fn(),
        getSessionMetadata: vi.fn().mockResolvedValue(null),
      },
    })
    const rows = rewindMessages(primary)
    const otherRows = rewindMessages(other, 2)
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: primary,
      sessions: [rewindSession(primary), rewindSession(other, 2)],
      messages: rows,
      messagesBySession: { [primary]: rows, [other]: otherRows },
      messageHistoryBySession: {
        [primary]: { hasMore: false, loading: false, oldestMessageId: rows[0].id, historyRevision: 10, rewindStatus: noRewind },
        [other]: { hasMore: false, loading: false, oldestMessageId: otherRows[0].id, historyRevision: 4, rewindStatus: noRewind },
      },
      pendingAttachments: [{ id: 'local-draft', type: 'file', name: 'draft.txt', mimeType: 'text/plain', size: 1, content: 'eA==' }],
    })
  })

  afterEach(() => {
    useWorkbenchStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('replaces only the target projection and exposes the exact Host draft without changing composer attachments', async () => {
    const status = pending()
    const otherRows = useWorkbenchStore.getState().messagesBySession[other]
    const draftAttachments = useWorkbenchStore.getState().pendingAttachments
    beginSessionHistoryRewind.mockResolvedValue({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 11, status) })

    const result = await useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)
    expect(result).toMatchObject({ ok: true, value: { rendererHydrated: true } })
    expect(beginSessionHistoryRewind).toHaveBeenCalledWith({
      sessionId: primary,
      userMessageId: `${primary}-3`,
      requestId: expect.any(String),
      expectedHistoryRevision: 10,
    })
    const state = useWorkbenchStore.getState()
    expect(state.messages.map((row) => row.id)).toEqual([`${primary}-1`, `${primary}-2`])
    expect(state.messageHistoryBySession[primary].rewindStatus).toEqual(status)
    expect(state.messagesBySession[other]).toEqual(otherRows)
    expect(state.pendingAttachments).toBe(draftAttachments)
    expect(loadMessagePage).not.toHaveBeenCalled()
  })

  it('restores the full Host history on undo, keeps state on rejection, and clears pending only after reply', async () => {
    beginSessionHistoryRewind.mockResolvedValue({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 11, pending()) })
    await useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)

    const failure = { ok: false, error: { code: 'conflict', message: 'A new user turn was already admitted.' } }
    undoSessionHistoryRewind.mockResolvedValueOnce(failure)
    const beforeReject = useWorkbenchStore.getState().messages
    await expect(useWorkbenchStore.getState().undoSessionHistoryRewind(primary, 'rewind-1')).resolves.toEqual(failure)
    expect(useWorkbenchStore.getState().messages).toBe(beforeReject)

    const undo = deferred<SessionHistoryRewindResult<SessionHistoryRewindMutationResult>>()
    undoSessionHistoryRewind.mockReturnValueOnce(undo.promise)
    const result = useWorkbenchStore.getState().undoSessionHistoryRewind(primary, 'rewind-1')
    await vi.waitFor(() => expect(undoSessionHistoryRewind).toHaveBeenCalledTimes(2))
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus?.pending?.rewindId).toBe('rewind-1')
    undo.resolve({ ok: true, value: rewindMutation(rewindMessages(primary), 12, noRewind) })
    await expect(result).resolves.toMatchObject({ ok: true })
    expect(undoSessionHistoryRewind).toHaveBeenLastCalledWith({ sessionId: primary, rewindId: 'rewind-1', expectedHistoryRevision: 11 })
    expect(useWorkbenchStore.getState().messages).toHaveLength(6)
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus?.pending).toBeNull()
  })

  it('serializes expanded rewinds and queries unknown revisions without mutating the old page', async () => {
    beginSessionHistoryRewind
      .mockResolvedValueOnce({ ok: true, value: rewindMutation(rewindMessages(primary, 4), 11, pending('first', 5)) })
      .mockResolvedValueOnce({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 12, pending('expanded', 3)) })
    await Promise.all([
      useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-5`),
      useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`),
    ])
    expect(beginSessionHistoryRewind.mock.calls.map(([request]) => request.expectedHistoryRevision)).toEqual([10, 11])
    expect(beginSessionHistoryRewind.mock.calls[0][0].requestId).not.toBe(beginSessionHistoryRewind.mock.calls[1][0].requestId)
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus?.pending?.rewindId).toBe('expanded')

    useWorkbenchStore.setState((state) => ({
      messageHistoryBySession: { ...state.messageHistoryBySession, [primary]: { hasMore: false, loading: false } },
    }))
    const read = deferred<SessionHistoryRewindResult<{ sessionId: string; historyRevision: number; rewindStatus: SessionHistoryRewindStatus }>>()
    getSessionHistoryRewindStatus.mockReturnValue(read.promise)
    beginSessionHistoryRewind.mockResolvedValueOnce({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 13, pending()) })
    const action = useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)
    await vi.waitFor(() => expect(getSessionHistoryRewindStatus).toHaveBeenCalledWith({ sessionId: primary }))
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].historyRevision).toBeUndefined()
    read.resolve({ ok: true, value: { sessionId: primary, historyRevision: 12, rewindStatus: noRewind } })
    await action
    expect(beginSessionHistoryRewind).toHaveBeenLastCalledWith(expect.objectContaining({ expectedHistoryRevision: 12 }))
  })

  it('rejects stale paging and late rewind replies, isolates inactive caches, and hydrates rewind status on switch', async () => {
    const original = rewindMessages(primary)
    useWorkbenchStore.getState().setMessagesForSession(primary, original.slice(2), {
      hasMore: true, loading: false, oldestMessageId: `${primary}-3`, historyRevision: 10, rewindStatus: noRewind,
    })
    const older = deferred<RendererMessagePage>()
    loadMessagePage.mockReturnValueOnce(older.promise)
    const paging = useWorkbenchStore.getState().loadOlderMessagesForSession(primary)
    beginSessionHistoryRewind.mockResolvedValueOnce({ ok: true, value: rewindMutation(original.slice(0, 2), 11, pending()) })
    await useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)
    older.resolve(rewindPage(original.slice(0, 2), 10))
    await expect(paging).resolves.toBe('superseded')
    expect(useWorkbenchStore.getState().messages.map((row) => row.id)).toEqual([`${primary}-1`, `${primary}-2`])

    const late = deferred<SessionHistoryRewindResult<SessionHistoryRewindMutationResult>>()
    beginSessionHistoryRewind.mockReturnValueOnce(late.promise)
    const lateAction = useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)
    await vi.waitFor(() => expect(beginSessionHistoryRewind).toHaveBeenCalledTimes(2))
    const committed: SessionHistoryRewindStatus = {
      pending: null,
      markers: [{ ...pending().markers[0], status: 'committed', committedMessageId: 'new-user' }],
    }
    const current = [...rewindMessages(primary, 2), { ...rewindMessages(primary, 1)[0], id: 'new-user', historySequence: 7, timestamp: 12 }]
    useWorkbenchStore.getState().setMessagesForSession(primary, current, { hasMore: false, loading: false, historyRevision: 12, rewindStatus: committed })
    useWorkbenchStore.getState().mergeSessionIndex([{ ...rewindSession(primary, 3), updatedAt: 12 }])
    late.resolve({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 11, pending()) })
    await lateAction
    expect(useWorkbenchStore.getState().messages).toBe(current)
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus).toBe(committed)

    const inactiveReply = deferred<SessionHistoryRewindResult<SessionHistoryRewindMutationResult>>()
    beginSessionHistoryRewind.mockReturnValueOnce(inactiveReply.promise)
    const inactiveAction = useWorkbenchStore.getState().beginSessionHistoryRewind(primary, `${primary}-3`)
    await vi.waitFor(() => expect(beginSessionHistoryRewind).toHaveBeenCalledTimes(3))
    useWorkbenchStore.getState().setSession(other)
    const visibleOther = useWorkbenchStore.getState().messages
    inactiveReply.resolve({ ok: true, value: rewindMutation(rewindMessages(primary, 2), 13, pending()) })
    await inactiveAction
    expect(useWorkbenchStore.getState().currentSessionId).toBe(other)
    expect(useWorkbenchStore.getState().messages).toBe(visibleOther)
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus?.pending).not.toBeNull()

    const switchStatus = pending()
    loadMessagePage.mockResolvedValueOnce(rewindPage(rewindMessages(primary, 2), 14, switchStatus))
    await expect(useWorkbenchStore.getState().switchSession(primary)).resolves.toBe('activated')
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus).toEqual(switchStatus)
    useWorkbenchStore.getState().setMessagesForSession(primary, rewindMessages(primary, 2), { hasMore: false, loading: false, historyRevision: 14 })
    expect(useWorkbenchStore.getState().messageHistoryBySession[primary].rewindStatus).toBe(switchStatus)
  })
})
