// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ClarificationRecord,
  ClarificationRequest,
} from '@shared/tools/clarification'
import type {
  ChatMessage,
  SessionInfo,
} from '@shared/chat/workbenchMessageProtocol'

type StopOutcome = 'stopped' | 'not_active' | 'unavailable'
type SessionBegin = () => Promise<'started' | 'superseded' | 'unavailable'>
type ConversationStop = (
  input: Readonly<{ sessionId: string }>,
) => Promise<StopOutcome>
type ModelSelect = (
  input: Readonly<{ modelId: string }>,
) => Promise<'selected' | 'superseded' | 'unavailable'>
type StopChat = (
  sessionId: string,
) => Promise<Readonly<{ ok: boolean }>>
type WorkspacePickAndRegister = () => Promise<unknown>
type WorkspaceState = Readonly<{
  id: string
  name: string
  path: string
  branch: string
  isGitRepo?: boolean
}>
type WorkspaceActivate = (input: Readonly<{
  workspace: WorkspaceState
}>) => Promise<Readonly<{
  committed: boolean
  workspace: WorkspaceState | null
}>>
type ApprovalHost = Readonly<{
  onHbsToolApprovalRequested?: (listener: (event: never) => void) => () => void
  onHbsToolApprovalResolved?: (listener: (event: never) => void) => () => void
  respondHbsToolApproval?: (input: never) => Promise<Readonly<{
    ok: boolean
    status: 'accepted' | 'ignored'
  }>>
}>
type ClarificationRespond = (input: Readonly<{
  clarificationId: string
  status: 'submitted' | 'skipped'
  answers?: Readonly<Record<string, Readonly<{
    optionIds: readonly string[]
    otherText?: string
  }>>>
}>) => Promise<'responded' | 'not_found' | 'superseded' | 'unavailable'>
type RuntimeStateReader = () => Readonly<{ clarification: unknown | null }>

const mocks = vi.hoisted(() => {
  let conversationStop: ConversationStop | undefined
  let modelSelect: ModelSelect | undefined
  let sessionBegin: SessionBegin | undefined
  let clarificationRespond: ClarificationRespond | undefined
  let runtimeStateReader: RuntimeStateReader | undefined
  let runtimeApproval: unknown
  let workspaceActivate: WorkspaceActivate | undefined
  let workspacePickAndRegister: WorkspacePickAndRegister | undefined

  function ProviderMarker() {
    return null
  }

  const forceStopGeneration = vi.fn()
  const registerWorkspaceAcrossSurfaces = vi.fn()
  const selectWorkspaceAcrossSurfaces = vi.fn()
  const state = {
    connectionStatus: 'connected' as const,
    reconnectAttempt: 0,
    currentSessionId: 'session-a' as string | null,
    sessions: [] as SessionInfo[],
    messages: [] as ChatMessage[],
    availableModels: [],
    selectedModel: '',
    selectedBackendType: 'native_agent' as const,
    pendingUserQuestionQueue: {
      entries: {} as Record<string, Readonly<{
        key: string
        sessionId: string
        request: ClarificationRequest
      }>>,
      order: [] as string[],
    },
    clarificationResults: {} as Record<string, ClarificationRecord>,
    currentWorkspace: null as WorkspaceState | null,
    workspaces: [] as WorkspaceState[],
    forceStopGeneration,
    beginDraftSession: vi.fn(),
    selectModelAndWait: vi.fn(),
    switchSession: vi.fn(),
    removePendingUserQuestion: vi.fn(),
    recordClarificationResult: vi.fn(),
  }

  return {
    ProviderMarker,
    forceStopGeneration,
    registerWorkspaceAcrossSurfaces,
    selectWorkspaceAcrossSurfaces,
    state,
    captureConversationStop(stop: ConversationStop) {
      conversationStop = stop
    },
    captureSessionBegin(beginDraft: SessionBegin) {
      sessionBegin = beginDraft
    },
    captureModelSelect(select: ModelSelect) {
      modelSelect = select
    },
    captureClarificationRespond(respond: ClarificationRespond) {
      clarificationRespond = respond
    },
    captureRuntimeStateReader(reader: RuntimeStateReader) {
      runtimeStateReader = reader
    },
    captureRuntimeApproval(approval: unknown) {
      runtimeApproval = approval
    },
    captureWorkspacePickAndRegister(pickAndRegister: WorkspacePickAndRegister | undefined) {
      workspacePickAndRegister = pickAndRegister
    },
    captureWorkspaceActivate(activate: WorkspaceActivate) {
      workspaceActivate = activate
    },
    readConversationStop() {
      if (!conversationStop) throw new Error('conversation.stop was not configured')
      return conversationStop
    },
    readSessionBegin() {
      if (!sessionBegin) throw new Error('session.beginDraft was not configured')
      return sessionBegin
    },
    readModelSelect() {
      if (!modelSelect) throw new Error('model.select was not configured')
      return modelSelect
    },
    readClarificationRespond() {
      if (!clarificationRespond) throw new Error('clarification.respond was not configured')
      return clarificationRespond
    },
    readRuntimeState() {
      if (!runtimeStateReader) throw new Error('runtime state reader was not configured')
      return runtimeStateReader()
    },
    readRuntimeApproval() {
      return runtimeApproval
    },
    readWorkspacePickAndRegister() {
      return workspacePickAndRegister
    },
    readWorkspaceActivate() {
      if (!workspaceActivate) throw new Error('workspace.activate was not configured')
      return workspaceActivate
    },
    reset() {
      conversationStop = undefined
      modelSelect = undefined
      sessionBegin = undefined
      clarificationRespond = undefined
      runtimeStateReader = undefined
      runtimeApproval = undefined
      workspaceActivate = undefined
      workspacePickAndRegister = undefined
      state.currentSessionId = 'session-a'
      state.sessions = []
      state.messages = [{
        id: 'assistant-a',
        role: 'assistant',
        content: 'Working',
        timestamp: 1,
        isComplete: false,
      }]
      state.currentWorkspace = null
      state.workspaces = []
      forceStopGeneration.mockReset()
      state.beginDraftSession.mockReset()
      state.selectModelAndWait.mockReset()
      state.switchSession.mockReset()
      state.pendingUserQuestionQueue = { entries: {}, order: [] }
      state.clarificationResults = {}
      state.removePendingUserQuestion.mockReset()
      state.recordClarificationResult.mockReset()
      registerWorkspaceAcrossSurfaces.mockReset()
      selectWorkspaceAcrossSurfaces.mockReset()
    },
  }
})

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useLayoutEffect: (effect: () => void | (() => void)) => effect(),
    useMemo: <T,>(factory: () => T) => factory(),
    useRef: <T,>(value: T) => ({ current: value }),
    useState: <T,>(value: T | (() => T)) => [
      typeof value === 'function' ? (value as () => T)() : value,
      vi.fn(),
    ],
  }
})

vi.mock('@/app/ipcConnection', () => ({
  workbenchConnection: { reconnect: vi.fn() },
}))

vi.mock('@/app/workbenchBridge', () => ({
  respondToClarificationRequest: vi.fn(async (requestId: string, payload: unknown) => ({
    ok: true,
    requestId,
    status: (payload as { status?: string }).status,
  })),
  sendChatMessage: vi.fn(),
}))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  HbsFrontendProvider: mocks.ProviderMarker,
}))

vi.mock('@/features/workspace/workspaceAvailability', () => ({
  revalidateOfflineWorkspaceFromWorkbench: vi.fn(),
}))

vi.mock('@/features/workspace/workspaceSurfaceSync', () => ({
  registerWorkspaceAcrossSurfaces: mocks.registerWorkspaceAcrossSurfaces,
  selectWorkspaceAcrossSurfaces: mocks.selectWorkspaceAcrossSurfaces,
}))

vi.mock('@/hooks/useWorkbenchBridge', () => ({
  useWorkbenchBridge: vi.fn(),
}))

vi.mock('@/i18n/I18nProvider', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

vi.mock('@/store', () => ({
  resolveSelectedModelOption: () => undefined,
  useWorkbenchStore: {
    getState: () => mocks.state,
    setState: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
  },
}))

vi.mock('./legacyFrontendClient', () => ({
  createLegacyHbsFrontendRuntime: (input: Readonly<{
    state: Readonly<{ getState: RuntimeStateReader }>
    clarification: Readonly<{ respond: ClarificationRespond }>
    conversation: Readonly<{ stop: ConversationStop }>
    model: Readonly<{ select: ModelSelect }>
    session: Readonly<{ beginDraft: SessionBegin }>
    workspace: Readonly<{
      activate: WorkspaceActivate
      pickAndRegister?: WorkspacePickAndRegister
    }>
    approval?: unknown
  }>) => {
    mocks.captureRuntimeStateReader(input.state.getState)
    mocks.captureConversationStop(input.conversation.stop)
    mocks.captureClarificationRespond(input.clarification.respond)
    mocks.captureModelSelect(input.model.select)
    mocks.captureSessionBegin(input.session.beginDraft)
    mocks.captureRuntimeApproval(input.approval)
    mocks.captureWorkspaceActivate(input.workspace.activate)
    mocks.captureWorkspacePickAndRegister(input.workspace.pickAndRegister)
    return {
      client: {},
      attach: () => () => undefined,
    }
  },
}))

import { DefaultHbsFrontendRuntime } from './DefaultHbsFrontendRuntime'
import { respondToClarificationRequest } from '@/app/workbenchBridge'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete
    reject = fail
  })
  return { promise, resolve, reject }
}

function mountRuntime(
  host: Readonly<{
    selectAndRegisterWorkspace?: () => Promise<unknown>
    stopChat?: StopChat
  }> & ApprovalHost = {},
) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { workbench: host },
  })
  DefaultHbsFrontendRuntime({ children: null })
  return mocks.readConversationStop()
}

describe('DefaultHbsFrontendRuntime approval capability wiring', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('enables approvals only when the complete Host bridge is available', () => {
    mountRuntime({
      onHbsToolApprovalRequested: () => () => undefined,
      onHbsToolApprovalResolved: () => () => undefined,
      respondHbsToolApproval: async () => ({ ok: true, status: 'accepted' }),
    })
    expect(mocks.readRuntimeApproval()).toBeDefined()

    mocks.reset()
    mountRuntime({
      onHbsToolApprovalRequested: () => () => undefined,
      onHbsToolApprovalResolved: () => () => undefined,
    })
    expect(mocks.readRuntimeApproval()).toBeUndefined()
  })
})

describe('DefaultHbsFrontendRuntime workspace registration control', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('exposes the Host-owned picker only when available and registers its decoded result', async () => {
    const selectAndRegisterWorkspace = vi.fn(async () => ({
      id: 'workspace-new',
      name: ' New workspace ',
      path: ' D:\\new-workspace ',
      branch: ' main ',
      isGitRepo: true,
      changedFiles: 2,
    }))
    const canonicalWorkspace = {
      id: 'workspace-new',
      name: 'New workspace',
      path: 'D:\\new-workspace',
      branch: 'main',
      workspaceAvailability: 'available' as const,
      isGitRepo: true,
      changedFiles: 2,
    }
    mocks.registerWorkspaceAcrossSurfaces.mockResolvedValue({
      workspace: canonicalWorkspace,
      workspaces: [canonicalWorkspace],
      inserted: true,
    })

    mountRuntime({ selectAndRegisterWorkspace })
    const pickAndRegister = mocks.readWorkspacePickAndRegister()

    expect(pickAndRegister).toBeDefined()
    await expect(pickAndRegister!()).resolves.toEqual(canonicalWorkspace)
    expect(selectAndRegisterWorkspace).toHaveBeenCalledExactlyOnceWith()
    expect(mocks.registerWorkspaceAcrossSurfaces).toHaveBeenCalledExactlyOnceWith(
      canonicalWorkspace,
    )

    mocks.reset()
    mountRuntime()
    expect(mocks.readWorkspacePickAndRegister()).toBeUndefined()
  })

  it('preserves picker cancellation without mutating the Renderer workspace list', async () => {
    mountRuntime({ selectAndRegisterWorkspace: vi.fn(async () => null) })

    await expect(mocks.readWorkspacePickAndRegister()!()).resolves.toBeNull()
    expect(mocks.registerWorkspaceAcrossSurfaces).not.toHaveBeenCalled()
  })

  it('rejects malformed loose Host results before they reach the Store', async () => {
    mountRuntime({
      selectAndRegisterWorkspace: vi.fn(async () => ({
        id: 'workspace-new',
        name: 'Workspace',
        path: 'D:\\new-workspace',
        branch: 'main',
        changedFiles: -1,
      })),
    })

    await expect(mocks.readWorkspacePickAndRegister()!()).rejects.toThrow(
      'workspace_registration_changedFiles_invalid',
    )
    expect(mocks.registerWorkspaceAcrossSurfaces).not.toHaveBeenCalled()
  })
})

describe('DefaultHbsFrontendRuntime workspace activation', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('uses the serialized selection path without carrying a stale workspace array', async () => {
    const workspace: WorkspaceState = {
      id: 'workspace-a',
      name: 'Workspace A',
      path: 'D:\\Workspace-A',
      branch: 'main',
      isGitRepo: true,
    }
    mocks.state.workspaces = [workspace]
    mocks.selectWorkspaceAcrossSurfaces.mockImplementation(async (selected) => ({
      committed: true,
      workspace: selected,
    }))

    mountRuntime()
    const activate = mocks.readWorkspaceActivate()

    await expect(activate({ workspace })).resolves.toMatchObject({
      committed: true,
      workspace,
    })
    expect(mocks.selectWorkspaceAcrossSurfaces).toHaveBeenCalledExactlyOnceWith(workspace)
  })
})

describe('DefaultHbsFrontendRuntime conversation stop control', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('keeps the projection running until Host confirms the exact active session stopped', async () => {
    const request = deferred<Readonly<{ ok: boolean }>>()
    const events: string[] = []
    const stopChat = vi.fn((sessionId: string) => {
      events.push(`host:${sessionId}`)
      return request.promise
    })
    mocks.forceStopGeneration.mockImplementation(() => {
      events.push('confirmed-stop')
    })
    const stop = mountRuntime({ stopChat })

    const stopping = stop({ sessionId: 'session-a' })

    expect(stopChat).toHaveBeenCalledExactlyOnceWith('session-a')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
    expect(events).toEqual(['host:session-a'])

    request.resolve({ ok: true })
    await expect(stopping).resolves.toBe('stopped')
    expect(mocks.forceStopGeneration).toHaveBeenCalledOnce()
    expect(mocks.forceStopGeneration).toHaveBeenCalledWith({
      sessionId: 'session-a',
      messageId: 'assistant-a',
    })
    expect(events).toEqual(['host:session-a', 'confirmed-stop'])
  })

  it('binds stop to the newest in-flight assistant even when a settled row follows it', async () => {
    mocks.state.messages = [
      {
        id: 'assistant-tool',
        role: 'assistant',
        content: 'Tool result pending',
        timestamp: 1,
        isComplete: true,
        toolCalls: [{
          id: 'tool-a',
          name: 'read_file',
          arguments: {},
          status: 'running',
        }],
      },
      {
        id: 'system-after-tool',
        role: 'system',
        content: 'activity marker',
        timestamp: 2,
        isComplete: true,
      },
    ]
    const stop = mountRuntime({ stopChat: vi.fn(async () => ({ ok: true })) })

    await expect(stop({ sessionId: 'session-a' })).resolves.toBe('stopped')

    expect(mocks.forceStopGeneration).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session-a',
      messageId: 'assistant-tool',
    })
  })

  it('does not stop Host or mutate the projection after the active session changes', async () => {
    const stopChat = vi.fn(async () => ({ ok: true }))
    const stop = mountRuntime({ stopChat })
    mocks.state.currentSessionId = 'session-b'

    await expect(stop({ sessionId: 'session-a' })).resolves.toBe('not_active')

    expect(stopChat).not.toHaveBeenCalled()
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })

  it('reports unavailable without an optimistic update when Host stop is missing', async () => {
    const stop = mountRuntime()

    await expect(stop({ sessionId: 'session-a' })).resolves.toBe('unavailable')

    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })

  it('keeps the authoritative running projection when Host rejects the stop outcome', async () => {
    const request = deferred<Readonly<{ ok: boolean }>>()
    const stopChat = vi.fn(() => request.promise)
    const stop = mountRuntime({ stopChat })

    const stopping = stop({ sessionId: 'session-a' })
    expect(stopChat).toHaveBeenCalledExactlyOnceWith('session-a')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()

    request.resolve({ ok: false })
    await expect(stopping).resolves.toBe('unavailable')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })

  it('keeps the authoritative running projection when the Host stop Promise rejects', async () => {
    const request = deferred<Readonly<{ ok: boolean }>>()
    const stopChat = vi.fn(() => request.promise)
    const stop = mountRuntime({ stopChat })

    const stopping = stop({ sessionId: 'session-a' })
    expect(stopChat).toHaveBeenCalledExactlyOnceWith('session-a')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()

    request.reject(new Error('stop bridge failed'))
    await expect(stopping).rejects.toThrow('stop bridge failed')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })

  it('does not settle a newly active session after an earlier Host stop confirms', async () => {
    const request = deferred<Readonly<{ ok: boolean }>>()
    const stop = mountRuntime({ stopChat: vi.fn(() => request.promise) })

    const stopping = stop({ sessionId: 'session-a' })
    mocks.state.currentSessionId = 'session-b'
    request.resolve({ ok: true })

    await expect(stopping).resolves.toBe('stopped')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })

  it('does not settle a newer turn in the same session after an earlier stop confirms', async () => {
    const request = deferred<Readonly<{ ok: boolean }>>()
    const stop = mountRuntime({ stopChat: vi.fn(() => request.promise) })

    const stopping = stop({ sessionId: 'session-a' })
    mocks.state.messages = [{
      id: 'assistant-b',
      role: 'assistant',
      content: 'Newer turn',
      timestamp: 2,
      isComplete: false,
    }]
    request.resolve({ ok: true })

    await expect(stopping).resolves.toBe('stopped')
    expect(mocks.forceStopGeneration).not.toHaveBeenCalled()
  })
})

describe('DefaultHbsFrontendRuntime model selection control', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('delegates the exact opaque model handle to the Store selection owner', async () => {
    mocks.state.selectModelAndWait.mockResolvedValue('selected')
    mountRuntime()

    await expect(mocks.readModelSelect()({ modelId: 'opaque-model' }))
      .resolves.toBe('selected')
    expect(mocks.state.selectModelAndWait)
      .toHaveBeenCalledExactlyOnceWith('opaque-model')
  })
})

describe('DefaultHbsFrontendRuntime draft session control', () => {
  beforeEach(() => {
    mocks.reset()
  })

  it('delegates route-neutral draft preparation to the existing Store owner', async () => {
    mocks.state.beginDraftSession.mockImplementation(async () => {
      mocks.state.currentSessionId = null
      return true
    })
    mountRuntime()

    await expect(mocks.readSessionBegin()()).resolves.toBe('started')
    expect(mocks.state.beginDraftSession).toHaveBeenCalledExactlyOnceWith({
      preserveActiveView: true,
    })
  })

  it('does not report success when a newer internal selection is active', async () => {
    mocks.state.beginDraftSession.mockResolvedValue(true)
    mountRuntime()

    await expect(mocks.readSessionBegin()()).resolves.toBe('superseded')
  })
})

describe('DefaultHbsFrontendRuntime clarification control', () => {
  beforeEach(() => {
    mocks.reset()
    vi.mocked(respondToClarificationRequest).mockClear()
  })

  it('responds only to the current session and settles the Store projection', async () => {
    const request: ClarificationRequest = {
      id: 'request-ui',
      responseRequestId: 'request-host',
      source: 'clarify',
      questions: [{
        key: 'question-1',
        title: 'Direction',
        prompt: 'Choose a direction',
        options: [{ id: 'option-1', label: 'Stable API' }],
        multiSelect: false,
        allowOther: true,
      }],
    }
    const clarificationId = JSON.stringify(['session-a', request.id])
    mocks.state.pendingUserQuestionQueue = {
      entries: {
        [clarificationId]: {
          key: clarificationId,
          sessionId: 'session-a',
          request,
        },
      },
      order: [clarificationId],
    }
    mountRuntime()

    await expect(mocks.readClarificationRespond()({
      clarificationId,
      status: 'submitted',
      answers: {
        'question-1': {
          optionIds: ['option-1'],
          otherText: 'Keep it stable',
        },
      },
    })).resolves.toBe('responded')

    expect(respondToClarificationRequest).toHaveBeenCalledExactlyOnceWith(
      'request-host',
      {
        status: 'submitted',
        answers: {
          'question-1': {
            optionIds: ['option-1'],
            otherText: 'Keep it stable',
          },
        },
      },
    )
    expect(mocks.state.recordClarificationResult).toHaveBeenCalledOnce()
    expect(mocks.state.removePendingUserQuestion)
      .toHaveBeenCalledExactlyOnceWith('session-a', request.id)

    mocks.state.currentSessionId = 'session-b'
    await expect(mocks.readClarificationRespond()({
      clarificationId,
      status: 'skipped',
    })).resolves.toBe('superseded')
    expect(respondToClarificationRequest).toHaveBeenCalledOnce()
  })

  it('does not expose a clarification owned by an internal-only active session', () => {
    const request: ClarificationRequest = {
      id: 'request-internal',
      source: 'clarify',
      questions: [{
        key: 'question-1',
        title: 'Direction',
        prompt: 'Choose a direction',
        options: [{ id: 'option-1', label: 'Stable API' }],
        multiSelect: false,
        allowOther: false,
      }],
    }
    const clarificationId = JSON.stringify(['session-a', request.id])
    mocks.state.pendingUserQuestionQueue = {
      entries: {
        [clarificationId]: {
          key: clarificationId,
          sessionId: 'session-a',
          request,
        },
      },
      order: [clarificationId],
    }

    mountRuntime()

    expect(mocks.readRuntimeState().clarification).toBeNull()
  })

  it('clears a projected clarification when its active session becomes internal', () => {
    const request: ClarificationRequest = {
      id: 'request-visibility-change',
      source: 'clarify',
      questions: [{
        key: 'question-1',
        title: 'Direction',
        prompt: 'Choose a direction',
        options: [{ id: 'option-1', label: 'Stable API' }],
        multiSelect: false,
        allowOther: false,
      }],
    }
    const clarificationId = JSON.stringify(['session-a', request.id])
    const publicSession: SessionInfo = {
      id: 'session-a',
      title: 'Public conversation',
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
      sessionKind: 'conversation',
    }
    mocks.state.sessions = [publicSession]
    mocks.state.pendingUserQuestionQueue = {
      entries: {
        [clarificationId]: {
          key: clarificationId,
          sessionId: 'session-a',
          request,
        },
      },
      order: [clarificationId],
    }
    mountRuntime()

    expect(mocks.readRuntimeState().clarification).toMatchObject({ id: clarificationId })

    mocks.state.sessions = [{ ...publicSession, sessionKind: 'local_tool' }]

    expect(mocks.readRuntimeState().clarification).toBeNull()
  })
})
