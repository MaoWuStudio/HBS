// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { Plan } from '@shared/chat/workbenchProtocol'
import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  type SelectionAiPersistedDirectModelRunRequest,
} from '@shared/selection-ai/selectionAiPersistedRun'
import { resetPlanOperationOwnershipForTest } from '@/features/plan/planOperationOwnership'
import { initialState, useWorkbenchStore, type Workspace } from '@/store'
import { workbenchConnection } from './ipcConnection'
import {
  cancelPersistedSelectionAiRun,
  cancelSelectionAiRequest,
  compactContext,
  completePersistedSelectionAiRun,
  completeSelectionAiRequest,
  continueChatMessage,
  createPlan,
  requestPlanList,
  reservePersistedSelectionAiRun,
  respondToPlanApproval,
  sendChatMessage,
  sendPlanManage,
  sendPlanStepEdit,
  sendPlanStepMove,
  stopGeneration,
  type SelectionAiCompletionOptions,
} from './workbenchBridge'

const sessionWorkspace = vi.hoisted(() => ({
  ensureSessionWorkspace: vi.fn(async () => ({ path: 'D:/workspace/.worktrees/session-1' })),
}))

vi.mock('@/features/sessions/sessionWorkspace', () => sessionWorkspace)

const originalState = useWorkbenchStore.getState()

describe('workbench chat history ownership', () => {
  beforeEach(() => {
    useWorkbenchStore.setState({
      currentSessionId: 'another-session',
      currentWorkspace: { path: 'D:/workspace' } as never,
      sessions: [{
        id: 'session-1',
        title: 'History ownership',
        metadata: {},
      }] as never,
    })
  })

  afterEach(() => {
    useWorkbenchStore.setState(originalState, true)
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('provisions the active session workspace without sending Renderer path authority', async () => {
    useWorkbenchStore.setState({ currentSessionId: 'session-1' })
    const sendChat = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { workbench: { sendChat } })

    await sendChatMessage('session-1', 'current turn', {
      backendType: 'native_agent',
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: 'current-message',
        displayContent: 'current turn',
      },
    })

    expect(sessionWorkspace.ensureSessionWorkspace).toHaveBeenCalledOnce()
    expect(sessionWorkspace.ensureSessionWorkspace).toHaveBeenCalledWith('session-1', {
      announce: true,
      requireHostBinding: true,
    })
    expect(sendChat.mock.calls[0]?.[0]).not.toHaveProperty('cwd')
  })

  it('leaves canonical history reconstruction to Main', async () => {
    const loadMessagePage = vi.fn().mockResolvedValue({
      messages: [{ id: 'old-message-that-must-not-be-hydrated-by-renderer' }],
      hasMore: false,
    })
    const loadAgentProfiles = vi.fn()
    const listAssetManifests = vi.fn()
    const listMcpServerRuntimes = vi.fn()
    const updateSessionMeta = vi.fn()
    const sendChat = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', {
      workbench: {
        loadMessagePage,
        loadAgentProfiles,
        listAssetManifests,
        listMcpServerRuntimes,
        updateSessionMeta,
        sendChat,
      },
    })

    await sendChatMessage('session-1', 'current turn', {
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-test',
      thinkingTier: 'high',
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: 'current-message',
        displayContent: 'current turn',
      },
    })

    expect(loadMessagePage).not.toHaveBeenCalled()
    expect(loadAgentProfiles).not.toHaveBeenCalled()
    expect(listAssetManifests).not.toHaveBeenCalled()
    expect(listMcpServerRuntimes).not.toHaveBeenCalled()
    expect(updateSessionMeta).not.toHaveBeenCalled()
    expect(sendChat).toHaveBeenCalledTimes(1)
    const request = sendChat.mock.calls[0]?.[0] as Record<string, unknown>
    expect(request).not.toHaveProperty('history')
    expect(request).not.toHaveProperty('providerHistorySource')
    expect(request).not.toHaveProperty('cwd')
    expect(request).not.toHaveProperty('mcpServerAssets')
    expect(request).not.toHaveProperty('capabilityEntries')
    expect(request).not.toHaveProperty('reasoningConfig')
    expect(request).not.toHaveProperty('externalAgentConfig')
    expect(request).not.toHaveProperty('enableExtendedThinking')
    expect(request).not.toHaveProperty('thinkingBudget')
    expect(request).not.toHaveProperty('modelReasoningCapability')
    expect(request.thinkingTier).toBe('high')
    expect(request).not.toHaveProperty('rawUserContent')
    expect(request).not.toHaveProperty('userMessageId')
    expect(request.userTurn).toEqual({
      version: 1,
      messageId: 'current-message',
      displayContent: 'current turn',
    })
  })

  it('waits for the side session worktree binding before background send without activating that session', async () => {
    let completeBinding!: (value: { path: string }) => void
    sessionWorkspace.ensureSessionWorkspace.mockImplementationOnce(
      () => new Promise((resolve) => { completeBinding = resolve }),
    )
    const sendChat = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { workbench: { sendChat } })

    const sending = sendChatMessage('session-1', 'side request', {
      backendType: 'native_agent',
      userTurn: { version: 1, messageId: 'side-user', displayContent: 'side request' },
    })
    expect(sessionWorkspace.ensureSessionWorkspace).toHaveBeenCalledWith('session-1', {
      announce: true,
      requireHostBinding: true,
    })
    expect(sendChat).not.toHaveBeenCalled()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('another-session')

    completeBinding({ path: 'D:/workspace/.worktrees/session-1' })
    await sending

    expect(sendChat).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      userTurn: { version: 1, messageId: 'side-user', displayContent: 'side request' },
    }))
    expect(sendChat.mock.calls[0]?.[0]).not.toHaveProperty('cwd')
    expect(sendChat.mock.calls[0]?.[0]).not.toHaveProperty('thinkingTier')
    expect(useWorkbenchStore.getState().currentSessionId).toBe('another-session')
  })

  it('forwards requested tools as intent without creating a Renderer router lease', async () => {
    const updateSessionMeta = vi.fn()
    const sendChat = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { workbench: { updateSessionMeta, sendChat } })

    await sendChatMessage('session-1', '把长文档按章拆分并导出 markdown', {
      backendType: 'native_agent',
      allowedTools: ['file_read', 'file_read'],
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: 'tool-intent-message',
        displayContent: '把长文档按章拆分并导出 markdown',
      },
    })

    expect(updateSessionMeta).not.toHaveBeenCalled()
    expect(sendChat.mock.calls[0]?.[0]).toMatchObject({
      backendType: 'native_agent',
      allowedTools: ['file_read', 'file_read'],
    })
    expect(sendChat.mock.calls[0]?.[0]).not.toHaveProperty('agentToolDomains')
  })

  it('forwards new-turn attachments without legacy duplicates and skips bytes for durable user rows', async () => {
    const sendChat = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { workbench: { sendChat } })

    await sendChatMessage('session-1', 'provider-visible prompt', {
      backendType: 'native_agent',
      userTurn: {
        version: 1,
        messageId: 'draft-message',
        displayContent: 'display text',
        attachments: [{
          type: 'image',
          name: 'map.png',
          content: 'cG5n',
          mimeType: 'image/png',
        }],
      },
      conversationContext: {
        version: 1,
        channel: 'general.chat',
        surface: 'full-chat',
        lifecycle: { kind: 'session' },
        createdAt: '2026-08-28T00:00:00.000Z',
        updatedAt: '2026-08-28T00:00:00.000Z',
      },
    })

    const firstRequest = sendChat.mock.calls[0]?.[0] as Record<string, unknown>
    expect(firstRequest.userTurn).toEqual({
      version: 1,
      messageId: 'draft-message',
      displayContent: 'display text',
      attachments: [{
        type: 'image',
        name: 'map.png',
        content: 'cG5n',
        mimeType: 'image/png',
      }],
    })
    expect(firstRequest).not.toHaveProperty('rawUserContent')
    expect(firstRequest).not.toHaveProperty('userMessageId')
    expect(firstRequest).not.toHaveProperty('attachments')
    expect(firstRequest).toHaveProperty('capturedContext')

    await sendChatMessage('session-1', 'resend', {
      backendType: 'native_agent',
      userMessageId: 'existing-user-row',
      attachments: [{
        type: 'file',
        name: 'notes.txt',
        content: 'bm90ZXM=',
        mimeType: 'text/plain',
      }],
    })

    expect(sendChat.mock.calls[1]?.[0]).toMatchObject({ userMessageId: 'existing-user-row' })
    expect(sendChat.mock.calls[1]?.[0]).not.toHaveProperty('attachments')
  })

  it('rejects an interactive send when Main rejects admission or the bridge is unavailable', async () => {
    const sendChat = vi.fn().mockResolvedValue({
      ok: false,
      errorCode: 'chat_dispatch_invalid_request',
      errorMessage: 'durable user turn is missing',
    })
    vi.stubGlobal('window', { workbench: { sendChat } })

    await expect(sendChatMessage('session-1', 'current turn', {
      backendType: 'native_agent',
      userMessageId: 'current-message',
    })).rejects.toThrow('durable user turn is missing')

    vi.stubGlobal('window', {})
    await expect(sendChatMessage('session-1', 'current turn', {
      backendType: 'native_agent',
      userMessageId: 'current-message',
    })).rejects.toThrow('Chat IPC bridge is unavailable')
  })

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'rejects the %s external Agent before workspace or IPC side effects',
    async (backendType) => {
      useWorkbenchStore.setState({ currentSessionId: 'session-1' })
      const sendChat = vi.fn().mockResolvedValue({ ok: true })
      vi.stubGlobal('window', { workbench: { sendChat } })

      const forgedOptions = {
        backendType,
        userMessageId: 'current-message',
      } as unknown as Parameters<typeof sendChatMessage>[2]
      await expect(sendChatMessage('session-1', 'current turn', forgedOptions))
        .rejects.toThrow('HBS chat accepts direct model transports only.')

      expect(sessionWorkspace.ensureSessionWorkspace).not.toHaveBeenCalled()
      expect(sendChat).not.toHaveBeenCalled()
    },
  )

  it('sends continuation and stop through typed preload methods and avoids stop-all on missing session', async () => {
    const continueChat = vi.fn().mockResolvedValue({ ok: true })
    const stopChat = vi.fn().mockResolvedValue({ ok: true, historyMutations: [] })
    vi.stubGlobal('window', { workbench: { continueChat, stopChat } })

    await continueChatMessage('session-1', 'assistant-1', { continuationReason: 'manual' })
    stopGeneration('session-1')

    expect(continueChat).toHaveBeenCalledWith({
      sessionId: 'session-1',
      continuationMessageId: 'assistant-1',
      continuationReason: 'manual',
      continuationMode: 'append',
    })
    expect(stopChat).toHaveBeenCalledWith('session-1')

    stopChat.mockClear()
    useWorkbenchStore.setState({ currentSessionId: null })
    stopGeneration()
    expect(stopChat).not.toHaveBeenCalled()
  })

  it('propagates continuation IPC failures and distinguishes unstarted rejections from completed outcomes', async () => {
    const continueChat = vi.fn()
      .mockRejectedValueOnce(new Error('continuation failed'))
      .mockResolvedValueOnce({
        ok: false,
        errorCode: 'chat_continuation_unavailable',
        errorMessage: 'checkpoint expired',
      })
      .mockResolvedValueOnce({
        ok: false,
        completed: true,
        outcome: {
          status: 'incomplete',
          reason: 'provider_activity_interrupted',
          message: '[google_http_403] Permission denied',
          retryable: true,
        },
        errorCode: 'provider_activity_interrupted',
        errorMessage: '[google_http_403] Permission denied',
      })
    vi.stubGlobal('window', { workbench: { continueChat } })

    await expect(continueChatMessage('session-1', 'assistant-1')).rejects.toThrow('continuation failed')
    await expect(continueChatMessage('session-1', 'assistant-1', {
      continuationReason: 'error_recover',
    })).rejects.toThrow('checkpoint expired')
    await expect(continueChatMessage('session-1', 'assistant-1', {
      continuationReason: 'error_recover',
    })).resolves.toMatchObject({
      ok: false,
      completed: true,
      outcome: { status: 'incomplete', reason: 'provider_activity_interrupted' },
    })
  })
})

describe('workbench context compaction transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('forwards the exact Main compaction result and rejects when unavailable', async () => {
    const result = {
      status: 'compacted' as const,
      sourceTokens: 8_000,
      replacementTokens: 1_500,
      savedTokens: 6_500,
      checkpointId: 'checkpoint-8',
    }
    const request = vi.fn().mockResolvedValue(result)
    vi.stubGlobal('window', { workbench: { compactContext: request } })

    await expect(compactContext({ sessionId: 'session-8', mode: 'commit' })).resolves.toEqual(result)
    expect(request).toHaveBeenCalledWith({ sessionId: 'session-8', mode: 'commit' })

    vi.stubGlobal('window', {})
    await expect(compactContext({ sessionId: 'session-1', mode: 'commit' }))
      .rejects.toThrow('Context compaction bridge is unavailable.')
  })
})

describe('Plan command ownership', () => {
  const workspace: Workspace = {
    id: 'workspace-owner',
    name: 'Owner workspace',
    path: 'D:\\projects\\owner',
    branch: 'main',
  }
  const session: SessionInfo = {
    id: 'session-owner',
    title: 'Owner session',
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    metadata: {
      preferredWorkspaceId: workspace.id,
      preferredProjectPath: workspace.path,
    },
  }
  const plan: Plan = {
    id: 'plan-owner',
    title: 'Owner plan',
    status: 'active',
    steps: [],
    progress: 0,
    createdAt: 1,
    updatedAt: 1,
    sessionId: session.id,
    projectPath: workspace.path,
  }

  beforeEach(() => {
    resetPlanOperationOwnershipForTest()
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [session],
      currentSessionId: session.id,
      workspaces: [workspace],
      currentWorkspace: workspace,
      currentPlan: plan,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    useWorkbenchStore.getState().reset()
  })

  it('binds create/list/focus/manage/step/reorder/approval commands with operation ownership', () => {
    const send = vi.spyOn(workbenchConnection, 'send').mockResolvedValue(undefined)

    createPlan('Created', [], undefined, 'session', session.id, workspace.path)
    requestPlanList(session.id, 'session')
    requestPlanList(session.id, 'session', plan.id)
    sendPlanManage(plan.id, 'pause')
    sendPlanStepEdit(plan.id, 'step-1', 'title', 'Renamed')
    sendPlanStepMove(plan.id, 'step-1', null, 0)
    respondToPlanApproval(plan.id, true)

    expect(send.mock.calls.map(([message]) => {
      const record = message as unknown as Record<string, unknown>
      const operationOwner = record.operationOwner as Record<string, unknown>
      return {
        type: record.type,
        kind: operationOwner.kind,
        sessionId: operationOwner.sessionId,
        projectPath: operationOwner.projectPath,
        operationId: operationOwner.operationId,
      }
    })).toEqual([
      expect.objectContaining({ type: 'plan_create', kind: 'create' }),
      expect.objectContaining({ type: 'plan_list_request', kind: 'list' }),
      expect.objectContaining({ type: 'plan_list_request', kind: 'focus' }),
      expect.objectContaining({ type: 'plan_manage', kind: 'manage' }),
      expect.objectContaining({ type: 'plan_step_edit', kind: 'step' }),
      expect.objectContaining({ type: 'plan_step_move', kind: 'reorder' }),
      expect.objectContaining({ type: 'plan_approval_response', kind: 'approval' }),
    ])
    for (const [message] of send.mock.calls) {
      expect(message).toEqual(expect.objectContaining({
        operationOwner: expect.objectContaining({
          sessionId: session.id,
          projectPath: workspace.path,
          operationId: expect.any(String),
          generation: expect.any(Number),
        }),
      }))
    }
  })
})

describe('Selection AI renderer bridge', () => {
  const IDENTITY = {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    requestId: '11111111-1111-4111-8111-111111111111',
    newSessionId: '22222222-2222-4222-8222-222222222222',
  } as const

  function persistedRequest(): SelectionAiPersistedDirectModelRunRequest {
    return {
      ...IDENTITY,
      runId: 'run-1',
      surface: 'documents',
      outputMode: 'replacement',
      routeRequest: {
        backendType: 'native_agent',
        apiProvider: 'openai',
        thinkingTier: 'off',
      },
      selection: { text: 'old text', blockIds: ['block-1'] },
      modelInput: { userPrompt: 'Rewrite this text.' },
      context: { kind: 'documents', documentPath: 'notes/a.md' },
    }
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('projects only typed intent for direct requests and cancels by exact correlation id', async () => {
    const sendSpy = vi.spyOn(workbenchConnection, 'send')
    const completeSelectionAi = vi.fn(async (_request: unknown) => ({ ok: true, completed: true }))
    const stopChat = vi.fn(async (_sessionId?: string) => ({ ok: true }))
    vi.stubGlobal('window', { workbench: { completeSelectionAi, stopChat } })

    const input = {
      requestId: 'selection-request-1',
      surface: 'skill',
      outputMode: 'answer',
      userPrompt: 'Explain this Skill text.',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'high',
      systemPrompt: 'forged Renderer system prompt',
      cwd: 'C:\\forged',
      modelLabel: 'forged model label',
      providerLabel: 'forged provider label',
    } as SelectionAiCompletionOptions & Record<string, unknown>

    await expect(completeSelectionAiRequest(input)).resolves.toMatchObject({ ok: true })
    const wireRequest = completeSelectionAi.mock.calls[0]![0] as Record<string, unknown>
    expect(wireRequest).toMatchObject({
      requestId: 'selection-request-1',
      surface: 'skill',
      outputMode: 'answer',
      userPrompt: 'Explain this Skill text.',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'high',
    })
    expect(wireRequest).not.toHaveProperty('systemPrompt')
    expect(wireRequest).not.toHaveProperty('cwd')
    expect(wireRequest).not.toHaveProperty('modelLabel')
    expect(wireRequest).not.toHaveProperty('providerLabel')
    expect(wireRequest).not.toHaveProperty('reasoningConfig')
    expect(wireRequest).not.toHaveProperty('externalAgentConfig')

    cancelSelectionAiRequest('selection-request-1')
    expect(stopChat).toHaveBeenCalledExactlyOnceWith('selection-request-1')
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('forwards strict persisted run requests, builds typed cancellations, and fails when reservation is unavailable', async () => {
    const reserve = vi.fn(async () => IDENTITY)
    const complete = vi.fn(async () => ({
      ...IDENTITY,
      runId: 'run-1',
      executionSessionId: IDENTITY.newSessionId,
      status: 'completed' as const,
      normalizedResultText: 'new text',
    }))
    const cancel = vi.fn(async () => ({
      ...IDENTITY,
      runId: 'run-1',
      executionSessionId: IDENTITY.newSessionId,
      status: 'cancelled' as const,
      reasonCode: 'selection_ai_cancelled' as const,
    }))
    vi.stubGlobal('window', {
      workbench: {
        reservePersistedSelectionAiRun: reserve,
        completePersistedSelectionAiRun: complete,
        cancelPersistedSelectionAiRun: cancel,
      },
    })

    await expect(reservePersistedSelectionAiRun()).resolves.toEqual(IDENTITY)
    const strictRequest = persistedRequest()
    await completePersistedSelectionAiRun(strictRequest)
    expect(complete).toHaveBeenCalledWith(strictRequest)
    await cancelPersistedSelectionAiRun({
      requestId: IDENTITY.requestId,
      executionSessionId: IDENTITY.newSessionId,
      runId: 'run-1',
    })
    expect(cancel).toHaveBeenCalledWith({
      schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
      requestId: IDENTITY.requestId,
      executionSessionId: IDENTITY.newSessionId,
      runId: 'run-1',
    })

    vi.stubGlobal('window', {
      workbench: { reservePersistedSelectionAiRun: vi.fn(async () => null) },
    })
    await expect(reservePersistedSelectionAiRun()).rejects.toThrow(
      'Persisted Selection AI identity capacity is unavailable.',
    )
  })
})
