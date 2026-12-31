// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PROVISIONAL_SESSION_METADATA_KEY, readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { SessionIndexPage } from '@shared/chat/sessionDiscovery'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { initialState, useWorkbenchStore } from './index'
import {
  hydrateSessionIndexEntryMetadata,
  retainOnlyActiveSessionMetadata,
} from './sessionIndexMetadataHydration'
import { selectSessionById } from './sessionIndexSelectors'

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    ...overrides,
  }
}

function page(sessionId: string) {
  return {
    messages: [{
      id: `${sessionId}-message`,
      role: 'user',
      content: sessionId,
      timestamp: 1,
      historySequence: 1,
      isComplete: true,
    }],
    hasMore: false,
    historyRevision: 1,
    firstHistorySequence: 1,
    lastHistorySequence: 1,
  }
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

describe('session switch admission and startup hydration', () => {
  const loadMessagePage = vi.fn()
  const listSessions = vi.fn()
  const getSessionMetadata = vi.fn()
  const getLastSessionId = vi.fn()
  const getProductBootstrap = vi.fn()
  const activateWorkspace = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    getProductBootstrap.mockResolvedValue({
      windowBehavior: { startupSessionBehavior: 'restore_last' },
    })
    vi.stubGlobal('window', {
      workbench: {
        loadMessagePage,
        listSessions,
        getSessionMetadata,
        getLastSessionId,
        getProductBootstrap,
        activateWorkspace,
        setLastSessionId: vi.fn(),
      },
    })
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [session('current'), session('slow'), session('fast')],
      currentSessionId: 'current',
      messages: [],
      messagesBySession: { current: [] },
      messageHistoryBySession: {},
    })
    getSessionMetadata.mockImplementation(async (sessionId: string) => (
      useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === sessionId)?.metadata ?? null
    ))
  })

  afterEach(() => {
    useWorkbenchStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('keeps the committed conversation when a switch reads metadata captured before its first message', async () => {
    const draft = { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'old', createdAt: 1 } as const
    const target = session('target', { messageCount: 0, provisionalDraft: draft })
    useWorkbenchStore.setState({ sessions: [session('current'), target] })
    const pending = deferred<ReturnType<typeof page>>()
    getSessionMetadata.mockResolvedValueOnce({ [PROVISIONAL_SESSION_METADATA_KEY]: draft, preferredThinkingTier: 'high' })
    loadMessagePage.mockReturnValueOnce(pending.promise)
    const switching = useWorkbenchStore.getState().switchSession(target.id)
    useWorkbenchStore.getState().mergeSessionIndex([session(target.id, { title: '第一条消息' })])
    pending.resolve(page(target.id))
    await expect(switching).resolves.toBe('activated')
    const state = useWorkbenchStore.getState()
    expect(state.currentSessionId).toBe(target.id)
    expect(state.messages.map(message => message.id)).toEqual(['target-message'])
    const selected = selectSessionById(state, target.id)
    expect(selected).toMatchObject({ title: '第一条消息', messageCount: 1, metadata: { preferredThinkingTier: 'high' } })
    expect(readSessionProvisionalMetadata(selected)).toBeNull()
  })

  it('does not let an older slow switch or older metadata hydration overwrite the latest intent', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    const fast = deferred<ReturnType<typeof page>>()
    loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => (
      sessionId === 'slow' ? slow.promise : fast.promise
    ))

    const slowSwitch = useWorkbenchStore.getState().switchSession('slow')
    const fastSwitch = useWorkbenchStore.getState().switchSession('fast')
    fast.resolve(page('fast'))
    await expect(fastSwitch).resolves.toBe('activated')
    slow.resolve(page('slow'))
    await expect(slowSwitch).resolves.toBe('superseded')

    expect(useWorkbenchStore.getState().currentSessionId).toBe('fast')
    expect(useWorkbenchStore.getState().messages.map((message) => message.id)).toEqual(['fast-message'])
    expect(useWorkbenchStore.getState().messagesBySession.slow).toBeUndefined()

    const slowMetadata = deferred<Record<string, unknown> | null>()
    const fastMetadata = deferred<Record<string, unknown> | null>()
    loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(page(sessionId)))
    getSessionMetadata.mockImplementation((sessionId: string) => (
      sessionId === 'slow' ? slowMetadata.promise : fastMetadata.promise
    ))
    useWorkbenchStore.setState({
      currentSessionId: 'current',
      sessions: [
        { ...session('current'), metadata: { large: 'current-metadata' } },
        session('slow'),
        session('fast'),
      ],
    })

    const slowMetaSwitch = useWorkbenchStore.getState().switchSession('slow')
    const fastMetaSwitch = useWorkbenchStore.getState().switchSession('fast')
    fastMetadata.resolve({ preferredModelId: 'fast-model', marker: 'fast' })
    await expect(fastMetaSwitch).resolves.toBe('activated')
    slowMetadata.resolve({ preferredModelId: 'slow-model', marker: 'slow' })
    await expect(slowMetaSwitch).resolves.toBe('superseded')

    const state = useWorkbenchStore.getState()
    expect(state.currentSessionId).toBe('fast')
    expect(state.sessions.find((candidate) => candidate.id === 'fast')?.metadata).toMatchObject({ marker: 'fast' })
    expect(state.sessions.find((candidate) => candidate.id === 'slow')).not.toHaveProperty('metadata')
    expect(state.sessions.find((candidate) => candidate.id === 'current')).not.toHaveProperty('metadata')
  })

  it('waits for a slow authoritative history page and metadata, then activates that session', async () => {
    vi.useFakeTimers()
    try {
      const history = deferred<ReturnType<typeof page>>()
      const metadata = deferred<Record<string, unknown> | null>()
      loadMessagePage.mockReturnValue(history.promise)
      getSessionMetadata.mockReturnValue(metadata.promise)
      const outcome = vi.fn()
      const switching = useWorkbenchStore.getState().switchSession('slow')
      void switching.then(outcome)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(outcome).not.toHaveBeenCalled()
      expect(useWorkbenchStore.getState().currentSessionId).toBe('current')
      history.resolve(page('slow'))
      metadata.resolve({ marker: 'authoritative' })
      await expect(switching).resolves.toBe('activated')
      expect(useWorkbenchStore.getState().messages.map((message) => message.id)).toEqual(['slow-message'])
      expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'slow')?.metadata)
        .toMatchObject({ marker: 'authoritative' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('supersedes an older switch on re-selection or duplicate target switch while deduplicating page loads', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    loadMessagePage.mockReturnValueOnce(slow.promise)

    const slowSwitch = useWorkbenchStore.getState().switchSession('slow')
    await expect(useWorkbenchStore.getState().switchSession('current')).resolves.toBe('activated')
    slow.resolve(page('slow'))
    await expect(slowSwitch).resolves.toBe('superseded')
    expect(loadMessagePage).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('current')
    expect(useWorkbenchStore.getState().messagesBySession.slow).toBeUndefined()

    const sharedPage = deferred<ReturnType<typeof page>>()
    loadMessagePage.mockReturnValueOnce(sharedPage.promise)
    const firstSwitch = useWorkbenchStore.getState().switchSession('slow')
    const secondSwitch = useWorkbenchStore.getState().switchSession('slow')
    sharedPage.resolve(page('slow'))
    await expect(secondSwitch).resolves.toBe('activated')
    await expect(firstSwitch).resolves.toBe('superseded')
    expect(loadMessagePage).toHaveBeenCalledTimes(2)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('slow')
  })

  it('keeps current session on history load failure and still opens messages when metadata rejects or bridge is absent', async () => {
    loadMessagePage.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(useWorkbenchStore.getState().switchSession('slow')).resolves.toBe('unavailable')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('current')
    expect(useWorkbenchStore.getState().messagesBySession.slow).toBeUndefined()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      loadMessagePage.mockResolvedValueOnce(page('slow'))
      getSessionMetadata.mockRejectedValueOnce(new Error('metadata unavailable'))
      await expect(useWorkbenchStore.getState().switchSession('slow')).resolves.toBe('activated')
      expect(useWorkbenchStore.getState().currentSessionId).toBe('slow')
      expect(useWorkbenchStore.getState().messages.map((message) => message.id)).toEqual(['slow-message'])
      expect(warnSpy).toHaveBeenCalled()

      useWorkbenchStore.setState({
        currentSessionId: 'current',
        sessions: [
          { ...session('current'), metadata: { marker: 'current' } },
          { ...session('slow'), sessionKind: 'conversation' },
          { ...session('fast'), metadata: { preferredModelId: 'legacy-model', marker: 'legacy' } },
        ],
      })
      delete (window.workbench as { getSessionMetadata?: unknown }).getSessionMetadata
      loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(page(sessionId)))

      await expect(useWorkbenchStore.getState().switchSession('fast')).resolves.toBe('activated')
      expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'fast')?.metadata)
        .toMatchObject({ marker: 'legacy' })
      await expect(useWorkbenchStore.getState().switchSession('slow')).resolves.toBe('activated')
      expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'fast')).not.toHaveProperty('metadata')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('preserves target-session optimistic rows when its durable suffix finishes loading', async () => {
    const optimistic: RendererMessagePage['messages'][number] = {
      id: 'slow-optimistic',
      role: 'user',
      content: 'not durable yet',
      timestamp: 2,
      isComplete: false,
    }
    useWorkbenchStore.setState({ messagesBySession: { current: [], slow: [optimistic] } })
    loadMessagePage.mockResolvedValue(page('slow'))

    await useWorkbenchStore.getState().switchSession('slow')

    expect(useWorkbenchStore.getState().messages.map((message) => message.id)).toEqual([
      'slow-message',
      'slow-optimistic',
    ])
  })

  it('serializes Main workspace activation across switches and keeps a committed switch if a newer one fails', async () => {
    const slowWorkspace = { id: 'workspace-slow', name: 'Slow workspace', path: 'D:\\workspace\\slow', branch: 'main' }
    const fastWorkspace = { id: 'workspace-fast', name: 'Fast workspace', path: 'D:\\workspace\\fast', branch: 'main' }
    const boundSession = (id: string, workspace: typeof slowWorkspace) => ({
      ...session(id),
      metadata: {
        preferredWorkspaceId: workspace.id,
        preferredWorkspacePath: workspace.path,
        preferredProjectPath: workspace.path,
      },
    })
    useWorkbenchStore.setState({
      sessions: [session('current'), boundSession('slow', slowWorkspace), boundSession('fast', fastWorkspace)],
      workspaces: [slowWorkspace, fastWorkspace],
    })
    getSessionMetadata.mockImplementation(async (sessionId: string) => (
      sessionId === 'slow'
        ? boundSession('slow', slowWorkspace).metadata
        : boundSession('fast', fastWorkspace).metadata
    ))
    loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(page(sessionId)))

    const releaseSlowActivation = deferred<typeof slowWorkspace>()
    let mainWorkspaceId: string | null = null
    activateWorkspace.mockImplementation(async (workspaceId: string) => {
      if (workspaceId === slowWorkspace.id) {
        const activated = await releaseSlowActivation.promise
        mainWorkspaceId = activated.id
        return activated
      }
      mainWorkspaceId = fastWorkspace.id
      return fastWorkspace
    })

    const slowSwitch = useWorkbenchStore.getState().switchSession('slow')
    await vi.waitFor(() => expect(activateWorkspace).toHaveBeenCalledWith(slowWorkspace.id))
    await expect(slowSwitch).resolves.toBe('activated')
    const fastSwitch = useWorkbenchStore.getState().switchSession('fast')
    await expect(fastSwitch).resolves.toBe('activated')
    expect(mainWorkspaceId).toBeNull()

    releaseSlowActivation.resolve(slowWorkspace)
    await vi.waitFor(() => expect(activateWorkspace.mock.calls.map(([workspaceId]) => workspaceId)).toEqual([
      slowWorkspace.id,
      fastWorkspace.id,
    ]))
    expect(mainWorkspaceId).toBe(fastWorkspace.id)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('fast')

    loadMessagePage.mockRejectedValueOnce(new Error('slow history unavailable'))
    await expect(useWorkbenchStore.getState().switchSession('slow')).resolves.toBe('unavailable')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('fast')
  })

  it('does not let slow switch or startup hydration overwrite a newer draft and preserves unselected draft model', async () => {
    const slow = deferred<ReturnType<typeof page>>()
    loadMessagePage.mockReturnValueOnce(slow.promise)

    const slowSwitch = useWorkbenchStore.getState().switchSession('slow')
    await useWorkbenchStore.getState().beginDraftSession()
    slow.resolve(page('slow'))
    await slowSwitch
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
    expect(useWorkbenchStore.getState().messagesBySession.slow).toBeUndefined()

    const model = {
      id: 'api_channel::first-model',
      modelId: 'first-model',
      name: 'First model',
      provider: 'Channel',
      channelName: 'Channel',
      channelType: 'api',
      backendType: 'native_agent',
      available: true,
    } as const
    useWorkbenchStore.setState({ availableModels: [model] })
    await useWorkbenchStore.getState().beginDraftSession()
    expect(useWorkbenchStore.getState().selectedModel).toBe(initialState.selectedModel)
    useWorkbenchStore.setState({ selectedModel: model.id, selectedBackendType: model.backendType })
    await useWorkbenchStore.getState().beginDraftSession()
    expect(useWorkbenchStore.getState().selectedModel).toBe(model.id)

    const slowStartup = deferred<ReturnType<typeof page>>()
    listSessions.mockResolvedValue([session('current'), session('slow'), session('fast')])
    getLastSessionId.mockResolvedValue('slow')
    loadMessagePage.mockReturnValueOnce(slowStartup.promise)
    const slowHydration = useWorkbenchStore.getState().hydrateSessionIndex()
    await vi.waitFor(() => expect(loadMessagePage).toHaveBeenLastCalledWith({
      sessionId: 'slow',
      limit: 64,
      beforeMessageId: null,
    }))
    await useWorkbenchStore.getState().beginDraftSession()
    slowStartup.resolve(page('slow'))
    await slowHydration
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
    expect(useWorkbenchStore.getState().messagesBySession.slow).toBeUndefined()
  })

  it('hydrates active session messages during startup even when getSessionMetadata rejects and getLastSessionId is slow', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      listSessions.mockResolvedValue([session('current'), session('slow')])
      getLastSessionId.mockImplementation(
        () => new Promise<string>((resolve) => { setTimeout(() => resolve('slow'), 6_500) }),
      )
      getSessionMetadata.mockRejectedValue(new Error('cold sqlite metadata error'))
      loadMessagePage.mockResolvedValue(page('slow'))

      const hydrationPromise = useWorkbenchStore.getState().hydrateSessionIndex()
      await vi.advanceTimersByTimeAsync(6_500)
      await hydrationPromise

      expect(useWorkbenchStore.getState().currentSessionId).toBe('slow')
      expect(useWorkbenchStore.getState().messages.map((message) => message.id)).toEqual(['slow-message'])
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('publishes the SQLite index before optional settings and lets the user select immediately', async () => {
    const last = deferred<string>()
    const archive = deferred<{ autoArchiveDays: number }>()
    const changeSessionArchives = vi.fn().mockResolvedValue({})
    Object.assign(window.workbench, { getArchiveSettings: () => archive.promise, changeSessionArchives })
    useWorkbenchStore.setState({ sessions: [], currentSessionId: null })
    listSessions.mockResolvedValue([session('slow'), session('fast')])
    getLastSessionId.mockReturnValue(last.promise)
    loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(page(sessionId)))

    const hydration = useWorkbenchStore.getState().hydrateSessionIndex()
    await vi.waitFor(() => expect(useWorkbenchStore.getState().sessions.map((entry) => entry.id)).toEqual(['slow', 'fast']))
    await expect(useWorkbenchStore.getState().switchSession('fast')).resolves.toBe('activated')
    last.resolve('slow')
    archive.resolve({ autoArchiveDays: 1 })
    await hydration
    expect(useWorkbenchStore.getState().currentSessionId).toBe('fast')
    expect(loadMessagePage).toHaveBeenCalledOnce()
    expect(changeSessionArchives).not.toHaveBeenCalled()
  })

  it('opens the requested off-page conversation before the tail and skips auto-archiving if a later page fails', async () => {
    const tail = deferred<SessionIndexPage>()
    const cursor = { activityAt: 10, sessionId: 'recent' }
    const listSessionPage = vi.fn()
      .mockResolvedValueOnce({
        sessions: [{ ...session('recent'), lastMessageAt: 10 }],
        included: [session('preferred')],
        nextCursor: cursor,
      })
      .mockReturnValueOnce(tail.promise)
    const changeSessionArchives = vi.fn()
    Object.assign(window.workbench, {
      listSessionPage,
      getArchiveSettings: async () => ({ autoArchiveDays: 1 }),
      changeSessionArchives,
    })
    getLastSessionId.mockResolvedValue('preferred')
    loadMessagePage.mockImplementation(async ({ sessionId }: { sessionId: string }) => page(sessionId))
    useWorkbenchStore.setState({
      sessions: [],
      currentSessionId: null,
      messagesBySession: { older: [{ id: 'cached', content: 'saved', timestamp: 1, role: 'user', historySequence: 1 }] },
    })

    const hydration = useWorkbenchStore.getState().hydrateSessionIndex()
    await vi.waitFor(() => expect(useWorkbenchStore.getState().currentSessionId).toBe('preferred'))
    expect(listSessionPage).toHaveBeenNthCalledWith(1, { includeSessionIds: ['preferred'] })
    expect(listSessionPage).toHaveBeenNthCalledWith(2, { cursor })
    expect(listSessions).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().messagesBySession.older?.[0]?.id).toBe('cached')
    await useWorkbenchStore.getState().switchSession('recent')
    useWorkbenchStore.getState().mergeSessionIndex([{ ...session('older'), title: 'renamed', updatedAt: 99 }])
    tail.resolve({ sessions: [session('older'), session('preferred'), session('last')], nextCursor: null, included: [] })
    await hydration
    expect(useWorkbenchStore.getState().currentSessionId).toBe('recent')
    expect(useWorkbenchStore.getState().sessions.map((item) => item.title)).toEqual(['renamed', 'recent', 'preferred', 'last'])
    expect(changeSessionArchives).not.toHaveBeenCalled()

    listSessionPage
      .mockResolvedValueOnce({
        sessions: [session('first'), session('second')],
        included: [],
        nextCursor: { activityAt: 1, sessionId: 'second' },
      })
      .mockRejectedValueOnce(new Error('read failed'))
    getLastSessionId.mockResolvedValue('first')
    useWorkbenchStore.setState({ sessions: [], currentSessionId: null })
    await useWorkbenchStore.getState().hydrateSessionIndex()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('first')
    expect(useWorkbenchStore.getState().toasts.at(-1)?.message).toContain('read failed')
    expect(changeSessionArchives).not.toHaveBeenCalled()
  })

  it('finishes startup restoration before auto-archiving and leaves failed archives visible', async () => {
    const archive = deferred<{ autoArchiveDays: number }>()
    const archiveWrite = deferred<object>()
    const changeSessionArchives = vi.fn(() => archiveWrite.promise)
    Object.assign(window.workbench, { getArchiveSettings: () => archive.promise, changeSessionArchives })
    useWorkbenchStore.setState({ sessions: [], currentSessionId: null })
    listSessions.mockResolvedValue([
      session('slow'),
      session('archive-succeeds'),
      session('archive-fails'),
      { ...session('recent-message'), lastMessageAt: Date.now() },
    ])
    getLastSessionId.mockResolvedValue('slow')
    loadMessagePage.mockResolvedValue(page('slow'))

    await useWorkbenchStore.getState().hydrateSessionIndex()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('slow')
    expect(changeSessionArchives).not.toHaveBeenCalled()
    archive.resolve({ autoArchiveDays: 1 })
    await vi.waitFor(() => expect(changeSessionArchives).toHaveBeenCalledExactlyOnceWith({
      operation: 'auto',
      entries: [{ sessionId: 'archive-succeeds' }, { sessionId: 'archive-fails' }],
    }))
    expect(useWorkbenchStore.getState().sessions.every((entry) => !entry.archivedAt)).toBe(true)
    archiveWrite.resolve({
      changedAt: Date.now(),
      changedIds: ['archive-succeeds'],
      restoredSessions: [],
      failures: [{ sessionId: 'archive-fails', message: 'disk error' }],
    })
    await vi.waitFor(() => expect(
      useWorkbenchStore.getState().sessions.find((entry) => entry.id === 'archive-succeeds')?.archiveReason,
    ).toBe('auto'))
    expect(useWorkbenchStore.getState().sessions.find((entry) => entry.id === 'archive-fails')?.archivedAt).toBeUndefined()
    expect(useWorkbenchStore.getState().sessions.find((entry) => entry.id === 'slow')?.archivedAt).toBeUndefined()
  })

  it.each(['files', 'chat'] as const)(
    'keeps the last chat pointer during passive hydration with activeView %s and internal session selection',
    async (activeView) => {
      const internal = { ...session('tools'), sessionKind: 'local_tool' as const, parentSessionId: 'parent' }
      listSessions.mockResolvedValue([internal, session('parent')])
      getLastSessionId.mockResolvedValue('tools')
      loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve(page(sessionId)))
      useWorkbenchStore.setState({ sessions: [], activeView, currentSessionId: null })

      await useWorkbenchStore.getState().hydrateSessionIndex({ preserveActiveView: true })
      expect(useWorkbenchStore.getState().currentSessionId).toBe('parent')
      useWorkbenchStore.getState().setSession('tools', { preserveActiveView: true })
      expect(window.workbench.setLastSessionId).not.toHaveBeenCalled()
      await useWorkbenchStore.getState().switchSession('parent', { preserveActiveView: true })
      expect(window.workbench.setLastSessionId).toHaveBeenLastCalledWith('parent')
    },
  )

  it('hydrates only startup-selected metadata, bounds 741-turn load to 64 rows, and enforces LRU across 100 switches', async () => {
    const longSession = { ...session('session-741'), messageCount: 1_482, summary: 'Slow summary' }
    const pendingPage = deferred<RendererMessagePage>()
    const messages: RendererMessagePage['messages'] = Array.from({ length: 64 }, (_, index) => {
      const historySequence = 1_419 + index
      return {
        id: `m${historySequence}`,
        role: historySequence % 2 === 0 ? 'assistant' : 'user',
        content: `message ${historySequence}`,
        timestamp: historySequence,
        historySequence,
        isComplete: true,
      }
    })
    listSessions.mockResolvedValue([session('current'), longSession])
    getLastSessionId.mockResolvedValue(longSession.id)
    getSessionMetadata.mockResolvedValue({ marker: 'selected-metadata' })
    loadMessagePage.mockResolvedValueOnce(page(longSession.id))

    await useWorkbenchStore.getState().hydrateSessionIndex()
    expect(getSessionMetadata).toHaveBeenCalledExactlyOnceWith(longSession.id)
    expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === longSession.id)?.metadata)
      .toEqual({ marker: 'selected-metadata' })
    expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'current')).not.toHaveProperty('metadata')

    loadMessagePage.mockClear()
    loadMessagePage.mockReturnValueOnce(pendingPage.promise)
    useWorkbenchStore.setState({ sessions: [longSession], currentSessionId: null, messages: [], messagesBySession: {} })
    const hydration = useWorkbenchStore.getState().hydrateSessionIndex()
    await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledOnce())
    const selection = useWorkbenchStore.getState().switchSession(longSession.id)
    pendingPage.resolve({
      messages,
      hasMore: true,
      historyRevision: 1_482,
      firstHistorySequence: 1_419,
      lastHistorySequence: 1_482,
    })
    await Promise.all([hydration, selection])

    expect(loadMessagePage).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().messages).toHaveLength(64)

    const manySessions = Array.from({ length: 100 }, (_, index) => session(`many-${index}`))
    useWorkbenchStore.setState({
      sessions: manySessions,
      currentSessionId: null,
      messages: [],
      messagesBySession: {},
      messageHistoryBySession: {},
    })
    loadMessagePage.mockImplementation(({ sessionId }: { sessionId: string }) => Promise.resolve({
      messages: Array.from({ length: 64 }, (_, index) => ({
        id: `${sessionId}-m${index + 1}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `${sessionId} message ${index + 1}`,
        timestamp: index + 1,
        historySequence: index + 1,
        isComplete: true,
      })),
      hasMore: true,
      historyRevision: 64,
      firstHistorySequence: 1,
      lastHistorySequence: 64,
    }))
    for (const target of manySessions) {
      await useWorkbenchStore.getState().switchSession(target.id)
    }

    const state = useWorkbenchStore.getState()
    expect(state.currentSessionId).toBe('many-99')
    expect(Object.keys(state.messagesBySession)).toEqual(['many-95', 'many-96', 'many-97', 'many-98', 'many-99'])
    expect(Object.keys(state.messageHistoryBySession)).toEqual(Object.keys(state.messagesBySession))
    expect(state.sessions.filter((candidate) => Object.prototype.hasOwnProperty.call(candidate, 'metadata'))).toHaveLength(1)
  })

  it('defaults cold startup to a new session while preserving the session list and auto-archive', async () => {
    const changeSessionArchives = vi.fn().mockResolvedValue({
      changedAt: Date.now(),
      changedIds: ['stale'],
      restoredSessions: [],
      failures: [],
    })
    const listSessionPage = vi.fn().mockResolvedValue({
      sessions: [session('recent'), session('stale')],
      included: [],
      nextCursor: null,
    })
    getProductBootstrap.mockResolvedValue({
      windowBehavior: { startupSessionBehavior: 'new_session' },
    })
    getLastSessionId.mockResolvedValue('recent')
    Object.assign(window.workbench, {
      listSessionPage,
      getArchiveSettings: async () => ({ autoArchiveDays: 1 }),
      changeSessionArchives,
    })
    useWorkbenchStore.setState({ sessions: [], currentSessionId: null, messages: [], messagesBySession: {} })

    await useWorkbenchStore.getState().hydrateSessionIndex()

    expect(listSessionPage).toHaveBeenCalledExactlyOnceWith({ includeSessionIds: [] })
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
    expect(useWorkbenchStore.getState().messages).toEqual([])
    expect(useWorkbenchStore.getState().sessions.map((item) => item.id)).toEqual(['recent', 'stale'])
    expect(getSessionMetadata).not.toHaveBeenCalled()
    expect(loadMessagePage).not.toHaveBeenCalled()
    expect(window.workbench.setLastSessionId).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(changeSessionArchives).toHaveBeenCalledExactlyOnceWith({
      operation: 'auto',
      entries: [{ sessionId: 'stale' }],
    }))

    // When getProductBootstrap is absent, cold startup still defaults to a new session.
    Object.assign(window.workbench, { getProductBootstrap: undefined, listSessionPage: undefined })
    listSessions.mockResolvedValue([session('recent'), session('other')])
    useWorkbenchStore.setState({ sessions: [], currentSessionId: null, messages: [], messagesBySession: {} })
    await useWorkbenchStore.getState().hydrateSessionIndex()
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
    expect(loadMessagePage).not.toHaveBeenCalled()

    // Re-hydrating while a session is already active retains that active session.
    loadMessagePage.mockResolvedValueOnce(page('other'))
    useWorkbenchStore.setState({ sessions: [session('recent'), session('other')], currentSessionId: 'other' })
    await useWorkbenchStore.getState().hydrateSessionIndex({ preserveActiveView: true })
    expect(useWorkbenchStore.getState().currentSessionId).toBe('other')
    expect(loadMessagePage).toHaveBeenCalledOnce()
  })
})

describe('incremental session index and metadata hydration', () => {
  let original: ReturnType<typeof useWorkbenchStore.getState>

  beforeEach(() => {
    original = useWorkbenchStore.getState()
  })

  afterEach(() => {
    useWorkbenchStore.setState(original, true)
  })

  it('shares a snapshot index between consumers and replaces it after a session update', () => {
    const first = session('first', { updatedAt: 1 })
    const last = session('last', { updatedAt: 2 })
    const sessions = [first, last]
    const iterate = vi.spyOn(sessions, Symbol.iterator)
    expect(selectSessionById({ sessions }, 'last')).toBe(last)
    expect(selectSessionById({ sessions }, 'first')).toBe(first)
    expect(selectSessionById({ sessions }, 'missing')).toBeUndefined()
    expect(iterate).toHaveBeenCalledOnce()

    const changed = { ...last, title: 'Updated title' }
    expect(selectSessionById({ sessions: [changed] }, 'last')).toBe(changed)
    expect(selectSessionById({ sessions: [changed] }, 'first')).toBeUndefined()
  })

  it('keeps the same snapshot on no-op projections, preserves unchanged rows, and moves ties stably', () => {
    const active = session('active', { updatedAt: 25, metadata: { privatePreference: 'active-only' } })
    const updated = session('updated', { updatedAt: 10, lastMessageAt: 12 })
    const other = session('other', { updatedAt: 5 })
    const before = [active, updated, other]
    useWorkbenchStore.setState({ sessions: before, currentSessionId: active.id })
    const onStoreChange = vi.fn()
    const unsubscribe = useWorkbenchStore.subscribe(onStoreChange)
    try {
      useWorkbenchStore.getState().mergeSessionIndex([{ ...updated }])
      expect(useWorkbenchStore.getState().sessions).toBe(before)
      expect(onStoreChange).not.toHaveBeenCalled()

      useWorkbenchStore.getState().mergeSessionIndex([{ ...updated, title: 'Renamed', updatedAt: 100 }])
      const after = useWorkbenchStore.getState().sessions
      expect(after.map((row) => row.id)).toEqual(['active', 'updated', 'other'])
      expect(after[0]).toBe(active)
      expect(after[1]?.title).toBe('Renamed')
      expect(after[2]).toBe(other)
      expect(onStoreChange).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
    }

    const high = session('high', { updatedAt: 30 })
    const ties = [session('first', { updatedAt: 20 }), session('second', { updatedAt: 20 })]
    const low = session('low', { updatedAt: 10 })
    useWorkbenchStore.setState({ sessions: [high, ...ties, low], currentSessionId: null })
    const merge = useWorkbenchStore.getState().mergeSessionIndex
    const ids = () => useWorkbenchStore.getState().sessions.map((row) => row.id)

    merge([{ ...low, updatedAt: 20 }])
    expect(ids()).toEqual(['high', 'first', 'second', 'low'])
    merge([{ ...high, updatedAt: 20 }])
    expect(ids()).toEqual(['high', 'first', 'second', 'low'])
    merge([session('new', { updatedAt: 20 })])
    expect(ids()).toEqual(['high', 'first', 'second', 'low', 'new'])
    merge([{ ...low, updatedAt: 40 }])
    expect(ids()).toEqual(['low', 'high', 'first', 'second', 'new'])
    expect(useWorkbenchStore.getState().sessions[2]).toBe(ties[0])
    expect(useWorkbenchStore.getState().sessions[3]).toBe(ties[1])
  })

  it.each(['single', 'batch'])('retires both draft projections on a %s index update and a late metadata read', mode => {
    const draft = { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'draft', createdAt: 1 } as const
    const metadata = { [PROVISIONAL_SESSION_METADATA_KEY]: draft, preferredModelId: 'api::flash' }
    const current = session('active', { messageCount: 0, provisionalDraft: draft, metadata })
    const other = session('other')
    const merge = (row: SessionInfo) => useWorkbenchStore.getState().mergeSessionIndex(mode === 'single' ? [row] : [row, other])
    const active = () => useWorkbenchStore.getState().sessions.find(row => row.id === current.id)!
    useWorkbenchStore.setState({ sessions: [current, other], currentSessionId: current.id })

    merge(session('active', { messageCount: 0, provisionalDraft: draft }))
    expect(readSessionProvisionalMetadata(active())).toEqual(draft)
    merge(session('active', { messageCount: 0 }))
    expect(readSessionProvisionalMetadata(active())).toBeNull()
    expect(active().metadata).toEqual({ preferredModelId: 'api::flash' })

    merge(session('active', { messageCount: 2, provisionalDraft: draft, metadata }))
    merge(current)
    expect(active().messageCount).toBe(2)
    const restored = hydrateSessionIndexEntryMetadata(active(), metadata)
    for (const row of [active(), restored]) {
      expect(row).not.toHaveProperty('provisionalDraft')
      expect(row.metadata).toEqual({ preferredModelId: 'api::flash' })
      expect(readSessionProvisionalMetadata(row)).toBeNull()
    }
    expect(metadata[PROVISIONAL_SESSION_METADATA_KEY]).toEqual(draft)
  })

  it('keeps ownership through settings receipts and index compaction without reviving it after finalization', () => {
    const draft = { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'draft', createdAt: 1 } as const
    const initial = hydrateSessionIndexEntryMetadata(session('draft', { messageCount: 0 }), {
      [PROVISIONAL_SESSION_METADATA_KEY]: draft,
    })
    const preferences = { agentConfig: { id: 'agent-a' } }
    const patched = hydrateSessionIndexEntryMetadata(initial, preferences, 'patch')
    expect(patched.provisionalDraft).toEqual(draft)
    expect(patched.metadata).toEqual(preferences)
    const [compacted] = retainOnlyActiveSessionMetadata([patched], null)
    expect(compacted?.provisionalDraft).toEqual(draft)
    const finalized = hydrateSessionIndexEntryMetadata(compacted!, preferences)
    expect(readSessionProvisionalMetadata(finalized)).toBeNull()
    const delayed = hydrateSessionIndexEntryMetadata(finalized, { [PROVISIONAL_SESSION_METADATA_KEY]: draft }, 'patch')
    expect(readSessionProvisionalMetadata(delayed)).toBeNull()
  })

  it('repairs unordered indices and keeps live metadata only for the active session', () => {
    const older = session('older', { updatedAt: 1, metadata: { privatePreference: 'stale' } })
    const active = session('active', { updatedAt: 6, metadata: { privatePreference: 'keep' } })
    const newest = session('newest', { updatedAt: 20 })
    useWorkbenchStore.setState({ sessions: [older, active, newest], currentSessionId: active.id })
    useWorkbenchStore.getState().mergeSessionIndex([
      { ...newest, title: 'Renamed', metadata: { privatePreference: 'inactive-update' } },
      { ...active, metadata: { privatePreference: 'current-update' } },
    ])
    expect(useWorkbenchStore.getState().sessions.map((row) => row.id)).toEqual(['newest', 'active', 'older'])
    expect(useWorkbenchStore.getState().sessions[1]?.metadata).toEqual({ privatePreference: 'current-update' })
    expect(useWorkbenchStore.getState().sessions[0]).not.toHaveProperty('metadata')
    expect(useWorkbenchStore.getState().sessions[2]).not.toHaveProperty('metadata')
  })

  it('retains active metadata, preserves child identity, and tracks provisionalDraft across compaction', () => {
    const withPayload = (id: string, payload: string): SessionInfo => ({
      ...session(id, { messageCount: 0 }),
      summary: `summary-${id}`,
      metadata: { payload },
      agentConfig: { id: `agent-${id}`, systemPrompt: payload },
    })

    const child: SessionInfo = { ...withPayload('child', 'old'), sessionKind: 'agent_task', parentSessionId: 'parent' }
    const hydratedChild = hydrateSessionIndexEntryMetadata(child, { preferredWorkspacePath: 'F:/workspace' })
    expect(hydratedChild).toMatchObject({ sessionKind: 'agent_task', parentSessionId: 'parent' })
    expect(isUserFacingSession(hydratedChild)).toBe(false)
    expect(isUserFacingSession(retainOnlyActiveSessionMetadata([hydratedChild], null)[0])).toBe(false)
    expect(hydratedChild.metadata).not.toHaveProperty('hbsAgentTask')

    const compactedList = retainOnlyActiveSessionMetadata([
      withPayload('active', 'active-large'),
      withPayload('inactive', 'inactive-large'),
    ], 'active')
    expect(compactedList[0]?.metadata).toEqual({ payload: 'active-large' })
    expect(compactedList[1]).toMatchObject({ id: 'inactive', summary: 'summary-inactive' })
    expect(compactedList[1]).not.toHaveProperty('metadata')
    expect(compactedList[1]).not.toHaveProperty('agentConfig')

    const hydrated = hydrateSessionIndexEntryMetadata(compactedList[1], {
      preferredModelId: 'model-a',
      agentConfig: { id: 'agent-a', model: 'model-a' },
    })
    expect(hydrated.metadata).toMatchObject({ preferredModelId: 'model-a' })
    expect(hydrated.agentConfig).toMatchObject({ id: 'agent-a', model: 'model-a' })

    const provisionalMeta = {
      schemaVersion: 1 as const,
      kind: 'empty_chat_draft' as const,
      ownerToken: 'owner-side-1',
      createdAt: 42,
    }
    const draftSession: SessionInfo = {
      ...withPayload('side-draft', 'payload'),
      title: '新对话',
      metadata: { [PROVISIONAL_SESSION_METADATA_KEY]: provisionalMeta, parentSessionId: 'main-1' },
    }
    const compactedDraft = retainOnlyActiveSessionMetadata([draftSession], 'other-active')[0]!
    expect(compactedDraft).not.toHaveProperty('metadata')
    expect(compactedDraft.provisionalDraft).toEqual(provisionalMeta)
    expect(Object.hasOwn(retainOnlyActiveSessionMetadata([withPayload('regular', 'p')], null)[0]!, 'provisionalDraft')).toBe(false)
    expect(Object.hasOwn(retainOnlyActiveSessionMetadata([{ ...compactedDraft, messageCount: 1 }], null)[0]!, 'provisionalDraft')).toBe(false)
    expect(Object.hasOwn(hydrateSessionIndexEntryMetadata(compactedDraft, { parentSessionId: 'main-1' }), 'provisionalDraft')).toBe(false)
  })
})
