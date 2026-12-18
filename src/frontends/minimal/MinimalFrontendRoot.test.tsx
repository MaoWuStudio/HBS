// SPDX-License-Identifier: MPL-2.0
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  HbsFrontendProvider,
  type HbsApprovalsCapabilityV1,
  type HbsApprovalView,
  type HbsFrontendClient,
  type HbsFrontendResult,
  type HbsWorkspaceRegistrationCapabilityV1,
  type HbsWorkspaceRegistrationOutcome,
  type HbsWorkspacesView,
} from '@hongbaoshu/frontend-api/experimental'
import { MinimalApprovalPanel } from './MinimalApprovalPanel'
import {
  MinimalAddWorkspaceButton,
  MinimalFrontendRoot,
  applyMinimalDocumentLanguage,
  minimalConversationTarget,
  runMinimalResultAction,
  submitMinimalMessage,
} from './MinimalFrontendRoot'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

interface MountedTree {
  readonly container: HTMLDivElement
  readonly root: Root
}

const mountedTrees = new Set<MountedTree>()

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

async function mount(element: ReactElement): Promise<MountedTree> {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const mounted = { container, root }
  mountedTrees.add(mounted)
  await act(async () => {
    root.render(element)
  })
  return mounted
}

async function clickAndFlush(element: HTMLElement) {
  await act(async () => {
    element.click()
    await Promise.resolve()
  })
}

async function unmountAll() {
  for (const mounted of [...mountedTrees]) {
    await act(async () => mounted.root.unmount())
    mounted.container.remove()
    mountedTrees.delete(mounted)
  }
}

function createClient(
  overrides: Partial<HbsFrontendClient> = {},
): HbsFrontendClient {
  const appWindowSnapshot = Object.freeze({
    isMaximized: false,
    controlsAvailable: true,
  })
  const connectionSnapshot = Object.freeze({
    status: 'connected' as const,
    reconnectAttempt: 0,
    hostStatus: 'ready' as const,
    canRestartHost: true,
  })
  const workspacesSnapshot = Object.freeze({
    activeWorkspaceId: 'workspace-1',
    items: Object.freeze([Object.freeze({
      id: 'workspace-1',
      name: 'Public workspace',
      path: 'D:\\Public',
      kind: 'main' as const,
      availability: 'available' as const,
    })]),
  })
  const sessionsSnapshot = Object.freeze({
    activeSessionId: 'session-1',
    items: Object.freeze([Object.freeze({
      id: 'session-1',
      title: 'Public conversation',
      createdAt: 10,
      lastActivityAt: 20,
      messageCount: 1,
      archived: false,
    })]),
  })
  const conversationSnapshot = Object.freeze({
    sessionId: 'session-1',
    items: Object.freeze([Object.freeze({
      id: 'message-1',
      role: 'assistant' as const,
      text: 'Public streamed message',
      createdAt: 30,
      status: 'in_progress' as const,
    })]),
    activity: 'in_progress' as const,
  })
  const modelsSnapshot = Object.freeze({
    selectedModelId: 'model-1',
    items: Object.freeze([Object.freeze({
      id: 'model-1',
      name: 'Public model',
      source: Object.freeze({ id: 'source-1', name: 'Public source' }),
    })]),
  })

  return {
    contractVersion: 1,
    capabilities: {},
    appWindow: {
      getSnapshot: () => appWindowSnapshot,
      subscribe: () => () => undefined,
      minimize: vi.fn(async () => ({ ok: true as const, value: undefined })),
      toggleMaximized: vi.fn(async () => ({ ok: true as const, value: undefined })),
      requestClose: vi.fn(),
    },
    connection: {
      getSnapshot: () => connectionSnapshot,
      subscribe: () => () => undefined,
      reconnect: vi.fn(),
      restartHost: vi.fn(async () => ({ ok: true as const, value: undefined })),
    },
    workspaces: {
      getSnapshot: () => workspacesSnapshot,
      subscribe: () => () => undefined,
      activate: vi.fn(async () => ({ ok: true as const, value: workspacesSnapshot.items[0]! })),
    },
    sessions: {
      getSnapshot: () => sessionsSnapshot,
      subscribe: () => () => undefined,
      beginDraft: vi.fn(async () => ({ ok: true as const, value: undefined })),
      activate: vi.fn(async () => ({ ok: true as const, value: sessionsSnapshot.items[0]! })),
    },
    conversation: {
      getSnapshot: () => conversationSnapshot,
      subscribe: () => () => undefined,
      send: vi.fn(async () => ({
        ok: true as const,
        value: { sessionId: 'session-1', messageId: 'message-new' },
      })),
      stop: vi.fn(async () => ({ ok: true as const, value: undefined })),
    },
    models: {
      getSnapshot: () => modelsSnapshot,
      subscribe: () => () => undefined,
      select: vi.fn(async () => ({ ok: true as const, value: modelsSnapshot.items[0]! })),
    },
    ...overrides,
  }
}

function createApprovalView(phase: HbsApprovalView['phase'] = 'awaiting'): HbsApprovalView {
  return {
    id: 'approval-opaque',
    sessionId: 'session-1',
    phase,
    appearanceHint: 'permissions',
    title: 'Additional access requested',
    description: 'Review the exact access before continuing.',
    subject: {
      label: 'Command',
      text: 'Write-Output approved',
      format: 'code',
    },
    details: [{
      id: 'detail-workdir',
      label: 'Working directory',
      text: 'D:\\Workspace',
      format: 'text',
    }],
    warnings: ['Only grant access that matches your intent.'],
    checklist: {
      minimumSelected: 1,
      maximumSelected: 2,
      items: [
        {
          id: 'item-network',
          label: 'Network access',
          selectedByDefault: true,
        },
        {
          id: 'item-files',
          label: 'Write D:\\Output',
          description: 'Applies to this exact path.',
          selectedByDefault: false,
        },
      ],
    },
    choices: [
      {
        id: 'choice-reject',
        label: 'Reject',
        tone: 'neutral',
        selection: 'none',
      },
      {
        id: 'choice-grant',
        label: 'Grant selected access',
        description: 'Use only the checked items.',
        tone: 'danger',
        selection: 'required',
      },
    ],
  }
}

describe('MinimalFrontendRoot', () => {
  afterEach(unmountAll)

  it('uses English document semantics only while the minimal frontend owns the page', () => {
    const documentElement = { lang: 'zh-CN' }

    const restoreLanguage = applyMinimalDocumentLanguage(documentElement)
    expect(documentElement.lang).toBe('en')

    restoreLanguage()
    expect(documentElement.lang).toBe('zh-CN')
  })

  it('renders every public frontend domain and hides absent optional capabilities', () => {
    const markup = renderToStaticMarkup(
      <HbsFrontendProvider client={createClient()}>
        <MinimalFrontendRoot />
      </HbsFrontendProvider>,
    )

    expect(markup).toContain('data-connection-status="connected"')
    expect(markup).toContain('aria-label="Minimize window"')
    expect(markup).toContain('aria-label="Maximize window"')
    expect(markup).toContain('aria-label="Close window"')
    expect(markup).toContain('Public workspace')
    expect(markup).toContain('Public conversation')
    expect(markup).toContain('Public model')
    expect(markup).toContain('Public streamed message')
    expect(markup).toContain('Stop response')
    expect(markup).toContain('New Conversation')
    expect(markup).toContain('Write a plain-text message')
    expect(markup).toContain('Send message')
    expect(markup).toContain('Minimal HBS frontend')
    expect(markup).not.toContain('Approval required')
    expect(markup).not.toContain('Add workspace')
  })

  it('renders optional approval, clarification, and workspace registration capabilities when present', () => {
    const client = createClient({
      capabilities: {
        workspaceRegistrationV1: {
          pickAndRegister: vi.fn(async () => ({
            ok: true as const,
            value: { status: 'cancelled' as const },
          })),
        },
        approvalsV1: {
          getSnapshot: () => ({ current: createApprovalView() }),
          subscribe: () => () => undefined,
          choose: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
        clarificationsV1: {
          getSnapshot: () => ({
            current: {
              id: 'clarification-opaque',
              sessionId: 'session-1',
              questions: [{
                id: 'question-opaque',
                title: 'Direction',
                prompt: 'Which direction should HBS take?',
                selection: 'single',
                options: [
                  { id: 'option-a', label: 'Stable interface' },
                  { id: 'option-b', label: 'Internal bridge' },
                ],
                customAnswer: true,
              }],
            },
          }),
          subscribe: () => () => undefined,
          submit: vi.fn(async () => ({ ok: true as const, value: undefined })),
          skip: vi.fn(async () => ({ ok: true as const, value: undefined })),
        },
      },
    })

    const markup = renderToStaticMarkup(
      <HbsFrontendProvider client={client}>
        <MinimalFrontendRoot />
      </HbsFrontendProvider>,
    )

    expect(markup).toContain('Add workspace')
    expect(markup).toContain('Approval required')
    expect(markup).toContain('Additional access requested')
    expect(markup).toContain('Write-Output approved')
    expect(markup).toContain('Network access')
    expect(markup).toContain('checked=""')
    expect(markup).toContain('Which direction should HBS take?')
    expect(markup).toContain('Stable interface')
    expect(markup).toContain('Submit answers')
    expect(markup).toContain('Other answer')
  })

  it('wires selection, stop, and desktop window controls to opaque public actions', async () => {
    const client = createClient()
    const { container } = await mount(
      <HbsFrontendProvider client={client}>
        <MinimalFrontendRoot />
      </HbsFrontendProvider>,
    )

    const findButton = (predicate: (button: HTMLButtonElement) => boolean) => {
      const match = [...container.querySelectorAll('button')].find(predicate)
      if (!match) throw new Error('Expected button to be rendered')
      return match
    }

    await clickAndFlush(findButton((button) => button.textContent?.includes('Public workspace') ?? false))
    await clickAndFlush(findButton((button) => button.textContent?.includes('Public conversation') ?? false))
    await clickAndFlush(findButton((button) => button.textContent?.includes('Public model') ?? false))
    await clickAndFlush(findButton((button) => button.textContent === 'Stop response'))
    await clickAndFlush(findButton((button) => button.getAttribute('aria-label') === 'Minimize window'))
    await clickAndFlush(findButton((button) => button.getAttribute('aria-label') === 'Maximize window'))
    await clickAndFlush(findButton((button) => button.getAttribute('aria-label') === 'Close window'))

    expect(client.workspaces.activate).toHaveBeenCalledWith({ workspaceId: 'workspace-1' })
    expect(client.sessions.activate).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(client.models.select).toHaveBeenCalledWith({ modelId: 'model-1' })
    expect(client.conversation.stop).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(client.appWindow.minimize).toHaveBeenCalledOnce()
    expect(client.appWindow.toggleMaximized).toHaveBeenCalledOnce()
    expect(client.appWindow.requestClose).toHaveBeenCalledOnce()
  })

  it('targets only the public session shared by the session and conversation views', () => {
    expect(minimalConversationTarget({
      activeSessionId: 'session-opaque',
      conversationSessionId: 'session-opaque',
    })).toEqual({ kind: 'session', sessionId: 'session-opaque' })
    expect(minimalConversationTarget({
      activeSessionId: 'session-opaque',
      conversationSessionId: null,
    })).toEqual({ kind: 'new' })
    expect(minimalConversationTarget({
      activeSessionId: 'session-one',
      conversationSessionId: 'session-two',
    })).toEqual({ kind: 'new' })
  })

  it('keeps submitted text until send succeeds, clears on success, and reports errors on failure', async () => {
    const pendingSend = deferred<{ ok: true; value: { sessionId: string; messageId: string } }>()
    const send = vi.fn(() => pendingSend.promise)
    const clearSubmittedText = vi.fn()
    const reportError = vi.fn()

    const submission = submitMinimalMessage({
      actions: { send },
      activeSessionId: 'session-opaque',
      conversationSessionId: 'session-opaque',
      text: 'Keep me while pending',
      clearSubmittedText,
      reportError,
    })

    expect(send).toHaveBeenCalledWith({
      target: { kind: 'session', sessionId: 'session-opaque' },
      text: 'Keep me while pending',
    })
    expect(clearSubmittedText).not.toHaveBeenCalled()

    pendingSend.resolve({
      ok: true,
      value: { sessionId: 'session-opaque', messageId: 'message-opaque' },
    })
    await submission

    expect(clearSubmittedText).toHaveBeenCalledOnce()
    expect(reportError).not.toHaveBeenCalled()

    const failedClear = vi.fn()
    const failedReport = vi.fn()
    const failingSend = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'unavailable' as const,
        message: 'Try again later',
        retryable: true,
      },
    }))

    await submitMinimalMessage({
      actions: { send: failingSend },
      activeSessionId: null,
      conversationSessionId: null,
      text: 'Keep me after failure',
      clearSubmittedText: failedClear,
      reportError: failedReport,
    })

    expect(failingSend).toHaveBeenCalledWith({
      target: { kind: 'new' },
      text: 'Keep me after failure',
    })
    expect(failedClear).not.toHaveBeenCalled()
    expect(failedReport).toHaveBeenCalledWith('Try again later')
  })

  it('surfaces Result failures from public actions', async () => {
    const reportError = vi.fn()

    await expect(runMinimalResultAction(
      async () => ({
        ok: false,
        error: { message: 'Selection was rejected' },
      }),
      reportError,
      'Fallback failure',
    )).resolves.toBe(false)

    expect(reportError).toHaveBeenNthCalledWith(1, null)
    expect(reportError).toHaveBeenNthCalledWith(2, 'Selection was rejected')
  })
})

describe('MinimalApprovalPanel', () => {
  afterEach(unmountAll)

  function getChoiceButton(container: HTMLElement, id: string): HTMLButtonElement {
    const button = container.querySelector(`button[data-choice-id="${id}"]`)
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error(`Missing approval choice ${id}`)
    }
    return button
  }

  function mountPanel(
    actions: Pick<HbsApprovalsCapabilityV1, 'choose'>,
    value: HbsApprovalView = createApprovalView(),
  ) {
    return mount(<MinimalApprovalPanel actions={actions} approval={value} />)
  }

  it('renders public presentation, sends checked opaque items, and tracks submitting busy state', async () => {
    const pending = deferred<{ ok: true; value: undefined }>()
    const chooseAction = vi.fn(() => pending.promise)
    const { container } = await mountPanel({ choose: chooseAction })

    const section = container.querySelector('section')
    const checkboxes = [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[]
    expect(container.textContent).toContain('Additional access requested')
    expect(container.textContent).toContain('Write-Output approved')
    expect(checkboxes.map((input) => input.checked)).toEqual([true, false])

    await clickAndFlush(checkboxes[1]!)
    act(() => {
      getChoiceButton(container, 'choice-grant').click()
    })

    expect(chooseAction).toHaveBeenCalledWith({
      approvalId: 'approval-opaque',
      choiceId: 'choice-grant',
      selectedItemIds: ['item-network', 'item-files'],
    })
    expect(section?.getAttribute('aria-busy')).toBe('true')
    expect(getChoiceButton(container, 'choice-grant').disabled).toBe(true)
    expect(container.textContent).toContain('Submitting decision…')

    await act(async () => {
      pending.resolve({ ok: true, value: undefined })
      await pending.promise
    })

    expect(section?.getAttribute('aria-busy')).toBe('false')
  })

  it('omits checklist identities for choices that do not consume selection', async () => {
    const chooseAction = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const { container } = await mountPanel({ choose: chooseAction })

    await clickAndFlush(getChoiceButton(container, 'choice-reject'))

    expect(chooseAction).toHaveBeenCalledWith({
      approvalId: 'approval-opaque',
      choiceId: 'choice-reject',
    })
  })

  it('disables all choices while the Runtime applies an accepted decision', async () => {
    const { container } = await mountPanel({ choose: vi.fn() }, createApprovalView('applying'))
    const buttons = [...container.querySelectorAll('button')]
    const section = container.querySelector('section')

    expect(buttons).toHaveLength(2)
    expect(buttons.every((button) => button.disabled)).toBe(true)
    expect(section?.getAttribute('aria-busy')).toBe('true')
    expect(container.textContent).toContain('Applying decision…')
  })

  it('surfaces the public Result error and allows the user to try another choice', async () => {
    const chooseAction = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'not_found' as const,
        message: 'This approval is no longer pending.',
        retryable: false,
      },
    }))
    const { container } = await mountPanel({ choose: chooseAction })

    await clickAndFlush(getChoiceButton(container, 'choice-grant'))

    expect(container.textContent).toContain('This approval is no longer pending.')
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(getChoiceButton(container, 'choice-grant').disabled).toBe(false)
  })
})

describe('MinimalAddWorkspaceButton', () => {
  afterEach(unmountAll)

  function mountButton(
    actions: Pick<HbsWorkspaceRegistrationCapabilityV1, 'pickAndRegister'>,
    reportError: (message: string | null) => void,
  ) {
    return mount(<MinimalAddWorkspaceButton actions={actions} reportError={reportError} />)
  }

  function getButton(container: HTMLElement): HTMLButtonElement {
    const button = container.querySelector('button')
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error('Expected the workspace registration button to render.')
    }
    return button
  }

  it('locks duplicate clicks while pending and treats cancel as success', async () => {
    const pending = deferred<HbsFrontendResult<HbsWorkspaceRegistrationOutcome>>()
    const pickAndRegister = vi.fn(() => pending.promise)
    const reportError = vi.fn()
    const { container } = await mountButton({ pickAndRegister }, reportError)

    const initialButton = getButton(container)
    act(() => {
      initialButton.click()
      initialButton.click()
    })

    expect(pickAndRegister).toHaveBeenCalledOnce()
    expect(getButton(container).disabled).toBe(true)
    expect(getButton(container).getAttribute('aria-busy')).toBe('true')
    expect(getButton(container).textContent).toBe('Adding…')

    await act(async () => {
      pending.resolve({ ok: true, value: { status: 'cancelled' } })
      await pending.promise
    })

    expect(getButton(container).disabled).toBe(false)
    expect(getButton(container).getAttribute('aria-busy')).toBe('false')
    expect(getButton(container).textContent).toBe('Add workspace')
    expect(reportError).toHaveBeenCalledOnce()
    expect(reportError).toHaveBeenCalledWith(null)
  })

  it('shows the public action error and restores the control after failure', async () => {
    const reportError = vi.fn()
    const pickAndRegister = vi.fn(async () => ({
      ok: false as const,
      error: {
        code: 'unavailable' as const,
        message: 'Workspace registration is unavailable.',
        retryable: true,
      },
    }))
    const { container } = await mountButton({ pickAndRegister }, reportError)

    await clickAndFlush(getButton(container))

    expect(reportError).toHaveBeenNthCalledWith(1, null)
    expect(reportError).toHaveBeenNthCalledWith(2, 'Workspace registration is unavailable.')
    expect(getButton(container).disabled).toBe(false)
    expect(getButton(container).textContent).toBe('Add workspace')
  })

  it('updates the complete frontend through the public hook and workspace subscription', async () => {
    const activeWorkspace = Object.freeze({
      id: 'workspace-active',
      name: 'Active workspace',
      path: String.raw`D:\Active`,
      kind: 'main' as const,
      availability: 'available' as const,
    })
    const registeredWorkspace = Object.freeze({
      id: 'workspace-registered',
      name: 'Registered workspace',
      path: String.raw`D:\Registered`,
      kind: 'main' as const,
      availability: 'available' as const,
    })
    let workspaceSnapshot: HbsWorkspacesView = Object.freeze({
      activeWorkspaceId: activeWorkspace.id,
      items: Object.freeze([activeWorkspace]),
    })
    const workspaceListeners = new Set<() => void>()
    const activate = vi.fn()
    const pickAndRegister = vi.fn(async () => {
      workspaceSnapshot = Object.freeze({
        activeWorkspaceId: activeWorkspace.id,
        items: Object.freeze([activeWorkspace, registeredWorkspace]),
      })
      for (const listener of workspaceListeners) listener()
      return {
        ok: true as const,
        value: {
          status: 'registered' as const,
          workspace: registeredWorkspace,
        },
      }
    })
    const baseClient = createClient()
    const client: HbsFrontendClient = {
      ...baseClient,
      capabilities: {
        workspaceRegistrationV1: { pickAndRegister },
      },
      workspaces: {
        getSnapshot: () => workspaceSnapshot,
        subscribe: (listener) => {
          workspaceListeners.add(listener)
          return () => workspaceListeners.delete(listener)
        },
        activate,
      },
    }

    const { container } = await mount(
      <HbsFrontendProvider client={client}>
        <MinimalFrontendRoot />
      </HbsFrontendProvider>,
    )

    const addButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Add workspace',
    )
    if (!addButton) throw new Error('Expected the public registration action to render.')
    await clickAndFlush(addButton)

    expect(pickAndRegister).toHaveBeenCalledExactlyOnceWith()
    expect(activate).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Active workspace')
    expect(container.textContent).toContain('Registered workspace')
    const workspaceButtons = [...container.querySelectorAll('button')].filter((button) => (
      button.textContent?.includes('Active workspace')
      || button.textContent?.includes('Registered workspace')
    ))
    expect(workspaceButtons).toHaveLength(2)
    expect(workspaceButtons[0]?.getAttribute('aria-current')).toBe('true')
    expect(workspaceButtons[1]?.getAttribute('aria-current')).toBeNull()
    expect(workspaceSnapshot.activeWorkspaceId).toBe(activeWorkspace.id)
  })
})
