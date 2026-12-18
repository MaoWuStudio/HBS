// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import type { RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { SessionArchiveBatchResult } from '@shared/chat/workbenchProtocol'
import { selectWorkspaceAcrossSurfaces } from '@/features/workspace/workspaceSurfaceSync'
import { initialState, type Workspace, useWorkbenchStore } from './index'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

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

function message(sessionId: string): ChatMessage {
  return {
    id: `${sessionId}-message`,
    role: 'user',
    content: sessionId,
    timestamp: 1,
    isComplete: true,
  }
}

function provisionalEmptySession(id = 'empty', messageCount = 0): SessionInfo {
  return {
    ...session(id, { title: 'New Chat', messageCount }),
    metadata: {
      [PROVISIONAL_SESSION_METADATA_KEY]: {
        schemaVersion: 1,
        kind: 'empty_chat_draft',
        ownerToken: `owner-${id}`,
        createdAt: 1,
      },
    },
  }
}

describe('Main-owned draft session workspace lifecycle', () => {
  const oldWorkspace: Workspace = { id: 'workspace-old', name: 'Old workspace', path: 'D:\\workspace-old', branch: 'main' }
  const newWorkspace: Workspace = { id: 'workspace-new', name: 'HBS-Permission-Test', path: 'D:\\HBS-Permission-Test', branch: 'main' }
  const oldSession: SessionInfo = {
    id: 'session-old',
    title: 'Existing conversation',
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
    metadata: {
      preferredWorkspaceId: oldWorkspace.id,
      preferredWorkspacePath: oldWorkspace.path,
      preferredProjectPath: oldWorkspace.path,
    },
  }

  const createSession = vi.fn()
  const activateWorkspace = vi.fn()
  const finalizeSessionDraft = vi.fn()
  const renameSession = vi.fn()
  const setLastSessionId = vi.fn()
  const patchSessionState = vi.fn()
  const changeSessionArchives = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    changeSessionArchives.mockImplementation(async (request) => ({
      changedAt: 50,
      changedIds: request.entries.map((entry: { sessionId: string }) => entry.sessionId),
      restoredSessions: [],
      failures: [],
    }))
    patchSessionState.mockImplementation(async (request) => ({
      sessionId: request.sessionId,
      updatedAt: 50,
      metadata: null,
    }))
    vi.stubGlobal('window', {
      workbench: {
        createSession,
        activateWorkspace,
        finalizeSessionDraft,
        renameSession,
        setLastSessionId,
        patchSessionState,
        changeSessionArchives,
      },
    })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: oldSession.id,
      sessions: [oldSession],
      currentWorkspace: oldWorkspace,
      workspaces: [oldWorkspace, newWorkspace],
    })
  })

  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('binds a post-switch draft to the new workspace only after Main creates it', async () => {
    const persistence = deferred<{
      id: string
      title: string
      createdAt: number
      updatedAt: number
      metadata: Record<string, unknown>
      provisional: false
    }>()
    createSession.mockReturnValue(persistence.promise)
    activateWorkspace.mockImplementation(async (workspaceId: string | null) => (
      workspaceId === newWorkspace.id ? newWorkspace : oldWorkspace
    ))

    const selection = await selectWorkspaceAcrossSurfaces(newWorkspace, {
      workspaces: [oldWorkspace, newWorkspace],
      beforeCommit: () => useWorkbenchStore.getState().beginDraftSession(),
    })

    expect(selection.committed).toBe(true)
    expect(activateWorkspace).toHaveBeenCalledWith(newWorkspace.id)
    expect(useWorkbenchStore.getState()).toMatchObject({ currentSessionId: null, currentWorkspace: newWorkspace })

    let persistenceAcknowledged = false
    const addSessionPromise = useWorkbenchStore.getState().addSession({
      title: 'New conversation',
      status: 'active',
    }).then((created) => {
      persistenceAcknowledged = true
      return created
    })

    await Promise.resolve()
    expect(persistenceAcknowledged).toBe(false)
    expect(useWorkbenchStore.getState().sessions).toEqual([expect.objectContaining({
      id: oldSession.id,
      workspacePath: oldWorkspace.path,
      sessionKind: 'conversation',
    })])
    expect(useWorkbenchStore.getState().sessions[0]).not.toHaveProperty('metadata')
    expect(createSession).toHaveBeenCalledWith({
      title: 'New conversation',
      provisional: false,
      initialMetadata: expect.objectContaining({
        preferredWorkspaceId: newWorkspace.id,
        preferredWorkspacePath: newWorkspace.path,
        preferredProjectPath: newWorkspace.path,
      }),
    })
    expect(createSession.mock.calls[0]?.[0]).not.toEqual(expect.objectContaining({
      id: expect.anything(),
      createdAt: expect.anything(),
      updatedAt: expect.anything(),
    }))

    persistence.resolve({
      id: 'main-session-new',
      title: 'New conversation',
      createdAt: 30,
      updatedAt: 30,
      metadata: {
        preferredWorkspaceId: newWorkspace.id,
        preferredWorkspacePath: newWorkspace.path,
        preferredProjectPath: newWorkspace.path,
      },
      provisional: false,
    })
    const created = await addSessionPromise
    expect(created.session).toMatchObject({ id: 'main-session-new', createdAt: 30, updatedAt: 30, messageCount: 0 })
    expect(useWorkbenchStore.getState().sessions.map((item) => item.id)).toEqual([oldSession.id, 'main-session-new'])
    expect(setLastSessionId).toHaveBeenCalledWith(null)
  })

  it('persists workspace collection selectors independently from browsing directory and honors explicit draft overrides', async () => {
    useWorkbenchStore.getState().setPreferredWorkspaceCollectionId('collection-old')
    expect(patchSessionState).toHaveBeenCalledWith(expect.objectContaining({
      patch: expect.objectContaining({ set: expect.objectContaining({ preferredWorkspaceCollectionId: 'collection-old' }) }),
    }))
    useWorkbenchStore.getState().setCurrentWorkspace(newWorkspace, { persistSessionPreference: false })
    expect(useWorkbenchStore.getState().preferredWorkspaceCollectionId).toBe('collection-old')

    const stored = { ...oldSession, metadata: { ...oldSession.metadata, preferredWorkspaceCollectionId: 'collection-old' } }
    useWorkbenchStore.setState({
      sessions: [stored, { ...oldSession, id: 'old-single-root' }],
      preferredWorkspaceCollectionId: 'another-collection',
    })
    useWorkbenchStore.getState().setSession(stored.id)
    expect(useWorkbenchStore.getState().preferredWorkspaceCollectionId).toBe('collection-old')
    useWorkbenchStore.getState().setSession('old-single-root')
    expect(useWorkbenchStore.getState().preferredWorkspaceCollectionId).toBeNull()

    useWorkbenchStore.setState({ currentSessionId: null, preferredWorkspaceCollectionId: 'collection-new' })
    createSession.mockImplementation(async (request) => ({
      id: 'new-collection-session',
      title: request.title,
      createdAt: 30,
      updatedAt: 30,
      metadata: request.initialMetadata,
      provisional: false,
    }))
    await useWorkbenchStore.getState().addSession({ title: 'Collection conversation' })
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({
      initialMetadata: expect.objectContaining({ preferredWorkspaceCollectionId: 'collection-new' }),
    }))
    await useWorkbenchStore.getState().addSession({
      title: 'Single directory conversation',
      metadata: { preferredWorkspaceCollectionId: null },
    })
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({
      initialMetadata: expect.objectContaining({ preferredWorkspaceCollectionId: null }),
    }))
  })

  it('finalizes only with the Main-issued owner token and adopts Main time', async () => {
    const target: SessionInfo = {
      ...provisionalEmptySession('session-draft'),
      title: 'Draft',
      createdAt: 30,
      updatedAt: 30,
      metadata: {
        rendererOwned: 'keep',
        [PROVISIONAL_SESSION_METADATA_KEY]: {
          schemaVersion: 1,
          kind: 'empty_chat_draft',
          ownerToken: 'main-owner',
          createdAt: 30,
        },
      },
    }
    useWorkbenchStore.setState({ sessions: [target] })
    finalizeSessionDraft.mockResolvedValue({
      sessionId: target.id,
      title: 'Final title',
      updatedAt: 99,
      taskDescription: 'Final task',
      metadata: { rendererOwned: 'keep', taskDescription: 'Final task' },
    })

    await useWorkbenchStore.getState().finalizeDraftSession(target.id, {
      provisionalOwnerToken: 'main-owner',
      title: 'Final title',
      taskDescription: 'Final task',
    })

    expect(finalizeSessionDraft).toHaveBeenCalledWith({
      sessionId: target.id,
      provisionalOwnerToken: 'main-owner',
      title: 'Final title',
      taskDescription: 'Final task',
    })
    expect(finalizeSessionDraft.mock.calls[0]?.[0]).not.toHaveProperty('updatedAt')
    expect(finalizeSessionDraft.mock.calls[0]?.[0]).not.toHaveProperty('metadata')
    expect(useWorkbenchStore.getState().sessions[0]).toMatchObject({
      title: 'Final title',
      updatedAt: 99,
      taskDescription: 'Final task',
      metadata: { rendererOwned: 'keep', taskDescription: 'Final task' },
    })
  })

  it('does not replace a committed title or context with a late draft receipt', async () => {
    const draft = provisionalEmptySession()
    useWorkbenchStore.setState({ sessions: [draft], currentSessionId: draft.id, messages: [] })
    const pending = deferred<Awaited<ReturnType<Window['workbench']['finalizeSessionDraft']>>>()
    finalizeSessionDraft.mockReturnValueOnce(pending.promise)
    const saving = useWorkbenchStore.getState().finalizeDraftSession(draft.id, {
      provisionalOwnerToken: 'owner-empty', title: 'First question', taskDescription: 'Question',
    })
    const live = session(draft.id, { messageCount: 2, title: 'Generated title', updatedAt: 4, metadata: { preferredModelId: 'selected' } })
    useWorkbenchStore.getState().mergeSessionIndex([live])
    pending.resolve({ sessionId: draft.id, title: 'First question', updatedAt: 2, metadata: null })
    await saving
    expect(useWorkbenchStore.getState().sessions).toEqual([live])
  })

  it('does not mutate local state when Main rejects create, archive, rename, or finalize commands', async () => {
    createSession.mockRejectedValueOnce(new Error('sqlite write failed'))
    await expect(useWorkbenchStore.getState().addSession({ title: 'Failed session' }))
      .rejects.toThrow('sqlite write failed')
    expect(useWorkbenchStore.getState().sessions.map((item) => item.id)).toEqual([oldSession.id])

    const target: SessionInfo = {
      id: 'session-mutation-failure',
      title: 'Original title',
      createdAt: 30,
      updatedAt: 30,
      messageCount: 0,
      metadata: { rendererOwned: 'preserved' },
    }
    useWorkbenchStore.setState((state) => ({ sessions: [...state.sessions, target] }))

    changeSessionArchives.mockRejectedValueOnce(new Error('archive write failed'))
    await expect(useWorkbenchStore.getState().archiveSession(target.id)).rejects.toThrow('archive write failed')
    expect(useWorkbenchStore.getState().sessions.find((item) => item.id === target.id)).not.toHaveProperty('archivedAt')

    renameSession.mockRejectedValueOnce(new Error('rename write failed'))
    await expect(useWorkbenchStore.getState().renameSession(target.id, 'Changed title'))
      .rejects.toThrow('rename write failed')
    expect(useWorkbenchStore.getState().sessions.find((item) => item.id === target.id)?.title).toBe('Original title')

    finalizeSessionDraft.mockRejectedValueOnce(new Error('finalize write failed'))
    await expect(useWorkbenchStore.getState().finalizeDraftSession(target.id, {
      provisionalOwnerToken: 'owner',
      title: 'Final title',
      taskDescription: 'Final task',
    })).rejects.toThrow('finalize write failed')
    expect(useWorkbenchStore.getState().sessions.find((item) => item.id === target.id)).toMatchObject({
      title: 'Original title',
      updatedAt: 30,
      metadata: { rendererOwned: 'preserved' },
    })
  })
})

describe('session Trash, archive, provisional abort, and pinning', () => {
  const trashSession = vi.fn()
  const clearChatSession = vi.fn()
  const setLastSessionId = vi.fn()
  const abortProvisionalSession = vi.fn()
  const changeSessionArchives = vi.fn()
  const loadMessagePage = vi.fn()
  const patchSessionState = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('window', {
      workbench: {
        trashSession,
        clearChatSession,
        setLastSessionId,
        abortProvisionalSession,
        changeSessionArchives,
        loadMessagePage,
        patchSessionState,
      },
    })
    const current = session('current')
    const next = session('next')
    const currentMessage = message(current.id)
    const nextMessage = message(next.id)
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [next, current],
      currentSessionId: current.id,
      messages: [currentMessage],
      messagesBySession: { [current.id]: [currentMessage], [next.id]: [nextMessage] },
      messageHistoryBySession: {
        [current.id]: { hasMore: false, loading: false, oldestMessageId: currentMessage.id },
      },
    })
  })

  afterEach(() => {
    useWorkbenchStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps Renderer state intact until Main acknowledges Trash and deduplicates in-flight removals', async () => {
    const admission = deferred<{ item: null; items: [] }>()
    trashSession.mockReturnValue(admission.promise)

    const removal = useWorkbenchStore.getState().removeSession('current')
    const duplicateRemoval = useWorkbenchStore.getState().removeSession('current')

    expect(duplicateRemoval).toBe(removal)
    expect(trashSession).toHaveBeenCalledOnce()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('current')
    expect(clearChatSession).not.toHaveBeenCalled()

    admission.resolve({ item: null, items: [] })
    await removal

    const state = useWorkbenchStore.getState()
    expect(state.sessions.map((candidate) => candidate.id)).toEqual(['next'])
    expect(state.currentSessionId).toBe('next')
    expect(state.messages).toEqual([message('next')])
    expect(state.messagesBySession.current).toBeUndefined()
    expect(state.messageHistoryBySession.current).toBeUndefined()
    expect(setLastSessionId).toHaveBeenCalledWith('next')
  })

  it('preserves state on Trash failure, allows retry, and fails closed when Trash bridge is absent', async () => {
    trashSession.mockRejectedValueOnce(new Error('sqlite busy'))
    await expect(useWorkbenchStore.getState().removeSession('current')).rejects.toThrow('sqlite busy')
    expect(useWorkbenchStore.getState().sessions.map((candidate) => candidate.id)).toEqual(['next', 'current'])
    expect(clearChatSession).not.toHaveBeenCalled()

    vi.stubGlobal('window', { workbench: { setLastSessionId } })
    await expect(useWorkbenchStore.getState().removeSession('current')).rejects.toThrow('Trash service is unavailable')
    expect(useWorkbenchStore.getState().sessions.map((candidate) => candidate.id)).toEqual(['next', 'current'])

    vi.stubGlobal('window', { workbench: { trashSession, clearChatSession, setLastSessionId } })
    trashSession.mockResolvedValueOnce({ item: null, items: [] })
    await expect(useWorkbenchStore.getState().removeSession('current')).resolves.toBeUndefined()
    expect(trashSession).toHaveBeenCalledTimes(2)
    expect(useWorkbenchStore.getState().sessions.map((candidate) => candidate.id)).toEqual(['next'])
  })

  it('archives via dedicated command, evicts inactive cache, serializes overlapping restore, and batches recovered histories', async () => {
    changeSessionArchives.mockResolvedValueOnce({ changedAt: 500, changedIds: ['next'], restoredSessions: [], failures: [] })
    await useWorkbenchStore.getState().archiveSession('next')

    expect(changeSessionArchives).toHaveBeenCalledExactlyOnceWith({ operation: 'archive', entries: [{ sessionId: 'next' }] })
    expect(patchSessionState).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'next')).toMatchObject({
      archivedAt: expect.any(Number),
      archiveReason: 'manual',
    })
    expect(useWorkbenchStore.getState().messagesBySession.next).toBeUndefined()
    expect(useWorkbenchStore.getState().messagesBySession.current).toEqual([message('current')])

    const ids = ['current', 'next', 'cold']
    const messagePage = { messages: [], hasMore: false, historyRevision: 5, firstHistorySequence: null, lastHistorySequence: null }
    changeSessionArchives.mockResolvedValueOnce({
      changedAt: 50,
      changedIds: ids,
      restoredSessions: ids.map((id) => session(id)),
      failures: [],
      recoveredHistories: ids.map((sessionId) => ({ sessionId, messageCount: 0, historyRevision: 5, messagePage })),
    })
    useWorkbenchStore.setState((state) => ({
      messagesBySession: { ...state.messagesBySession, next: [message('next')] },
    }))
    const listener = vi.fn()
    const unsubscribe = useWorkbenchStore.subscribe(listener)
    try {
      await useWorkbenchStore.getState().changeSessionArchives({
        operation: 'restore',
        entries: ids.map((sessionId) => ({ sessionId, trashItemId: `session:${sessionId}` })),
      })
      expect(listener).toHaveBeenCalledOnce()
      const latest = useWorkbenchStore.getState()
      expect(latest.messages).toEqual([])
      expect(latest.messageHistoryBySession.current?.historyRevision).toBe(5)
      expect(latest.messageHistoryBySession.next?.historyRevision).toBe(5)
      expect(latest.messageHistoryBySession.cold).toBeUndefined()
    } finally {
      unsubscribe()
    }
  })

  it('waits for an overlapping archive receipt before applying a later restore', async () => {
    const write = deferred<SessionArchiveBatchResult>()
    const receipt: SessionArchiveBatchResult = { changedAt: 60, changedIds: ['next'], restoredSessions: [], failures: [] }
    changeSessionArchives.mockImplementationOnce(() => write.promise).mockResolvedValueOnce(receipt)
    const mutate = useWorkbenchStore.getState().changeSessionArchives
    const archive = mutate({ operation: 'archive', entries: [{ sessionId: 'next' }] })
    const restore = mutate({ operation: 'restore', entries: [{ sessionId: 'next' }] })
    expect(changeSessionArchives).toHaveBeenCalledOnce()
    write.resolve(receipt)
    await Promise.all([archive, restore])
    expect(useWorkbenchStore.getState().sessions.find((entry) => entry.id === 'next')?.archivedAt).toBeUndefined()
  })

  it('releases cache entries absent from an authoritative session-index replacement', () => {
    const current = useWorkbenchStore.getState().sessions.find((candidate) => candidate.id === 'current')!
    useWorkbenchStore.getState().setSessions([current])
    expect(useWorkbenchStore.getState().messagesBySession.next).toBeUndefined()
    expect(useWorkbenchStore.getState().messagesBySession.current).toEqual([message('current')])
  })

  it('preserves optimistic rows during post-Trash fallback load and drops stale fallback after switching away', async () => {
    const fallbackPage = deferred<RendererMessagePage>()
    trashSession.mockResolvedValue({ item: null, items: [] })
    loadMessagePage.mockReturnValueOnce(fallbackPage.promise)
    useWorkbenchStore.setState((state) => ({
      messagesBySession: { current: state.messagesBySession.current ?? [] },
    }))

    const removal = useWorkbenchStore.getState().removeSession('current')
    await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledOnce())
    const optimistic = { id: 'next-optimistic', role: 'user' as const, content: 'pending write', timestamp: 2, isComplete: false }
    useWorkbenchStore.setState({ messages: [optimistic], messagesBySession: { next: [optimistic] } })
    fallbackPage.resolve({
      messages: [{ ...message('next'), historySequence: 1, isComplete: true }],
      hasMore: false,
      historyRevision: 1,
      firstHistorySequence: 1,
      lastHistorySequence: 1,
    })
    await removal
    expect(useWorkbenchStore.getState().messages.map((candidate) => candidate.id)).toEqual([
      'next-message',
      'next-optimistic',
    ])

    const staleFallback = deferred<RendererMessagePage>()
    loadMessagePage.mockReturnValueOnce(staleFallback.promise)
    useWorkbenchStore.setState({
      sessions: [session('next'), session('current')],
      currentSessionId: 'current',
      messages: [message('current')],
      messagesBySession: { current: [message('current')] },
    })
    const staleRemoval = useWorkbenchStore.getState().removeSession('current')
    await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledTimes(2))
    await useWorkbenchStore.getState().beginDraftSession()
    useWorkbenchStore.getState().setSession('next')
    const newer = { id: 'next-newer', role: 'assistant' as const, content: 'new selection state', timestamp: 3, isComplete: false }
    useWorkbenchStore.setState({ messages: [newer], messagesBySession: { next: [newer] } })
    staleFallback.resolve({
      messages: [{ ...message('next'), historySequence: 1, isComplete: true }],
      hasMore: false,
      historyRevision: 1,
      firstHistorySequence: 1,
      lastHistorySequence: 1,
    })
    await staleRemoval
    expect(useWorkbenchStore.getState().messages).toEqual([newer])
  })

  it('guards provisional empty draft abort across pending confirmation, error, Main adoption, and local adoption', async () => {
    const empty = provisionalEmptySession()
    const mountEmpty = (extra: Partial<ReturnType<typeof useWorkbenchStore.getState>> = {}) => {
      useWorkbenchStore.setState({
        sessions: [empty],
        currentSessionId: empty.id,
        messages: [],
        messagesBySession: { [empty.id]: [] },
        ...extra,
      })
    }

    mountEmpty()
    const admission = deferred<{ aborted: true; reason: 'aborted' }>()
    abortProvisionalSession.mockReturnValueOnce(admission.promise)
    const beginningDraft = useWorkbenchStore.getState().beginDraftSession()
    await Promise.resolve()
    expect(useWorkbenchStore.getState().currentSessionId).toBe(empty.id)
    expect(clearChatSession).not.toHaveBeenCalled()
    admission.resolve({ aborted: true, reason: 'aborted' })
    await beginningDraft
    expect(useWorkbenchStore.getState().currentSessionId).toBeNull()
    expect(useWorkbenchStore.getState().sessions).toEqual([])
    expect(setLastSessionId).toHaveBeenCalledWith(null)

    const addToast = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mountEmpty({ addToast })
    abortProvisionalSession.mockRejectedValueOnce(new Error('sqlite busy'))
    await useWorkbenchStore.getState().beginDraftSession()
    expect(useWorkbenchStore.getState().currentSessionId).toBe(empty.id)
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))

    mountEmpty()
    abortProvisionalSession.mockResolvedValueOnce({ aborted: false, reason: 'adopted' })
    await useWorkbenchStore.getState().beginDraftSession()
    expect(useWorkbenchStore.getState().currentSessionId).toBe(empty.id)

    mountEmpty()
    abortProvisionalSession.mockResolvedValueOnce({ aborted: true, reason: 'aborted' })
    await expect(useWorkbenchStore.getState().abortProvisionalSession(empty.id, 'owner-empty'))
      .resolves.toEqual({ aborted: true, reason: 'aborted' })
    expect(useWorkbenchStore.getState().sessions).toEqual([])

    const adoptedMessage = message('empty')
    const adopted = provisionalEmptySession('empty', 1)
    abortProvisionalSession.mockClear()
    useWorkbenchStore.setState({
      sessions: [adopted],
      currentSessionId: adopted.id,
      messages: [adoptedMessage],
      messagesBySession: { [adopted.id]: [adoptedMessage] },
    })
    await expect(useWorkbenchStore.getState().abortProvisionalSession(adopted.id, 'owner-empty'))
      .resolves.toEqual({ aborted: false, reason: 'adopted' })
    expect(abortProvisionalSession).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().sessions).toEqual([adopted])
  })

  it('writes only pin intent for compact inactive sessions and preserves state on rejection', async () => {
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [session('inactive', { title: 'Inactive', updatedAt: 2 })],
    })
    patchSessionState.mockResolvedValueOnce({
      sessionId: 'inactive',
      updatedAt: 2,
      metadata: { pinned: true, futureData: { preserved: true } },
    })

    await useWorkbenchStore.getState().setSessionPinned('inactive', true)
    expect(patchSessionState).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'inactive',
      returnMetadata: false,
      patch: { set: { pinned: true } },
    })
    useWorkbenchStore.getState().setSessions(
      useWorkbenchStore.getState().sessions.map((item) => ({ ...item, title: 'Renamed' })),
    )
    expect(useWorkbenchStore.getState().sessions[0]).toMatchObject({ id: 'inactive', title: 'Renamed', pinned: true })
    expect(useWorkbenchStore.getState().sessions[0]).not.toHaveProperty('metadata')

    useWorkbenchStore.setState({
      ...initialState,
      sessions: [session('inactive', { title: 'Inactive', updatedAt: 2 })],
    })
    patchSessionState.mockRejectedValueOnce(new Error('persist failed'))
    await expect(useWorkbenchStore.getState().setSessionPinned('inactive', true)).rejects.toThrow('persist failed')
    expect(useWorkbenchStore.getState().sessions[0].pinned).toBeUndefined()
  })
})
