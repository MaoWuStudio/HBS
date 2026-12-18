// SPDX-License-Identifier: MPL-2.0
import {
  StrictMode,
  act,
  useLayoutEffect,
  type PropsWithChildren,
  type ReactElement,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HbsFrontendProvider,
  useHbsApprovalActionsV1,
  useHbsApprovalsV1,
  useHbsFrontendClient,
  useHbsWorkspaceRegistrationActionsV1,
  type HbsFrontendClient,
  type HbsWorkspaceRegistrationCapabilityV1,
} from '@hongbaoshu/frontend-api/experimental'
import type { RendererChatStopResult } from '@shared/chat/chatTurnCommand'
import type { ChatMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type {
  HbsToolApprovalRequestedEvent,
  HbsToolApprovalResolvedEvent,
  RespondHbsToolApprovalInput,
  RespondHbsToolApprovalResult,
} from '@shared/permissions/toolApprovals'
import type { ClarificationRequest } from '@shared/tools/clarification'
import { isKnownAgentTaskSession } from '@/features/agent/useAgentTasks'
import { stopSessionConversation } from '@/features/chat/history/sessionConversationCommands'
import { pendingClarificationKey } from '@/features/chat/turn-control/pendingClarificationQueue'
import { supportsConversationDecisions } from '@/features/sessions/sessionVisibility'
import { PrototypeApprovalFallback } from '@/frontends/default/chat/PrototypeInterruptions'
import { MinimalApprovalPanel } from '@/frontends/minimal/MinimalApprovalPanel'
import {
  MinimalFrontendRoot,
  MinimalLoadEarlierButton,
} from '@/frontends/minimal/MinimalFrontendRoot'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { DefaultHbsFrontendRuntime } from './DefaultHbsFrontendRuntime'
import {
  createLegacyApprovalController,
  type LegacyApprovalController,
  type LegacyApprovalHostPort,
} from './legacyApprovalController'
import {
  createLegacyHbsFrontendRuntime,
  type LegacyFrontendState,
  type LegacyHbsFrontendRuntime,
} from './legacyFrontendClient'
import {
  SessionConversationRuntimeProvider,
  useSessionConversationInterruptions,
} from './SessionConversationRuntime'

vi.mock('@/hooks/useWorkbenchBridge', () => ({
  useWorkbenchBridge: vi.fn(),
}))

vi.mock('@/i18n/I18nProvider', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

interface MountedRoot {
  readonly container: HTMLDivElement
  readonly root: Root
}

const mountedRoots = new Set<MountedRoot>()

async function unmountAll() {
  for (const mounted of [...mountedRoots]) {
    await act(async () => mounted.root.unmount())
    mounted.container.remove()
    mountedRoots.delete(mounted)
  }
  document.body.replaceChildren()
}

function fullAccessApproval(
  sessionId: string,
  requestId: string,
): HbsToolApprovalRequestedEvent {
  return Object.freeze({
    schemaVersion: 2,
    requestId,
    sessionId,
    turnId: `turn-${sessionId}`,
    principalKind: 'root-agent',
    principalId: 'root-agent:main',
    toolName: 'run_command',
    requestKind: 'full_access',
    command: `Write-Output ${requestId}`,
    canonicalWorkdir: String.raw`D:\workspace`,
    workdirOutsideWorkspace: false,
    justification: `Approve ${requestId}`,
    activeProfileId: ':workspace',
    requestedProfileId: ':danger-full-access',
    expiresAt: '2099-01-01T00:00:00.000Z',
  })
}

describe('approval-v1 vertical frontend integration', () => {
  type ApprovalConsumer = () => ReactElement | null

  function approvalRuntimeHarness() {
    const requestedListeners = new Set<(event: HbsToolApprovalRequestedEvent) => void>()
    const resolvedListeners = new Set<(event: HbsToolApprovalResolvedEvent) => void>()
    const respond = vi.fn(async (
      _input: RespondHbsToolApprovalInput,
    ): Promise<RespondHbsToolApprovalResult> => ({ ok: true, status: 'accepted' }))
    const host: LegacyApprovalHostPort = {
      onHbsToolApprovalRequested(listener) {
        requestedListeners.add(listener)
        return () => requestedListeners.delete(listener)
      },
      onHbsToolApprovalResolved(listener) {
        resolvedListeners.add(listener)
        return () => resolvedListeners.delete(listener)
      },
      respondHbsToolApproval: respond,
    }
    const makeState = (currentSessionId: string): LegacyFrontendState => Object.freeze({
      connectionStatus: 'connected',
      reconnectAttempt: 0,
      currentSessionId,
      sessions: Object.freeze(['session-a', 'session-b'].map((id) => Object.freeze({
        id,
        title: `Conversation ${id}`,
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 0,
        archived: false,
      }))),
      conversation: Object.freeze({ sessionId: currentSessionId, items: Object.freeze([]), activity: 'idle' }),
      currentWorkspace: null,
      workspaces: Object.freeze([]),
    })

    let state = makeState('session-a')
    const stateListeners = new Set<() => void>()
    let nextOpaqueId = 0
    const approval = createLegacyApprovalController({
      host,
      getActivePublicSessionId: () => {
        const id = state.currentSessionId
        return id && state.sessions.some((candidate) => candidate.id === id) ? id : null
      },
      translator: (key) => key,
      createOpaqueId: () => `approval-public-${++nextOpaqueId}`,
    })
    const runtime = createLegacyHbsFrontendRuntime({
      state: {
        getState: () => state,
        subscribe(listener) {
          stateListeners.add(listener)
          return () => stateListeners.delete(listener)
        },
      },
      connection: { reconnect: () => undefined },
      host,
      workspace: {
        resolveAvailable: async (workspace) => workspace,
        activate: async ({ workspace }) => ({ committed: true, workspace }),
      },
      session: {
        beginDraft: async () => 'started',
        activate: async () => 'activated',
      },
      conversation: {
        send: async () => ({ status: 'admitted', receipt: { sessionId: 'session-a', messageId: 'message-a' } }),
        stop: async () => 'stopped',
      },
      approval,
    })

    return {
      runtime,
      emitRequested(event: HbsToolApprovalRequestedEvent) {
        for (const listener of requestedListeners) listener(event)
      },
      setActiveSession(sessionId: string) {
        state = makeState(sessionId)
        for (const listener of stateListeners) listener()
      },
    }
  }

  function RuntimeProvider({
    children,
    runtime,
  }: PropsWithChildren<Readonly<{ runtime: LegacyHbsFrontendRuntime }>>) {
    useLayoutEffect(() => runtime.attach(), [runtime])
    return <HbsFrontendProvider client={runtime.client}>{children}</HbsFrontendProvider>
  }

  function MinimalApprovalConsumer() {
    const approvals = useHbsApprovalsV1()
    const actions = useHbsApprovalActionsV1()
    return approvals?.current && actions ? (
      <MinimalApprovalPanel key={approvals.current.id} actions={actions} approval={approvals.current} />
    ) : null
  }

  function DefaultApprovalConsumer() {
    return <PrototypeApprovalFallback visibleSessionIds={[]} />
  }

  const consumers: readonly Readonly<{ name: string; Consumer: ApprovalConsumer }>[] = [
    { name: 'default source approval UI', Consumer: DefaultApprovalConsumer },
    { name: 'minimal approval UI', Consumer: MinimalApprovalConsumer },
  ]

  afterEach(unmountAll)

  it.each(consumers)('$name follows the active public session without losing either pending queue', async ({ Consumer }) => {
    const input = approvalRuntimeHarness()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mountedRoots.add({ container, root })

    await act(async () => {
      root.render(
        <StrictMode>
          <RuntimeProvider runtime={input.runtime}>
            <Consumer />
          </RuntimeProvider>
        </StrictMode>,
      )
    })

    await act(async () => {
      input.emitRequested(fullAccessApproval('session-a', 'request-session-a'))
      input.emitRequested(fullAccessApproval('session-b', 'request-session-b'))
    })
    await act(async () => { await vi.dynamicImportSettled() })
    expect(document.body.textContent).toContain('Write-Output request-session-a')
    expect(document.body.textContent).not.toContain('Write-Output request-session-b')

    await act(async () => input.setActiveSession('session-b'))
    expect(document.body.textContent).not.toContain('Write-Output request-session-a')
    expect(document.body.textContent).toContain('Write-Output request-session-b')

    await act(async () => input.setActiveSession('session-a'))
    expect(document.body.textContent).toContain('Write-Output request-session-a')
    expect(document.body.textContent).not.toContain('Write-Output request-session-b')
  })
})

describe('conversation history production frontend integration', () => {
  function message(index: number): ChatMessage {
    return {
      id: `message-${index}`,
      role: index % 2 === 0 ? 'assistant' : 'user',
      content: `message body ${index}`,
      timestamp: index,
      historySequence: index,
      isComplete: true,
    }
  }

  function configureLongConversation(loadMessagePage: ReturnType<typeof vi.fn>) {
    const session: SessionInfo = {
      id: 'session-long',
      title: 'Long conversation',
      createdAt: 1,
      updatedAt: 128,
      lastMessageAt: 128,
      messageCount: 128,
    }
    const currentWindow = Array.from({ length: 64 }, (_, offset) => message(offset + 65))
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { loadMessagePage } as unknown as Window['workbench'],
    })
    useWorkbenchStore.setState({
      ...initialState,
      connectionStatus: 'connected',
      currentSessionId: session.id,
      sessions: [session],
      messages: currentWindow,
      messagesBySession: { [session.id]: currentWindow },
      messageHistoryBySession: {
        [session.id]: {
          hasMore: true,
          loading: false,
          oldestMessageId: currentWindow[0]!.id,
          historyRevision: 1,
          firstHistorySequence: 65,
          lastHistorySequence: 128,
        },
      },
    })
    return { currentWindow, session }
  }

  async function mountMinimalFrontend() {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        <DefaultHbsFrontendRuntime>
          <MinimalFrontendRoot />
        </DefaultHbsFrontendRuntime>,
      )
    })
    const mounted = { container, root }
    mountedRoots.add(mounted)
    return mounted
  }

  function loadEarlierButton(container: HTMLElement): HTMLButtonElement {
    const button = [...container.querySelectorAll('button')].find((candidate) => (
      candidate.textContent?.includes('Load earlier messages')
    ))
    if (!button) throw new Error('Missing Load earlier messages button.')
    return button
  }

  afterEach(async () => {
    await unmountAll()
    useWorkbenchStore.setState(initialState)
    Reflect.deleteProperty(window, 'workbench')
    vi.restoreAllMocks()
  })

  it('loads and prepends an earlier authoritative page through the public capability', async () => {
    let resolvePage!: (value: unknown) => void
    const page = new Promise((resolve) => { resolvePage = resolve })
    const loadMessagePage = vi.fn(() => page)
    const { session } = configureLongConversation(loadMessagePage)
    const mounted = await mountMinimalFrontend()
    const button = loadEarlierButton(mounted.container)

    await act(async () => {
      button.click()
      await Promise.resolve()
    })
    expect(button.getAttribute('aria-busy')).toBe('true')
    await act(async () => button.click())
    expect(loadMessagePage).toHaveBeenCalledOnce()

    await act(async () => {
      resolvePage({
        messages: Array.from({ length: 64 }, (_, offset) => message(offset + 1)),
        hasMore: false,
        historyRevision: 1,
        firstHistorySequence: 1,
        lastHistorySequence: 64,
      })
      await page
    })
    await vi.waitFor(() => {
      expect(mounted.container.textContent).toContain('message body 1')
      expect(mounted.container.textContent).toContain('message body 128')
      expect(mounted.container.textContent).not.toContain('Load earlier messages')
    })
    expect(useWorkbenchStore.getState().messages).toHaveLength(128)
    expect(useWorkbenchStore.getState().messages[0]?.id).toBe('message-1')
    expect(loadMessagePage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: session.id,
      beforeMessageId: 'message-65',
    }))
  })

  it('keeps the current window and reports a safe retryable error when Main read fails', async () => {
    const loadMessagePage = vi.fn(async () => {
      throw new Error(String.raw`failed at C:\private\history.sqlite`)
    })
    const { currentWindow } = configureLongConversation(loadMessagePage)
    const mounted = await mountMinimalFrontend()

    await act(async () => {
      loadEarlierButton(mounted.container).click()
    })
    await vi.waitFor(() => {
      expect(mounted.container.textContent).toContain('Earlier conversation messages could not be loaded.')
    })
    expect(mounted.container.textContent).not.toContain('history.sqlite')
    expect(useWorkbenchStore.getState().messages).toEqual(currentWindow)
    expect(loadEarlierButton(mounted.container).disabled).toBe(false)
  })

  it('does not carry a minimal history request or its late error into another session', async () => {
    let resolvePage!: (value: { ok: false; error: { code: 'unavailable'; message: string; retryable: true } }) => void
    const page = new Promise<{ ok: false; error: { code: 'unavailable'; message: string; retryable: true } }>((resolve) => {
      resolvePage = resolve
    })
    const loadEarlier = vi.fn(() => page)
    const reportError = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mountedRoots.add({ container, root })

    await act(async () => {
      root.render(
        <MinimalLoadEarlierButton
          key="session-a"
          actions={{ loadEarlier }}
          loadingEarlier={false}
          reportError={reportError}
          sessionId="session-a"
        />,
      )
    })
    const sessionAButton = container.querySelector<HTMLButtonElement>('button')!
    await act(async () => {
      sessionAButton.click()
      await Promise.resolve()
    })
    expect(sessionAButton.disabled).toBe(true)
    reportError.mockClear()

    await act(async () => {
      root.render(
        <MinimalLoadEarlierButton
          key="session-b"
          actions={{ loadEarlier }}
          loadingEarlier={false}
          reportError={reportError}
          sessionId="session-b"
        />,
      )
    })
    expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(false)

    await act(async () => {
      resolvePage({
        ok: false,
        error: { code: 'unavailable', message: 'Session A failed late.', retryable: true },
      })
      await page
      await Promise.resolve()
    })
    expect(reportError).not.toHaveBeenCalled()
    expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(false)
  })
})

describe('workspace registration production frontend integration', () => {
  type WorkspaceRegistrationAction = Pick<HbsWorkspaceRegistrationCapabilityV1, 'pickAndRegister'>

  interface RegistrationDriver {
    readonly actions: WorkspaceRegistrationAction
    readonly getSnapshot: HbsFrontendClient['workspaces']['getSnapshot']
    readonly subscribe: HbsFrontendClient['workspaces']['subscribe']
  }

  function WorkspaceRegistrationProbe({
    onReady,
  }: Readonly<{ onReady: (driver: RegistrationDriver) => void }>): ReactElement | null {
    const client = useHbsFrontendClient()
    const actions = useHbsWorkspaceRegistrationActionsV1()
    useLayoutEffect(() => {
      if (!actions) return
      onReady(Object.freeze({
        actions,
        getSnapshot: client.workspaces.getSnapshot,
        subscribe: client.workspaces.subscribe,
      }))
    }, [actions, client, onReady])
    return null
  }

  afterEach(async () => {
    await unmountAll()
    useWorkbenchStore.setState(initialState)
    Reflect.deleteProperty(window, 'workbench')
    vi.restoreAllMocks()
  })

  it('publishes the required workspace snapshot before resolving without activating it', async () => {
    const activeWorkspace: Workspace = {
      id: 'workspace-active',
      name: 'Active workspace',
      path: String.raw`D:\Active`,
      branch: 'main',
      kind: 'main',
      workspaceAvailability: 'available',
      isGitRepo: true,
    }
    const selectedWorkspace = {
      id: 'workspace-registered',
      name: ' Registered workspace ',
      path: String.raw` D:\Registered `,
      branch: ' main ',
      kind: 'main' as const,
      isGitRepo: false,
    }
    const selectAndRegisterWorkspace = vi.fn(async () => selectedWorkspace)
    const activateWorkspace = vi.fn()
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: { selectAndRegisterWorkspace, activateWorkspace } as unknown as Window['workbench'],
    })
    useWorkbenchStore.setState({
      ...initialState,
      connectionStatus: 'connected',
      currentWorkspace: activeWorkspace,
      workspaces: [activeWorkspace],
    })

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mountedRoots.add({ container, root })
    let registration: RegistrationDriver | null = null
    await act(async () => {
      root.render(
        <DefaultHbsFrontendRuntime>
          <MinimalFrontendRoot />
          <WorkspaceRegistrationProbe onReady={(driver) => { registration = driver }} />
        </DefaultHbsFrontendRuntime>,
      )
    })
    if (!registration) throw new Error('The production runtime did not expose workspace registration.')
    const driver = registration as RegistrationDriver

    const publicationOrder: string[] = []
    const releaseStoreSub = useWorkbenchStore.subscribe((state) => {
      if (state.workspaces.some((workspace) => workspace.id === selectedWorkspace.id)) publicationOrder.push('store')
    })
    const releasePublicSub = driver.subscribe(() => {
      if (driver.getSnapshot().items.some((workspace) => workspace.id === selectedWorkspace.id)) publicationOrder.push('public')
    })

    let result: Awaited<ReturnType<WorkspaceRegistrationAction['pickAndRegister']>> | undefined
    await act(async () => {
      result = await driver.actions.pickAndRegister()
      publicationOrder.push(
        driver.getSnapshot().items.some((workspace) => workspace.id === selectedWorkspace.id)
          ? 'resolved-with-snapshot'
          : 'resolved-without-snapshot',
      )
    })
    releasePublicSub()
    releaseStoreSub()

    expect(selectAndRegisterWorkspace).toHaveBeenCalledExactlyOnceWith()
    expect(result).toEqual({
      ok: true,
      value: {
        status: 'registered',
        workspace: {
          id: selectedWorkspace.id,
          name: 'Registered workspace',
          path: String.raw`D:\Registered`,
          kind: 'main',
          availability: 'available',
        },
      },
    })
    expect(publicationOrder).toContain('store')
    expect(publicationOrder).toContain('public')
    expect(publicationOrder).not.toContain('resolved-without-snapshot')
    expect(publicationOrder.indexOf('store')).toBeLessThan(publicationOrder.indexOf('resolved-with-snapshot'))
    expect(publicationOrder.indexOf('public')).toBeLessThan(publicationOrder.indexOf('resolved-with-snapshot'))

    const publicSnapshot = driver.getSnapshot()
    expect(publicSnapshot.activeWorkspaceId).toBe(activeWorkspace.id)
    expect(publicSnapshot.items.map((workspace) => workspace.id)).toEqual([activeWorkspace.id, selectedWorkspace.id])
    expect(useWorkbenchStore.getState().currentWorkspace?.id).toBe(activeWorkspace.id)
    expect(activateWorkspace).not.toHaveBeenCalled()
    const findWorkspaceBtn = (name: string) => {
      const btn = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(name))
      if (!btn) throw new Error(`Missing workspace button: ${name}`)
      return btn
    }
    expect(findWorkspaceBtn(activeWorkspace.name).getAttribute('aria-current')).toBe('true')
    expect(findWorkspaceBtn('Registered workspace').getAttribute('aria-current')).toBeNull()
  })
})

describe('session-scoped workbench interruptions', () => {
  let root: Root
  let container: HTMLDivElement
  let controller: LegacyApprovalController
  let release: () => void
  const requested = new Set<(event: HbsToolApprovalRequestedEvent) => void>()
  const resolved = new Set<(event: HbsToolApprovalResolvedEvent) => void>()
  const respondApproval = vi.fn()
  const respondQuestion = vi.fn()

  function question(sessionId: string): ClarificationRequest {
    return {
      id: 'same-provider-id',
      responseRequestId: `host-${sessionId}`,
      source: 'clarify',
      questions: [{
        key: 'q',
        title: sessionId,
        prompt: `Question ${sessionId}`,
        options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
        multiSelect: false,
        allowOther: true,
      }],
    }
  }

  function Surface({ sessionId }: { sessionId: string }) {
    const model = useSessionConversationInterruptions(sessionId)
    const current = model.approvals.current
    const clarification = model.clarifications.current
    return (
      <section data-session={sessionId}>
        <span data-approval>{current ? `${current.sessionId}:${current.phase}` : 'none'}</span>
        {current && (
          <button
            onClick={() => {
              void model.approvalActions!.choose({
                approvalId: current.id,
                choiceId: current.choices.find((choice) => choice.tone === 'danger')!.id,
              })
            }}
          >
            拒绝 {sessionId}
          </button>
        )}
        <span data-question>{clarification?.questions[0]?.prompt ?? 'none'}</span>
        {clarification && (
          <button
            onClick={() => {
              void model.clarificationActions.submit({
                clarificationId: clarification.id,
                answers: [{ questionId: 'q', optionIds: ['two'], customText: `answer ${sessionId}` }],
              })
            }}
          >
            回答 {sessionId}
          </button>
        )}
      </section>
    )
  }

  async function renderSurfaces(side = true) {
    await act(async () => root.render(
      <SessionConversationRuntimeProvider approval={controller}>
        <Surface sessionId="main" />
        {side && <Surface sessionId="side" />}
      </SessionConversationRuntimeProvider>,
    ))
  }

  beforeEach(() => {
    requested.clear()
    resolved.clear()
    respondApproval.mockReset().mockResolvedValue({ ok: true, status: 'accepted' })
    respondQuestion.mockReset().mockResolvedValue({ ok: true, status: 'submitted' })
    vi.stubGlobal('workbench', { respondClarificationRequest: respondQuestion })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 'main',
      sessions: ['main', 'side'].map((id) => ({
        id,
        title: id,
        createdAt: 1,
        updatedAt: 1,
        messageCount: 1,
        ...(id === 'side' ? { parentSessionId: 'main' } : {}),
      })),
    })
    controller = createLegacyApprovalController({
      host: {
        onHbsToolApprovalRequested: (listener) => { requested.add(listener); return () => requested.delete(listener) },
        onHbsToolApprovalResolved: (listener) => { resolved.add(listener); return () => resolved.delete(listener) },
        respondHbsToolApproval: respondApproval,
      },
      getActivePublicSessionId: () => useWorkbenchStore.getState().currentSessionId,
      isPublicSessionId: (id) => (
        isKnownAgentTaskSession(id)
        || useWorkbenchStore.getState().sessions.some((session) => session.id === id && supportsConversationDecisions(session))
      ),
      translator: (key) => key,
    })
    release = controller.attach()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    release()
    container.remove()
    useWorkbenchStore.setState(initialState)
    vi.unstubAllGlobals()
  })

  it('shows a previously queued side approval after mounting and responds without changing the main view or selection', async () => {
    await renderSurfaces(false)
    await act(async () => {
      for (const listener of requested) {
        listener(fullAccessApproval('main', 'approval-main'))
        listener(fullAccessApproval('side', 'approval-side'))
      }
    })
    expect(controller.capability.getSnapshot().current?.sessionId).toBe('main')
    await renderSurfaces(true)
    expect(container.querySelector('[data-session="side"] [data-approval]')?.textContent).toBe('side:awaiting')
    const mainView = controller.capability.getSnapshot().current!
    const sideCapability = controller.forSession('side')
    expect(await sideCapability.choose({ approvalId: mainView.id, choiceId: mainView.choices[0].id }))
      .toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(respondApproval).not.toHaveBeenCalled()
    await act(async () => container.querySelector<HTMLButtonElement>('[data-session="side"] button')!.click())
    expect(respondApproval).toHaveBeenCalledExactlyOnceWith({ requestId: 'approval-side', decision: 'reject' })
    expect(controller.capability.getSnapshot().current).toBe(mainView)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
    expect(container.querySelector('[data-session="side"] [data-approval]')?.textContent).toBe('side:applying')
    await act(async () => {
      for (const listener of resolved) {
        listener({ schemaVersion: 1, requestId: 'approval-side', sessionId: 'side', status: 'rejected', reasonCode: 'user_rejected' })
      }
    })
    expect(container.querySelector('[data-session="side"] [data-approval]')?.textContent).toBe('none')
    expect(container.querySelector('[data-session="main"] [data-approval]')?.textContent).toBe('main:awaiting')
    expect(requested.size).toBe(1)
  })

  it.each(['agent_task', 'secretary'] as const)(
    'handles %s decisions without making the session a public conversation',
    async (kind) => {
      useWorkbenchStore.setState((state) => ({
        sessions: state.sessions.map((session) => (session.id === 'side' ? { ...session, sessionKind: kind } : session)),
      }))
      useWorkbenchStore.getState().enqueuePendingUserQuestion('side', question('side'))
      await renderSurfaces()
      await act(async () => {
        for (const listener of requested) listener(fullAccessApproval('side', 'child-approval'))
      })
      expect(container.querySelector('[data-session="side"] [data-approval]')?.textContent).toBe('side:awaiting')
      expect(container.querySelector('[data-session="side"] [data-question]')?.textContent).toBe('Question side')
      expect(controller.capability.getSnapshot().current).toBeNull()
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('button')]
          .find((button) => button.textContent === '回答 side')!.click()
      })
      expect(respondQuestion).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'host-side' }))
      expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
    },
  )

  it('submits only the side question using its Host response identity even when provider-local ids match', async () => {
    useWorkbenchStore.getState().enqueuePendingUserQuestion('main', question('main'))
    useWorkbenchStore.getState().enqueuePendingUserQuestion('side', question('side'))
    await renderSurfaces()
    expect(container.querySelector('[data-session="main"] [data-question]')?.textContent).toBe('Question main')
    expect(container.querySelector('[data-session="side"] [data-question]')?.textContent).toBe('Question side')
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === '回答 side')!.click()
    })
    expect(respondQuestion).toHaveBeenCalledExactlyOnceWith({
      requestId: 'host-side',
      status: 'submitted',
      answers: { q: { optionIds: ['two'], otherText: 'answer side' } },
    })
    expect(useWorkbenchStore.getState().pendingUserQuestionQueue.entries[pendingClarificationKey('main', 'same-provider-id')]).toBeDefined()
    expect(useWorkbenchStore.getState().pendingUserQuestionQueue.entries[pendingClarificationKey('side', 'same-provider-id')]).toBeUndefined()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
    expect(container.querySelector('[data-session="side"] [data-question]')?.textContent).toBe('none')
  })

  it('waits for exact-side Host stop before settling only that conversation projection', async () => {
    let acknowledge!: (value: RendererChatStopResult) => void
    const stopChat = vi.fn(() => new Promise<RendererChatStopResult>((resolve) => { acknowledge = resolve }))
    vi.stubGlobal('workbench', { stopChat })
    const main = { id: 'main-answer', role: 'assistant' as const, content: 'main running', isComplete: false, timestamp: 1 }
    const side = { id: 'side-answer', role: 'assistant' as const, content: 'side running', isComplete: false, timestamp: 1 }
    useWorkbenchStore.setState({ messages: [main], messagesBySession: { main: [main], side: [side] } })

    const stopping = stopSessionConversation({ sessionId: 'side' })
    expect(stopChat).toHaveBeenCalledExactlyOnceWith('side')
    expect(useWorkbenchStore.getState().messagesBySession.side[0].isComplete).toBe(false)

    acknowledge({
      ok: true,
      historyMutations: [{
        sessionId: 'side',
        messageCount: 1,
        historyRevision: 2,
        session: { id: 'side', title: 'side', createdAt: 1, updatedAt: 2, messageCount: 1 },
        messagePage: {
          historyRevision: 2,
          hasMore: false,
          firstHistorySequence: 1,
          lastHistorySequence: 1,
          messages: [{ ...side, historySequence: 1, isComplete: true }],
        },
      }],
    })
    await expect(stopping).resolves.toMatchObject({ ok: true })
    expect(useWorkbenchStore.getState().messagesBySession.side[0].isComplete).toBe(true)
    expect(useWorkbenchStore.getState().messagesBySession.side[0].content).toBe(side.content)
    expect(useWorkbenchStore.getState().messages[0].isComplete).toBe(false)
    expect(useWorkbenchStore.getState().currentSessionId).toBe('main')
  })
})
