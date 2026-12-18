// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import {
  createLegacyHbsFrontendRuntime,
  type LegacyFrontendState,
  type LegacyMessageState,
  type LegacyModelState,
  type LegacySessionState,
  type LegacyWorkspaceState,
} from './legacyFrontendClient'
import { projectLegacySessionStates } from './legacySessionProjection'
import type { LegacyApprovalController } from './legacyApprovalController'

function stateSource(initial: LegacyFrontendState) {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      getState: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    update(next: LegacyFrontendState) {
      state = next
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function emptyState(
  connectionStatus: LegacyFrontendState['connectionStatus'],
  reconnectAttempt = 0,
): LegacyFrontendState {
  return {
    connectionStatus,
    reconnectAttempt,
    currentSessionId: null,
    sessions: [],
    conversation: { sessionId: null, items: [], activity: 'idle' },
    currentWorkspace: null,
    workspaces: [],
  }
}

function workspaceControl() {
  const resolveAvailable = vi.fn(
    async (workspace: LegacyWorkspaceState): Promise<LegacyWorkspaceState | null> => workspace,
  )
  const activate = vi.fn(async ({ workspace }: {
    workspace: LegacyWorkspaceState
  }): Promise<{
    committed: boolean
    workspace: LegacyWorkspaceState | null
  }> => ({
    committed: true,
    workspace,
  }))
  return {
    resolveAvailable,
    activate,
  }
}

function sessionControl() {
  return {
    beginDraft: vi.fn(async (): Promise<'started' | 'superseded' | 'unavailable'> => 'started'),
    activate: vi.fn(async (
      _input: Readonly<{ sessionId: string }>,
    ): Promise<'activated' | 'superseded' | 'unavailable'> => 'activated'),
  }
}

function conversationControl() {
  return {
    send: vi.fn(async () => ({
      status: 'admitted' as const,
      receipt: { sessionId: 'session-1', messageId: 'message-1' },
    })),
    stop: vi.fn(async (
      _input: Readonly<{ sessionId: string }>,
    ): Promise<'stopped' | 'not_active' | 'unavailable'> => 'stopped'),
  }
}

function conversationHistoryControl() {
  return {
    loadEarlier: vi.fn(async (
      _input: Readonly<{ sessionId: string }>,
    ): Promise<
      | 'loaded'
      | 'exhausted'
      | 'already_loading'
      | 'busy'
      | 'superseded'
      | 'unavailable'
    > => 'loaded'),
  }
}

function modelControl() {
  return {
    select: vi.fn(async (
      _input: Readonly<{ modelId: string }>,
    ): Promise<'selected' | 'superseded' | 'unavailable'> => 'selected'),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

describe('legacy HBS frontend runtime adapter', () => {
  it('reads one coherent Store snapshot for each publication', () => {
    const snapshot = emptyState('connected')
    const getState = vi.fn(() => snapshot)
    let stateListener: (() => void) | undefined
    const runtime = createLegacyHbsFrontendRuntime({
      state: {
        getState,
        subscribe: (listener) => {
          stateListener = listener
          return () => {
            stateListener = undefined
          }
        },
      },
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    const release = runtime.attach()
    getState.mockClear()
    stateListener?.()

    expect(getState).toHaveBeenCalledOnce()
    release()
  })

  it('does not let a reentrant listener publish an older resource snapshot', () => {
    const state = stateSource(emptyState('connected'))
    const workspaceA: LegacyWorkspaceState = {
      id: 'workspace-a',
      name: 'Workspace A',
      path: 'D:\\workspace-a',
      branch: 'main',
    }
    const workspaceB: LegacyWorkspaceState = {
      id: 'workspace-b',
      name: 'Workspace B',
      path: 'D:\\workspace-b',
      branch: 'main',
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })
    let reentered = false
    const observedWorkspaceIds: Array<string | null> = []
    runtime.client.connection.subscribe(() => {
      if (reentered) return
      reentered = true
      state.update({
        ...emptyState('connected', 2),
        currentWorkspace: workspaceB,
        workspaces: [workspaceB],
      })
    })
    runtime.client.workspaces.subscribe(() => {
      observedWorkspaceIds.push(runtime.client.workspaces.getSnapshot().activeWorkspaceId)
    })
    const release = runtime.attach()

    state.update({
      ...emptyState('connecting', 1),
      currentWorkspace: workspaceA,
      workspaces: [workspaceA],
    })

    expect(runtime.client.workspaces.getSnapshot().activeWorkspaceId).toBe(workspaceB.id)
    expect(observedWorkspaceIds.length).toBeGreaterThan(0)
    expect(observedWorkspaceIds.every((workspaceId) => workspaceId === workspaceB.id)).toBe(true)
    release()
  })

  it('owns one subscription set and projects Store and Host state', () => {
    const state = stateSource(emptyState('disconnected'))
    const reconnect = vi.fn()
    let hostListener: ((status: string) => void) | undefined
    const stopHost = vi.fn()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect },
      host: {
        onWorkbenchBridgeStatus: (listener) => {
          hostListener = listener
          return stopHost
        },
      },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })
    const onChange = vi.fn()
    runtime.client.connection.subscribe(onChange)

    expect(runtime.client.contractVersion).toBe(1)
    expect(runtime.client.capabilities).toEqual({})
    expect(runtime.client.capabilities.workspaceRegistrationV1).toBeUndefined()

    state.update(emptyState('connecting', 1))
    const releaseFirst = runtime.attach()
    const releaseSecond = runtime.attach()
    expect(state.listenerCount()).toBe(1)
    expect(runtime.client.connection.getSnapshot()).toMatchObject({
      status: 'connecting',
      reconnectAttempt: 1,
    })

    state.update(emptyState('connecting', 2))
    expect(runtime.client.connection.getSnapshot()).toMatchObject({
      status: 'connecting',
      reconnectAttempt: 2,
      hostStatus: 'unknown',
    })

    hostListener?.('ready')
    expect(reconnect).toHaveBeenCalledTimes(1)
    expect(runtime.client.connection.getSnapshot().hostStatus).toBe('ready')
    expect(onChange).toHaveBeenCalled()

    releaseFirst()
    expect(state.listenerCount()).toBe(1)
    releaseSecond()
    expect(state.listenerCount()).toBe(0)
    expect(stopHost).toHaveBeenCalledTimes(1)
  })

  it('exposes an optional approval capability and owns its observation lifecycle', () => {
    const state = stateSource(emptyState('connected'))
    const stopApproval = vi.fn()
    const approval: LegacyApprovalController = {
      capability: {
        getSnapshot: () => ({ current: null }),
        subscribe: () => () => undefined,
        choose: vi.fn(),
      },
      forSession: () => approval.capability,
      attach: vi.fn(() => stopApproval),
      refreshContext: vi.fn(),
      setTranslator: vi.fn(),
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      approval,
    })

    expect(runtime.client.capabilities.approvalsV1).toBe(approval.capability)

    const releaseFirst = runtime.attach()
    const releaseSecond = runtime.attach()
    expect(approval.attach).toHaveBeenCalledOnce()
    expect(approval.refreshContext).toHaveBeenCalled()

    vi.mocked(approval.refreshContext).mockClear()
    state.update(emptyState('connecting'))
    expect(approval.refreshContext).toHaveBeenCalledOnce()

    releaseFirst()
    expect(stopApproval).not.toHaveBeenCalled()
    releaseSecond()
    expect(stopApproval).toHaveBeenCalledOnce()
  })

  it('owns desktop window observation and ignores a stale initial maximize read', async () => {
    const state = stateSource(emptyState('connected'))
    const initialMaximized = deferred<boolean>()
    const minimize = vi.fn(async () => undefined)
    const maximize = vi.fn(async () => undefined)
    const close = vi.fn(async () => undefined)
    const stopMaximized = vi.fn()
    let onMaximized: ((maximized: boolean) => void) | undefined
    const observeMaximized = vi.fn((listener: (maximized: boolean) => void) => {
      onMaximized = listener
      return stopMaximized
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {
        minimize,
        maximize,
        close,
        isMaximized: () => initialMaximized.promise,
        onMaximizedChange: observeMaximized,
      },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })
    const onChange = vi.fn()
    runtime.client.appWindow.subscribe(onChange)

    expect(runtime.client.appWindow.getSnapshot()).toEqual({
      isMaximized: false,
      controlsAvailable: true,
    })
    const release = runtime.attach()
    const releaseSecond = runtime.attach()
    expect(observeMaximized).toHaveBeenCalledOnce()
    onMaximized?.(true)
    initialMaximized.resolve(false)
    await initialMaximized.promise
    await Promise.resolve()

    expect(runtime.client.appWindow.getSnapshot().isMaximized).toBe(true)
    expect(onChange).toHaveBeenCalledOnce()
    await expect(runtime.client.appWindow.minimize())
      .resolves.toEqual({ ok: true, value: undefined })
    await expect(runtime.client.appWindow.toggleMaximized())
      .resolves.toEqual({ ok: true, value: undefined })
    runtime.client.appWindow.requestClose()
    await Promise.resolve()
    expect(minimize).toHaveBeenCalledOnce()
    expect(maximize).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()

    release()
    expect(stopMaximized).not.toHaveBeenCalled()
    releaseSecond()
    onMaximized?.(false)
    expect(stopMaximized).toHaveBeenCalledOnce()
    expect(runtime.client.appWindow.getSnapshot().isMaximized).toBe(true)
  })

  it('ignores an initial maximize read that settles after detach and reattach', async () => {
    const state = stateSource(emptyState('connected'))
    const staleRead = deferred<boolean>()
    const isMaximized = vi.fn()
      .mockReturnValueOnce(staleRead.promise)
      .mockResolvedValueOnce(false)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {
        minimize: vi.fn(async () => undefined),
        maximize: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        isMaximized,
        onMaximizedChange: () => () => undefined,
      },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    const releaseFirst = runtime.attach()
    releaseFirst()
    const releaseSecond = runtime.attach()
    await Promise.resolve()
    staleRead.resolve(true)
    await staleRead.promise
    await Promise.resolve()

    expect(isMaximized).toHaveBeenCalledTimes(2)
    expect(runtime.client.appWindow.getSnapshot().isMaximized).toBe(false)
    releaseSecond()
  })

  it('normalizes unavailable and failed desktop window commands', async () => {
    const state = stateSource(emptyState('connected'))
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {
        minimize: vi.fn(async () => {
          throw new Error('window bridge failed')
        }),
      },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    expect(runtime.client.appWindow.getSnapshot().controlsAvailable).toBe(false)
    await expect(runtime.client.appWindow.minimize()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'unavailable',
        message: 'The desktop window command could not be completed.',
        retryable: true,
      },
    })
    await expect(runtime.client.appWindow.toggleMaximized()).resolves.toMatchObject({
      ok: false,
      error: { code: 'unavailable', retryable: false },
    })
    expect(() => runtime.client.appWindow.requestClose()).not.toThrow()
  })

  it('normalizes legacy Host status and reports unavailable restart support', async () => {
    const state = stateSource(emptyState('connected'))
    const reconnect = vi.fn()
    let hostListener: ((status: string) => void) | undefined
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect },
      host: {
        onWorkbenchBridgeStatus: (listener) => {
          hostListener = listener
          return () => undefined
        },
      },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })
    const release = runtime.attach()

    hostListener?.('not-found')
    expect(runtime.client.connection.getSnapshot().hostStatus).toBe('not_found')
    hostListener?.('future-status')
    expect(runtime.client.connection.getSnapshot().hostStatus).toBe('unknown')

    await expect(runtime.client.connection.restartHost()).resolves.toMatchObject({
      ok: false,
      error: { code: 'unavailable', retryable: false },
    })
    expect(reconnect).not.toHaveBeenCalled()
    release()
  })

  it('normalizes Host restart success and failure as public Results', async () => {
    const state = stateSource(emptyState('connected'))
    const restartWorkbenchBridge = vi.fn(async () => undefined)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: { restartWorkbenchBridge },
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    await expect(runtime.client.connection.restartHost()).resolves.toEqual({
      ok: true,
      value: undefined,
    })
    restartWorkbenchBridge.mockRejectedValueOnce(new Error('private host detail'))
    await expect(runtime.client.connection.restartHost()).resolves.toMatchObject({
      ok: false,
      error: {
        code: 'unavailable',
        message: 'The HBS host could not be restarted.',
        retryable: true,
      },
    })
  })

  it('exposes clarification as an optional capability with validated responses', async () => {
    const request = Object.freeze({
      id: 'clarification-public',
      sessionId: 'session-1',
      questions: Object.freeze([Object.freeze({
        id: 'question-1',
        title: 'Choice',
        prompt: 'Choose one',
        selection: 'single' as const,
        options: Object.freeze([
          Object.freeze({ id: 'option-1', label: 'One' }),
          Object.freeze({ id: 'option-2', label: 'Two' }),
        ]),
        customAnswer: true,
      })]),
    })
    const initialState: LegacyFrontendState = {
      ...emptyState('connected'),
      currentSessionId: 'session-1',
      clarification: request,
    }
    const state = stateSource(initialState)
    const pendingResponse = deferred<'responded' | 'not_found' | 'superseded' | 'unavailable'>()
    const respond = vi.fn(() => pendingResponse.promise)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      clarification: { respond },
    })
    const capability = runtime.client.capabilities.clarificationsV1
    expect(capability?.getSnapshot()).toEqual({ current: request })
    const clarifications = capability!

    const submitting = capability!.submit({
      clarificationId: request.id,
      answers: [{
        questionId: 'question-1',
        optionIds: ['option-2'],
        customText: 'because',
      }],
    })
    await expect(capability!.skip({ clarificationId: request.id })).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready' },
    })
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      clarificationId: request.id,
      status: 'submitted',
      answers: {
        'question-1': { optionIds: ['option-2'], otherText: 'because' },
      },
    })
    pendingResponse.resolve('responded')
    await expect(submitting).resolves.toEqual({ ok: true, value: undefined })

    for (const malformedRequest of [null, {}]) {
      await expect(clarifications.submit(
        malformedRequest as unknown as Parameters<typeof clarifications.submit>[0],
      )).resolves.toMatchObject({
        ok: false,
        error: { code: 'invalid_input' },
      })
      await expect(clarifications.skip(
        malformedRequest as unknown as Parameters<typeof clarifications.skip>[0],
      )).resolves.toMatchObject({
        ok: false,
        error: { code: 'invalid_input' },
      })
    }
    await expect(capability!.submit({
      clarificationId: request.id,
      answers: [{ questionId: 'question-1', optionIds: ['unknown'] }],
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_input' },
    })
    await expect(capability!.skip({ clarificationId: 'stale' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  it('projects registered workspaces and exposes semantic activation', async () => {
    const first: LegacyWorkspaceState = {
      id: 'workspace-1',
      name: 'Workspace 1',
      path: 'D:\\Workspace-1',
      branch: 'main',
      isGitRepo: true,
    }
    const missing: LegacyWorkspaceState = {
      id: 'workspace-missing',
      name: 'Missing workspace',
      path: 'D:\\Missing',
      branch: '',
      workspaceAvailability: 'offline',
      workspaceUnavailableReason: 'workspace_path_unavailable',
    }
    const futureKind: LegacyWorkspaceState = {
      id: 'workspace-future',
      name: 'Future workspace',
      path: 'D:\\Future',
      branch: '',
      kind: 'future-kind',
    }
    const state = stateSource({
      connectionStatus: 'connected',
      reconnectAttempt: 0,
      currentSessionId: null,
      sessions: [],
      conversation: { sessionId: null, items: [], activity: 'idle' },
      currentWorkspace: first,
      workspaces: [first, missing, futureKind],
    })
    const workspace = workspaceControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })
    const release = runtime.attach()

    expect(runtime.client.workspaces.getSnapshot()).toMatchObject({
      activeWorkspaceId: 'workspace-1',
      items: [
        { id: 'workspace-1', kind: 'main', availability: 'available', git: { branch: 'main' } },
        { id: 'workspace-missing', availability: 'unavailable', unavailableReason: 'path_unavailable' },
        { id: 'workspace-future', kind: 'other', availability: 'available' },
      ],
    })
    expect(runtime.client.workspaces.getSnapshot().items[0]?.git).toEqual({ branch: 'main' })
    await expect(runtime.client.workspaces.activate({
      workspaceId: 'workspace-1',
    })).resolves.toMatchObject({ ok: true, value: { id: 'workspace-1' } })
    expect(workspace.activate).toHaveBeenNthCalledWith(1, {
      workspace: first,
    })
    expect(workspace.resolveAvailable).toHaveBeenCalledTimes(1)
    expect(workspace.activate).toHaveBeenCalledTimes(1)
    for (const invalidRequest of [
      null,
      undefined,
      'workspace-1',
      [],
      { workspaceId: 42 },
    ]) {
      await expect(runtime.client.workspaces.activate(
        invalidRequest as unknown as Parameters<typeof runtime.client.workspaces.activate>[0],
      )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
    expect(workspace.resolveAvailable).toHaveBeenCalledTimes(1)
    expect(workspace.activate).toHaveBeenCalledTimes(1)
    await expect(runtime.client.workspaces.activate({ workspaceId: 'unknown' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })

    release()
  })

  it('does not expose an active workspace id that is absent from the public items', () => {
    const detachedCurrentWorkspace: LegacyWorkspaceState = {
      id: 'workspace-detached',
      name: 'Detached workspace',
      path: 'D:\\Detached',
      branch: 'main',
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentWorkspace: detachedCurrentWorkspace,
      workspaces: [],
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    expect(runtime.client.workspaces.getSnapshot()).toEqual({
      activeWorkspaceId: null,
      items: [],
    })
  })

  it('keeps workspace registration cancellation snapshot-neutral', async () => {
    const activeWorkspace: LegacyWorkspaceState = {
      id: 'workspace-active',
      name: 'Active workspace',
      path: 'D:\\Active',
      branch: 'main',
      isGitRepo: true,
    }
    const initialState: LegacyFrontendState = {
      ...emptyState('connected'),
      currentWorkspace: activeWorkspace,
      workspaces: [activeWorkspace],
    }
    const state = stateSource(initialState)
    const workspace = {
      ...workspaceControl(),
      pickAndRegister: vi.fn(async (): Promise<LegacyWorkspaceState | null> => null),
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })
    const snapshotBefore = runtime.client.workspaces.getSnapshot()

    await expect(runtime.client.capabilities.workspaceRegistrationV1!.pickAndRegister())
      .resolves.toEqual({ ok: true, value: { status: 'cancelled' } })
    expect(workspace.pickAndRegister).toHaveBeenCalledOnce()
    expect(state.source.getState()).toBe(initialState)
    expect(runtime.client.workspaces.getSnapshot()).toBe(snapshotBefore)
  })

  it('publishes a registered workspace before resolving without activating it', async () => {
    const activeWorkspace: LegacyWorkspaceState = {
      id: 'workspace-active',
      name: 'Active workspace',
      path: 'D:\\Active',
      branch: 'main',
      isGitRepo: true,
    }
    const registeredWorkspace: LegacyWorkspaceState = {
      id: 'workspace-registered',
      name: 'Registered workspace',
      path: 'D:\\Registered',
      branch: 'feature/registration',
      kind: 'main',
      isGitRepo: true,
      changedFiles: 2,
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentWorkspace: activeWorkspace,
      workspaces: [activeWorkspace],
    })
    const workspace = {
      ...workspaceControl(),
      pickAndRegister: vi.fn(async (): Promise<LegacyWorkspaceState | null> => {
        const current = state.source.getState()
        state.update({
          ...current,
          workspaces: [...current.workspaces, registeredWorkspace],
        })
        return registeredWorkspace
      }),
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })

    const observedAtResolution = await runtime.client.capabilities.workspaceRegistrationV1!
      .pickAndRegister()
      .then((result) => ({
        result,
        workspaces: runtime.client.workspaces.getSnapshot(),
      }))

    expect(observedAtResolution.result).toEqual({
      ok: true,
      value: {
        status: 'registered',
        workspace: {
          id: registeredWorkspace.id,
          name: registeredWorkspace.name,
          path: registeredWorkspace.path,
          kind: 'main',
          availability: 'available',
          git: {
            branch: registeredWorkspace.branch,
            changedFiles: registeredWorkspace.changedFiles,
          },
        },
      },
    })
    expect(observedAtResolution.workspaces.items.map(({ id }) => id)).toEqual([
      activeWorkspace.id,
      registeredWorkspace.id,
    ])
    expect(observedAtResolution.workspaces.activeWorkspaceId).toBe(activeWorkspace.id)
    expect(workspace.activate).not.toHaveBeenCalled()
  })

  it('fails safely when registration does not update the required workspace snapshot', async () => {
    const unregisteredWorkspace: LegacyWorkspaceState = {
      id: 'workspace-unregistered',
      name: 'Unregistered workspace',
      path: 'D:\\Unregistered',
      branch: '',
    }
    const state = stateSource(emptyState('connected'))
    const workspace = {
      ...workspaceControl(),
      pickAndRegister: vi.fn(async (): Promise<LegacyWorkspaceState | null> => (
        unregisteredWorkspace
      )),
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })

    await expect(runtime.client.capabilities.workspaceRegistrationV1!.pickAndRegister())
      .resolves.toEqual({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The selected workspace could not be registered.',
          retryable: true,
        },
      })
    expect(runtime.client.workspaces.getSnapshot()).toEqual({
      activeWorkspaceId: null,
      items: [],
    })
  })

  it('maps workspace picker failures without exposing private errors', async () => {
    const privateFailure = new Error('private picker path and stack')
    const reportError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const state = stateSource(emptyState('connected'))
    const workspace = {
      ...workspaceControl(),
      pickAndRegister: vi.fn(async (): Promise<LegacyWorkspaceState | null> => {
        throw privateFailure
      }),
    }
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })

    try {
      const result = await runtime.client.capabilities.workspaceRegistrationV1!.pickAndRegister()
      expect(result).toEqual({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The workspace picker could not be completed.',
          retryable: true,
        },
      })
      expect(JSON.stringify(result)).not.toContain(privateFailure.message)
      expect(reportError).toHaveBeenCalledWith(
        '[FrontendRuntime] Workspace registration failed.',
        privateFailure,
      )
    } finally {
      reportError.mockRestore()
    }
  })

  it('revalidates unavailable workspaces before activation', async () => {
    const offline: LegacyWorkspaceState = {
      id: 'workspace-1',
      name: 'Workspace 1',
      path: 'D:\\Workspace-1',
      branch: '',
      workspaceAvailability: 'offline',
      workspaceUnavailableReason: 'workspace_path_unavailable',
    }
    const recovered: LegacyWorkspaceState = {
      ...offline,
      branch: 'main',
      workspaceAvailability: 'available',
      workspaceUnavailableReason: undefined,
      isGitRepo: true,
    }
    const state = stateSource({
      connectionStatus: 'connected',
      reconnectAttempt: 0,
      currentSessionId: null,
      sessions: [],
      conversation: { sessionId: null, items: [], activity: 'idle' },
      currentWorkspace: null,
      workspaces: [offline],
    })
    const workspace = workspaceControl()
    workspace.resolveAvailable.mockResolvedValueOnce(recovered)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace,
      session: sessionControl(),
      conversation: conversationControl(),
    })

    await expect(runtime.client.workspaces.activate({ workspaceId: offline.id }))
      .resolves.toMatchObject({ ok: true, value: { availability: 'available' } })
    expect(workspace.resolveAvailable).toHaveBeenCalledWith(offline)
    expect(workspace.activate).toHaveBeenCalledWith({
      workspace: recovered,
    })

    workspace.resolveAvailable.mockResolvedValueOnce(null)
    await expect(runtime.client.workspaces.activate({ workspaceId: offline.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
    expect(workspace.activate).toHaveBeenCalledTimes(1)
  })

  it('projects user-facing sessions and delegates semantic activation', async () => {
    const first: LegacySessionState = {
      id: 'session-1',
      title: 'Session 1',
      createdAt: 10,
      lastActivityAt: 30,
      messageCount: 2,
      archived: false,
    }
    const archived: LegacySessionState = {
      id: 'session-2',
      title: 'Archived session',
      createdAt: 20,
      lastActivityAt: 40,
      messageCount: 4,
      archived: true,
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: first.id,
      sessions: [first, archived],
    })
    const session = sessionControl()
    session.activate.mockImplementation(async ({ sessionId }) => {
      state.update({ ...state.source.getState(), currentSessionId: sessionId })
      return 'activated'
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session,
      conversation: conversationControl(),
    })
    const onChange = vi.fn()
    runtime.client.sessions.subscribe(onChange)
    const release = runtime.attach()

    expect(runtime.client.sessions.getSnapshot()).toEqual({
      activeSessionId: first.id,
      items: [first, archived],
    })
    await expect(runtime.client.sessions.activate({ sessionId: first.id }))
      .resolves.toMatchObject({ ok: true, value: { id: first.id } })
    expect(session.activate).toHaveBeenCalledWith({ sessionId: first.id })

    await expect(runtime.client.sessions.activate({ sessionId: archived.id }))
      .resolves.toMatchObject({ ok: true, value: { id: archived.id, archived: true } })
    expect(session.activate).toHaveBeenCalledWith({ sessionId: archived.id })
    await expect(runtime.client.sessions.activate({ sessionId: 'internal-or-missing' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })

    for (const invalidRequest of [
      null,
      undefined,
      'session-1',
      [],
      {},
      { sessionId: 42 },
      { sessionId: ' ' },
      Object.defineProperty({}, 'sessionId', {
        get() {
          throw new Error('unreadable request')
        },
      }),
    ]) {
      await expect(runtime.client.sessions.activate(
        invalidRequest as unknown as Parameters<typeof runtime.client.sessions.activate>[0],
      )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
    expect(session.activate).toHaveBeenCalledTimes(2)

    onChange.mockClear()
    state.update({ ...state.source.getState(), reconnectAttempt: 1 })
    expect(onChange).not.toHaveBeenCalled()
    state.update({
      ...state.source.getState(),
      sessions: [{ ...first, title: 'Renamed' }, archived],
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    release()
  })

  it('does not report an uncommitted or failed session activation as success', async () => {
    const target: LegacySessionState = {
      id: 'session-1',
      title: 'Session 1',
      createdAt: 10,
      lastActivityAt: 30,
      messageCount: 2,
      archived: false,
    }
    const state = stateSource({
      ...emptyState('connected'),
      sessions: [target],
    })
    const session = sessionControl()
    session.activate.mockResolvedValueOnce('unavailable')
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session,
      conversation: conversationControl(),
    })

    await expect(runtime.client.sessions.activate({ sessionId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
    session.activate.mockResolvedValueOnce('superseded')
    await expect(runtime.client.sessions.activate({ sessionId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    session.activate.mockRejectedValueOnce(new Error('history unavailable'))
    await expect(runtime.client.sessions.activate({ sessionId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable', retryable: true } })
    session.activate.mockResolvedValueOnce('activated')
    await expect(runtime.client.sessions.activate({ sessionId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })

    session.activate.mockImplementationOnce(async ({ sessionId }) => {
      state.update({
        ...state.source.getState(),
        currentSessionId: sessionId,
        sessions: [],
      })
      return 'activated'
    })
    await expect(runtime.client.sessions.activate({ sessionId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
  })

  it('does not expose an internal active session through the public snapshot', () => {
    const rawSessions: SessionInfo[] = [
      {
        id: 'visible-session',
        title: 'Visible session',
        createdAt: 10,
        updatedAt: 20,
        lastMessageAt: 20,
        messageCount: 1,
      },
      {
        id: 'internal-session',
        title: 'Internal session',
        createdAt: 10,
        updatedAt: 20,
        lastMessageAt: 20,
        messageCount: 1,
        sessionKind: 'local_tool',
      },
    ]
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'internal-session',
      sessions: projectLegacySessionStates(rawSessions),
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    expect(runtime.client.sessions.getSnapshot()).toEqual({
      activeSessionId: null,
      items: [expect.objectContaining({ id: 'visible-session' })],
    })
  })

  it('distinguishes two overlapping activations of the same session', async () => {
    const target: LegacySessionState = {
      id: 'session-1',
      title: 'Session 1',
      createdAt: 10,
      lastActivityAt: 30,
      messageCount: 2,
      archived: false,
    }
    const state = stateSource({
      ...emptyState('connected'),
      sessions: [target],
    })
    const first = deferred<'activated' | 'superseded' | 'unavailable'>()
    const second = deferred<'activated' | 'superseded' | 'unavailable'>()
    const session = sessionControl()
    session.activate
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session,
      conversation: conversationControl(),
    })

    const firstActivation = runtime.client.sessions.activate({ sessionId: target.id })
    const secondActivation = runtime.client.sessions.activate({ sessionId: target.id })
    state.update({ ...state.source.getState(), currentSessionId: target.id })
    second.resolve('activated')
    await expect(secondActivation).resolves.toMatchObject({
      ok: true,
      value: { id: target.id },
    })
    first.resolve('superseded')
    await expect(firstActivation).resolves.toMatchObject({
      ok: false,
      error: { code: 'cancelled' },
    })
  })

  it('copies the session identifier before awaiting activation', async () => {
    const first: LegacySessionState = {
      id: 'session-1',
      title: 'Session 1',
      createdAt: 10,
      lastActivityAt: 30,
      messageCount: 2,
      archived: false,
    }
    const second: LegacySessionState = {
      ...first,
      id: 'session-2',
      title: 'Session 2',
    }
    const state = stateSource({
      ...emptyState('connected'),
      sessions: [first, second],
    })
    const pending = deferred<'activated' | 'superseded' | 'unavailable'>()
    const session = sessionControl()
    session.activate.mockImplementationOnce(() => pending.promise)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session,
      conversation: conversationControl(),
    })
    const request = { sessionId: first.id }

    const activation = runtime.client.sessions.activate(request)
    request.sessionId = second.id
    state.update({ ...state.source.getState(), currentSessionId: first.id })
    pending.resolve('activated')

    await expect(activation).resolves.toMatchObject({
      ok: true,
      value: { id: first.id },
    })
    expect(session.activate).toHaveBeenCalledExactlyOnceWith({ sessionId: first.id })
  })

  it('publishes narrow models and selects only one current opaque handle', async () => {
    const first: LegacyModelState = Object.freeze({
      id: 'model-1',
      name: 'Model One',
      description: 'provider-model-one',
      source: Object.freeze({ id: 'source-1', name: 'Source One' }),
    })
    const second: LegacyModelState = Object.freeze({
      id: 'model-2',
      name: 'Model Two',
      description: 'provider-model-two',
      source: Object.freeze({ id: 'source-2', name: 'Source Two' }),
    })
    const state = stateSource({
      ...emptyState('connected'),
      models: { selectedModelId: 'model-1', items: [first, second] },
    })
    const model = modelControl()
    model.select.mockImplementation(async ({ modelId }) => {
      state.update({
        ...state.source.getState(),
        models: { selectedModelId: modelId, items: [first, second] },
      })
      return 'selected'
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      model,
    })
    const onChange = vi.fn()
    runtime.client.models.subscribe(onChange)
    const release = runtime.attach()

    expect(runtime.client.models.getSnapshot()).toEqual({
      selectedModelId: 'model-1',
      items: [first, second],
    })
    expect(Object.isFrozen(runtime.client.models.getSnapshot())).toBe(true)
    expect(Object.isFrozen(runtime.client.models.getSnapshot().items[0]?.source)).toBe(true)
    await expect(runtime.client.models.select({ modelId: 'missing' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })
    await expect(runtime.client.models.select({ modelId: 'model-2' }))
      .resolves.toMatchObject({ ok: true, value: { id: 'model-2' } })
    expect(model.select).toHaveBeenCalledWith({ modelId: 'model-2' })
    expect(onChange).toHaveBeenCalledOnce()

    for (const invalidRequest of [
      null,
      undefined,
      'model-1',
      [],
      {},
      { modelId: 42 },
      { modelId: ' ' },
    ]) {
      await expect(runtime.client.models.select(
        invalidRequest as unknown as Parameters<typeof runtime.client.models.select>[0],
      )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
    expect(model.select).toHaveBeenCalledOnce()

    state.update({ ...state.source.getState(), reconnectAttempt: 2 })
    expect(onChange).toHaveBeenCalledOnce()
    release()
  })

  it('republishes a source kind change and omits kinds outside contract v1', () => {
    const keyed: LegacyModelState = {
      id: 'model-1',
      name: 'Grok',
      source: { id: 'xai', name: 'xAI', kind: 'api' },
    }
    const withKind = (kind: unknown): LegacyFrontendState => ({
      ...emptyState('connected'),
      models: {
        selectedModelId: null,
        items: [{ ...keyed, source: { ...keyed.source, kind } as LegacyModelState['source'] }],
      },
    })
    const state = stateSource(withKind('api'))
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      model: modelControl(),
    })
    const onChange = vi.fn()
    runtime.client.models.subscribe(onChange)
    const release = runtime.attach()

    expect(runtime.client.models.getSnapshot().items[0]?.source)
      .toEqual({ id: 'xai', name: 'xAI', kind: 'api' })

    state.update(withKind('subscription'))
    expect(onChange).toHaveBeenCalledOnce()
    expect(runtime.client.models.getSnapshot().items[0]?.source.kind).toBe('subscription')

    state.update(withKind('relay'))
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(runtime.client.models.getSnapshot().items[0]?.source)
      .toEqual({ id: 'xai', name: 'xAI' })
    expect(runtime.client.models.getSnapshot().items[0]?.source).not.toHaveProperty('kind')
    release()
  })

  it('normalizes superseded, unavailable and removed model selections', async () => {
    const target: LegacyModelState = {
      id: 'model-1',
      name: 'Model One',
      source: { id: 'source-1', name: 'Source One' },
    }
    const state = stateSource({
      ...emptyState('connected'),
      models: { selectedModelId: null, items: [target] },
    })
    const model = modelControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      model,
    })

    model.select.mockResolvedValueOnce('superseded')
    await expect(runtime.client.models.select({ modelId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    model.select.mockResolvedValueOnce('unavailable')
    await expect(runtime.client.models.select({ modelId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
    model.select.mockImplementationOnce(async () => {
      state.update({
        ...state.source.getState(),
        models: { selectedModelId: null, items: [] },
      })
      return 'selected'
    })
    await expect(runtime.client.models.select({ modelId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
  })

  it('does not report an already projected model as saved before the control confirms it', async () => {
    const target: LegacyModelState = {
      id: 'model-1',
      name: 'Model One',
      source: { id: 'source-1', name: 'Source One' },
    }
    const state = stateSource({
      ...emptyState('connected'),
      models: { selectedModelId: target.id, items: [target] },
    })
    const model = modelControl()
    model.select.mockResolvedValue('unavailable')
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      model,
    })

    await expect(runtime.client.models.select({ modelId: target.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
    expect(model.select).toHaveBeenCalledExactlyOnceWith({ modelId: target.id })
  })

  it('copies the model identifier before awaiting selection', async () => {
    const first: LegacyModelState = {
      id: 'model-1',
      name: 'Model One',
      source: { id: 'source-1', name: 'Source One' },
    }
    const second: LegacyModelState = {
      id: 'model-2',
      name: 'Model Two',
      source: { id: 'source-2', name: 'Source Two' },
    }
    const state = stateSource({
      ...emptyState('connected'),
      models: { selectedModelId: null, items: [first, second] },
    })
    const pending = deferred<'selected' | 'superseded' | 'unavailable'>()
    const model = modelControl()
    model.select.mockImplementationOnce(() => pending.promise)
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      model,
    })
    const request = { modelId: first.id }

    const selection = runtime.client.models.select(request)
    request.modelId = second.id
    state.update({
      ...state.source.getState(),
      models: { selectedModelId: first.id, items: [first, second] },
    })
    pending.resolve('selected')

    await expect(selection).resolves.toMatchObject({
      ok: true,
      value: { id: first.id },
    })
    expect(model.select).toHaveBeenCalledExactlyOnceWith({ modelId: first.id })
  })

  it('publishes a narrow active conversation and stops only its explicit session', async () => {
    const inProgress: LegacyMessageState = {
      id: 'assistant-1',
      role: 'assistant',
      text: 'Working',
      createdAt: 20,
      status: 'in_progress',
    }
    const settledError: LegacyMessageState = {
      id: 'assistant-2',
      role: 'assistant',
      text: '',
      createdAt: null,
      status: 'settled',
      error: { message: 'Display-only failure' },
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'session-1',
      conversation: {
        sessionId: 'session-1',
        items: [inProgress, settledError],
        activity: 'in_progress',
      },
    })
    const conversation = conversationControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation,
    })
    const onChange = vi.fn()
    runtime.client.conversation.subscribe(onChange)
    const release = runtime.attach()

    const initialConversationSnapshot = runtime.client.conversation.getSnapshot()
    expect(initialConversationSnapshot).toEqual({
      sessionId: 'session-1',
      items: [{
        id: 'assistant-1',
        role: 'assistant',
        text: 'Working',
        createdAt: 20,
        status: 'in_progress',
      }, {
        id: 'assistant-2',
        role: 'assistant',
        text: '',
        createdAt: null,
        status: 'settled',
        error: { message: 'Display-only failure' },
      }],
      activity: 'in_progress',
    })
    await expect(runtime.client.conversation.stop({ sessionId: 'session-1' }))
      .resolves.toEqual({ ok: true, value: undefined })
    expect(conversation.stop).toHaveBeenCalledWith({ sessionId: 'session-1' })

    for (const invalidRequest of [
      null,
      undefined,
      'session-1',
      [],
      {},
      { sessionId: 42 },
      { sessionId: ' ' },
    ]) {
      await expect(runtime.client.conversation.stop(
        invalidRequest as unknown as Parameters<typeof runtime.client.conversation.stop>[0],
      )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
    expect(conversation.stop).toHaveBeenCalledOnce()

    let sessionIdReads = 0
    const unstableRequest = Object.defineProperty({}, 'sessionId', {
      get() {
        sessionIdReads += 1
        return sessionIdReads === 1 ? 'session-1' : 'other'
      },
    })
    await expect(runtime.client.conversation.stop(
      unstableRequest as unknown as Parameters<typeof runtime.client.conversation.stop>[0],
    )).resolves.toEqual({ ok: true, value: undefined })
    expect(sessionIdReads).toBe(1)
    expect(conversation.stop).toHaveBeenLastCalledWith({ sessionId: 'session-1' })

    state.update({ ...state.source.getState(), reconnectAttempt: 1 })
    expect(onChange).not.toHaveBeenCalled()
    state.update({
      ...state.source.getState(),
      conversation: {
        sessionId: 'session-1',
        items: [{ ...inProgress, text: 'Working more' }, settledError],
        activity: 'in_progress',
      },
    })
    expect(onChange).toHaveBeenCalledOnce()
    const streamedConversationSnapshot = runtime.client.conversation.getSnapshot()
    expect(streamedConversationSnapshot.items[0]).not.toBe(initialConversationSnapshot.items[0])
    expect(streamedConversationSnapshot.items[1]).toBe(initialConversationSnapshot.items[1])
    release()
  })

  it('suppresses lingering message state when no public conversation is active', async () => {
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'internal-session',
      conversation: {
        sessionId: null,
        items: [{
          id: 'internal-message',
          role: 'assistant',
          text: 'Must not cross the public boundary',
          createdAt: 20,
          status: 'in_progress',
        }],
        activity: 'in_progress',
      },
    })
    const control = conversationControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: control,
    })

    expect(runtime.client.conversation.getSnapshot()).toEqual({
      sessionId: null,
      items: [],
      activity: 'idle',
    })
    await expect(runtime.client.conversation.stop({ sessionId: 'internal-session' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })
    expect(control.stop).not.toHaveBeenCalled()
  })

  it('normalizes conversation stop no-op, race and unavailable outcomes', async () => {
    const idleState = stateSource({
      ...emptyState('connected'),
      conversation: { sessionId: 'session-1', items: [], activity: 'idle' },
    })
    const control = conversationControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: idleState.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: control,
    })

    await expect(runtime.client.conversation.stop({ sessionId: 'other' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })
    await expect(runtime.client.conversation.stop({ sessionId: 'session-1' }))
      .resolves.toEqual({ ok: true, value: undefined })
    expect(control.stop).not.toHaveBeenCalled()

    idleState.update({
      ...idleState.source.getState(),
      conversation: { sessionId: 'session-1', items: [], activity: 'in_progress' },
    })
    control.stop.mockResolvedValueOnce('not_active')
    await expect(runtime.client.conversation.stop({ sessionId: 'session-1' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    control.stop.mockResolvedValueOnce('unavailable')
    await expect(runtime.client.conversation.stop({ sessionId: 'session-1' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'unavailable' } })
    control.stop.mockRejectedValueOnce(new Error('stop bridge failed'))
    await expect(runtime.client.conversation.stop({ sessionId: 'session-1' }))
      .resolves.toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'The conversation could not be stopped.',
        },
      })
  })

  it('prepares a route-neutral draft through the internal session owner', async () => {
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'hidden-internal-session',
    })
    const session = sessionControl()
    session.beginDraft.mockImplementationOnce(async () => {
      state.update({ ...state.source.getState(), currentSessionId: null })
      return 'started'
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session,
      conversation: conversationControl(),
    })

    await expect(runtime.client.sessions.beginDraft())
      .resolves.toEqual({ ok: true, value: undefined })
    expect(session.beginDraft).toHaveBeenCalledOnce()
  })

  it('does not infer draft success when the internal active session remains selected', async () => {
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'hidden-internal-session',
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
    })

    await expect(runtime.client.sessions.beginDraft())
      .resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('validates and admits a public plain-text message without exposing internal inputs', async () => {
    const publicSession: LegacySessionState = {
      id: 'session-1',
      title: 'Public session',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount: 0,
      archived: false,
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'session-1',
      sessions: [publicSession],
      conversation: { sessionId: 'session-1', items: [], activity: 'idle' },
    })
    const control = conversationControl()
    control.send.mockResolvedValueOnce({
      status: 'admitted',
      receipt: { sessionId: 'session-1', messageId: 'message-opaque' },
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: control,
    })

    await expect(runtime.client.conversation.send({
      target: { kind: 'session', sessionId: 'session-1' },
      text: '  exact text  ',
    })).resolves.toEqual({
      ok: true,
      value: { sessionId: 'session-1', messageId: 'message-opaque' },
    })
    expect(control.send).toHaveBeenCalledExactlyOnceWith({
      target: { kind: 'session', sessionId: 'session-1' },
      text: '  exact text  ',
    })

    await expect(runtime.client.conversation.send({
      target: { kind: 'new' },
      text: '   ',
    })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    const unreadableRequest = Object.defineProperty({}, 'text', {
      get: () => {
        throw new Error('private getter failure')
      },
    })
    await expect(runtime.client.conversation.send(
      unreadableRequest as unknown as Parameters<
        typeof runtime.client.conversation.send
      >[0],
    )).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    expect(control.send).toHaveBeenCalledOnce()
  })

  it('rejects stale or busy session targets before the command owner is invoked', async () => {
    const publicSession: LegacySessionState = {
      id: 'session-1',
      title: 'Public session',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount: 1,
      archived: false,
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: 'session-1',
      sessions: [publicSession],
      conversation: { sessionId: 'session-1', items: [], activity: 'in_progress' },
    })
    const control = conversationControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: control,
    })

    await expect(runtime.client.conversation.send({
      target: { kind: 'session', sessionId: 'missing' },
      text: 'Hello',
    })).resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })
    await expect(runtime.client.conversation.send({
      target: { kind: 'session', sessionId: 'session-1' },
      text: 'Hello',
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', retryable: true },
    })
    expect(control.send).not.toHaveBeenCalled()
  })

  it('publishes earlier messages and settled history before loadEarlier resolves', async () => {
    const publicSession: LegacySessionState = {
      id: 'session-1',
      title: 'Long conversation',
      createdAt: 1,
      lastActivityAt: 2,
      messageCount: 2,
      archived: false,
    }
    const currentMessage: LegacyMessageState = {
      id: 'message-2',
      role: 'assistant',
      text: 'current page',
      createdAt: 2,
      status: 'settled',
    }
    const earlierMessage: LegacyMessageState = {
      id: 'message-1',
      role: 'user',
      text: 'earlier page',
      createdAt: 1,
      status: 'settled',
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: publicSession.id,
      sessions: [publicSession],
      conversation: {
        sessionId: publicSession.id,
        items: [currentMessage],
        activity: 'idle',
      },
      conversationHistory: {
        sessionId: publicSession.id,
        hasEarlier: true,
        loadingEarlier: false,
      },
    })
    const page = deferred<void>()
    const history = conversationHistoryControl()
    history.loadEarlier.mockImplementationOnce(async () => {
      state.update({
        ...state.source.getState(),
        conversationHistory: {
          sessionId: publicSession.id,
          hasEarlier: true,
          loadingEarlier: true,
        },
      })
      await page.promise
      state.update({
        ...state.source.getState(),
        conversation: {
          sessionId: publicSession.id,
          items: [earlierMessage, currentMessage],
          activity: 'idle',
        },
        conversationHistory: {
          sessionId: publicSession.id,
          hasEarlier: false,
          loadingEarlier: false,
        },
      })
      return 'loaded'
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      conversationHistory: history,
    })
    const capability = runtime.client.capabilities.conversationHistoryV1!
    const historyChanges = vi.fn()
    const conversationChanges = vi.fn()
    capability.subscribe(historyChanges)
    runtime.client.conversation.subscribe(conversationChanges)
    const release = runtime.attach()

    const loading = capability.loadEarlier({ sessionId: publicSession.id })
    expect(capability.getSnapshot()).toEqual({
      sessionId: publicSession.id,
      hasEarlier: true,
      loadingEarlier: true,
    })
    page.resolve()
    await expect(loading).resolves.toEqual({ ok: true, value: undefined })
    expect(runtime.client.conversation.getSnapshot().items.map((message) => message.id))
      .toEqual(['message-1', 'message-2'])
    expect(capability.getSnapshot()).toEqual({
      sessionId: publicSession.id,
      hasEarlier: false,
      loadingEarlier: false,
    })
    expect(historyChanges).toHaveBeenCalled()
    expect(conversationChanges).toHaveBeenCalled()
    release()
  })

  it('keeps conversation-history-v1 optional and normalizes invalid or stale loads', async () => {
    const publicSession: LegacySessionState = {
      id: 'session-1',
      title: 'Conversation',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount: 1,
      archived: false,
    }
    const state = stateSource({
      ...emptyState('connected'),
      currentSessionId: publicSession.id,
      sessions: [publicSession],
      conversation: { sessionId: publicSession.id, items: [], activity: 'idle' },
      conversationHistory: {
        sessionId: publicSession.id,
        hasEarlier: true,
        loadingEarlier: false,
      },
    })
    const history = conversationHistoryControl()
    const runtime = createLegacyHbsFrontendRuntime({
      state: state.source,
      connection: { reconnect: vi.fn() },
      host: {},
      workspace: workspaceControl(),
      session: sessionControl(),
      conversation: conversationControl(),
      conversationHistory: history,
    })
    const capability = runtime.client.capabilities.conversationHistoryV1!

    await expect((capability.loadEarlier as (input: unknown) => unknown)(null))
      .resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    await expect(capability.loadEarlier({ sessionId: 'missing' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_found' } })
    state.update({
      ...state.source.getState(),
      conversation: { sessionId: null, items: [], activity: 'idle' },
      conversationHistory: {
        sessionId: null,
        hasEarlier: false,
        loadingEarlier: false,
      },
    })
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })
    expect(history.loadEarlier).not.toHaveBeenCalled()

    state.update({
      ...state.source.getState(),
      conversation: { sessionId: publicSession.id, items: [], activity: 'idle' },
      conversationHistory: {
        sessionId: publicSession.id,
        hasEarlier: false,
        loadingEarlier: false,
      },
    })
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toEqual({ ok: true, value: undefined })
    expect(history.loadEarlier).not.toHaveBeenCalled()

    state.update({
      ...state.source.getState(),
      conversationHistory: {
        sessionId: publicSession.id,
        hasEarlier: true,
        loadingEarlier: false,
      },
    })
    history.loadEarlier.mockResolvedValueOnce('already_loading')
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'not_ready' } })
    history.loadEarlier.mockResolvedValueOnce('busy')
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toMatchObject({
        ok: false,
        error: {
          code: 'not_ready',
          message: 'Conversation history is changing. Try again shortly.',
          retryable: true,
        },
      })
    history.loadEarlier.mockResolvedValueOnce('superseded')
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    history.loadEarlier.mockResolvedValueOnce('unavailable')
    await expect(capability.loadEarlier({ sessionId: publicSession.id }))
      .resolves.toMatchObject({
        ok: false,
        error: {
          code: 'unavailable',
          message: 'Earlier conversation messages could not be loaded.',
          retryable: true,
        },
      })
  })
})
