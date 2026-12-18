// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  PatchSessionStateCommandResult,
  RendererSafeSessionMetadata,
} from '@shared/chat/sessionHostCommands'
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { Plan } from '@shared/chat/workbenchProtocol'
import type { AgentManagementChanged } from '@shared/contracts/agentManagement'
import { buildClarificationResult, type ClarificationRequest } from '@shared/tools/clarification'
import type { SessionWorkContext } from '@shared/workspace/workContext'
import type { BackendType, ModelOption } from '@/app/workbenchStoreTypes'
import {
  createEmptyPendingClarificationQueue,
  pendingClarificationKey,
} from '@/features/chat/turn-control/pendingClarificationQueue'
import {
  beginPlanOperation,
  classifyPlanOperationResponse,
  PLAN_OPERATION_OWNER_TARGET_LIMIT,
  resetPlanOperationOwnershipForTest,
  type PlanOperationStateSnapshot,
} from '@/features/plan/planOperationOwnership'
import { projectAgentConfigurationChange } from './agentConfigurationProjection'
import { initialState, type Workspace, useWorkbenchStore } from './index'
import {
  createModelSelectionCoordinator,
  type ModelSelectionCoordinatorState,
  type ModelSelectionCoordinatorStatePatch,
  type ModelSelectionPersistInput,
} from './modelSelectionCoordinator'
import { buildRendererSessionMetadataPatch } from './sessionMetadataPatch'
import {
  deriveRecoveredWorksurfaceState,
  PREFERRED_CHAT_MESSAGE_FOCUS_KEY,
  PREFERRED_SESSION_FOCUS_KEY,
} from './sessionWorksurfaceState'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('model selection coordinator', () => {
  function chatModel(modelId: string, providerId = 'openai'): ModelOption {
    return {
      id: `api_${providerId}::${modelId}`,
      modelId,
      name: `Model ${modelId}`,
      provider: providerId,
      providerId,
      channelName: `${providerId} API`,
      channelType: 'api',
      backendType: 'native_agent',
      available: true,
    }
  }

  function session(id: string, metadata: Record<string, unknown> | null = { preserved: id }): SessionInfo {
    return { id, title: id, createdAt: 1, updatedAt: 1, messageCount: 0, metadata }
  }

  function persisted(
    sessionId: string,
    updatedAt: number,
    metadata: RendererSafeSessionMetadata | null,
  ): PatchSessionStateCommandResult {
    return { sessionId, updatedAt, metadata }
  }

  function harness(input?: Readonly<{
    currentSessionId?: string | null
    sessions?: SessionInfo[]
    selectedModel?: string
    selectedBackendType?: BackendType
    availableModels?: ModelOption[]
  }>) {
    const original = chatModel('original')
    let epoch = 1
    let state: ModelSelectionCoordinatorState = {
      currentSessionId: input?.currentSessionId === undefined ? 'session-a' : input.currentSessionId,
      sessions: input?.sessions ?? [session('session-a')],
      selectedModel: input?.selectedModel ?? original.id,
      selectedBackendType: input?.selectedBackendType ?? original.backendType,
      availableModels: input?.availableModels ?? [original],
    }
    const persist = vi.fn<(
      input: ModelSelectionPersistInput,
    ) => Promise<PatchSessionStateCommandResult | null>>(async () => {
      throw new Error('Unexpected persistence call')
    })
    const coordinator = createModelSelectionCoordinator({
      get: () => state,
      set: (patch: ModelSelectionCoordinatorStatePatch) => {
        state = { ...state, ...patch }
      },
      resolveModelOption: (models, modelId, backendType) => models.find((model) => (
        model.backendType === backendType
        && (model.id === modelId || model.modelId === modelId)
      )),
      persist,
      sessionEpoch: () => epoch,
    })

    return {
      coordinator,
      persist,
      original,
      get state() { return state },
      update(patch: Partial<ModelSelectionCoordinatorState>) { state = { ...state, ...patch } },
      advanceSessionEpoch() { epoch += 1 },
    }
  }

  it('reconciles Host model selections against late manual saves, background sessions, queued intents, and chat activity', async () => {
    const manual = chatModel('manual')
    const h = harness({ availableModels: [manual] })
    const saving = deferred<PatchSessionStateCommandResult | null>()
    h.persist.mockReturnValue(saving.promise)
    const pending = h.coordinator.select({ modelId: manual.id })
    await Promise.resolve()
    h.coordinator.acceptHostSelection({
      sessionId: 'session-a', provider: 'local', model: 'small', selectionId: 'api_local::small', updatedAt: 100,
    })
    saving.resolve(persisted('session-a', 99, { preferredModelId: manual.id }))
    expect(await pending).toBe('superseded')
    expect(h.state.selectedModel).toBe('api_local::small')
    expect(h.state.sessions[0]?.metadata).toMatchObject({
      preserved: 'session-a', preferredModelId: 'api_local::small', preferredApiProvider: 'local',
    })

    const bg = harness({ sessions: [session('session-a'), session('session-b')] })
    bg.coordinator.acceptHostSelection({
      sessionId: 'session-b', provider: 'local', model: 'small', selectionId: 'api_local::small', updatedAt: 10,
    })
    expect(bg.state.selectedModel).toBe(bg.original.id)
    expect(bg.state.sessions[1]?.model).toBe('api_local::small')
    expect(bg.persist).not.toHaveBeenCalled()

    const q = harness({ availableModels: [manual] })
    const queued = q.coordinator.select({ modelId: manual.id })
    q.coordinator.acceptHostSelection({
      sessionId: 'session-a', provider: 'local', model: 'small', selectionId: 'api_local::small', updatedAt: 10,
    })
    expect(await queued).toBe('superseded')
    expect(q.persist).not.toHaveBeenCalled()
    q.persist.mockResolvedValue(persisted('session-a', 200, { preferredModelId: manual.id }))
    expect(await q.coordinator.select({ modelId: manual.id })).toBe('selected')
    expect(q.state.selectedModel).toBe(manual.id)
    q.coordinator.acceptHostSelection({
      sessionId: 'session-a', provider: 'local', model: 'small', selectionId: 'api_local::small', updatedAt: 150,
    })
    expect(q.state.selectedModel).toBe(manual.id)
    expect(q.state.sessions[0]?.updatedAt).toBe(200)

    const active = harness({ sessions: [{ ...session('session-a'), updatedAt: 300 }] })
    active.coordinator.acceptHostSelection({
      sessionId: 'session-a', provider: 'local', model: 'small', selectionId: 'api_local::small', updatedAt: 150,
    })
    expect(active.state.selectedModel).toBe('api_local::small')
    expect(active.state.sessions[0]?.updatedAt).toBe(300)
  })

  it('preserves exact-catalog and raw-pair selection with or without an active session', async () => {
    const available = chatModel('available')
    const unavailable = { ...chatModel('unavailable'), available: false }
    const cli: ModelOption = { ...chatModel('cli'), id: 'codex::cli', channelType: 'cli', backendType: 'codex' }
    const draft = harness({ currentSessionId: null, sessions: [], availableModels: [available, unavailable, cli] })

    await expect(draft.coordinator.select({ modelId: 'missing' })).resolves.toBe('unavailable')
    await expect(draft.coordinator.select({ modelId: unavailable.id })).resolves.toBe('selected')
    await expect(draft.coordinator.select({ modelId: cli.id })).resolves.toBe('selected')
    await expect(draft.coordinator.select({ modelId: available.id })).resolves.toBe('selected')
    await expect(draft.coordinator.selectConfirmed({ modelId: cli.id })).resolves.toBe('selected')
    await expect(draft.coordinator.selectPair({ modelId: 'legacy-raw-model', backendType: 'codex' })).resolves.toBe('selected')
    expect(draft.state.selectedModel).toBe('legacy-raw-model')
    expect(draft.state.selectedBackendType).toBe('codex')
    expect(draft.persist).not.toHaveBeenCalled()

    const aliased = chatModel('aliased', 'provider-a')
    const bound = harness({ availableModels: [aliased] })
    bound.persist.mockImplementation(async (input) => persisted(input.sessionId, 2, input.next as RendererSafeSessionMetadata))
    await expect(bound.coordinator.selectPair({ modelId: aliased.modelId, backendType: aliased.backendType })).resolves.toBe('selected')
    expect(bound.state.selectedModel).toBe(aliased.modelId)
    expect(bound.persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      next: expect.objectContaining({
        preferredModelId: aliased.id,
        preferredApiProvider: aliased.providerId,
        preferredModelLabel: aliased.name,
        preferredProviderLabel: aliased.channelName,
      }),
    }))
  })

  it('publishes confirmed selections only after Main accepts and restores last Main-accepted choice on failure', async () => {
    const accepted = chatModel('accepted')
    const rejected = chatModel('rejected')
    const acceptedResult = deferred<PatchSessionStateCommandResult>()
    const rejectedResult = deferred<PatchSessionStateCommandResult>()
    const test = harness({ availableModels: [chatModel('original'), accepted, rejected] })
    test.persist
      .mockImplementationOnce(() => acceptedResult.promise)
      .mockImplementationOnce(() => rejectedResult.promise)

    const first = test.coordinator.selectConfirmed({ modelId: accepted.id })
    const second = test.coordinator.selectConfirmed({ modelId: rejected.id })
    await vi.waitFor(() => expect(test.persist).toHaveBeenCalledOnce())
    expect(test.state.selectedModel).toBe(test.original.id)

    acceptedResult.resolve(persisted('session-a', 2, { preferredModelId: accepted.id }))
    await expect(first).resolves.toBe('superseded')
    await vi.waitFor(() => expect(test.persist).toHaveBeenCalledTimes(2))
    expect(test.state.selectedModel).toBe(test.original.id)

    rejectedResult.reject(new Error('Main unavailable'))
    await expect(second).resolves.toBe('unavailable')
    expect(test.state.selectedModel).toBe(accepted.id)
    expect(test.state.sessions[0]).toMatchObject({ model: accepted.id, backendType: accepted.backendType })
  })

  it('serializes persistence against the preceding Main baseline and isolates cross-session switches', async () => {
    const firstModel = chatModel('first', 'one')
    const secondModel = chatModel('second', 'two')
    const firstResult = deferred<PatchSessionStateCommandResult>()
    const secondResult = deferred<PatchSessionStateCommandResult>()
    const test = harness({
      sessions: [session('session-a', {
        preserved: 'initial',
        sessionExecutionRouteV1: { version: 1, model: 'stale' },
      }), session('session-b', { untouched: true })],
      availableModels: [firstModel, secondModel],
    })
    test.persist
      .mockImplementationOnce(() => firstResult.promise)
      .mockImplementationOnce(() => secondResult.promise)

    const firstSelection = test.coordinator.select({ modelId: firstModel.id })
    const secondSelection = test.coordinator.select({ modelId: secondModel.id })
    await vi.waitFor(() => expect(test.persist).toHaveBeenCalledTimes(1))
    expect(test.persist.mock.calls[0]?.[0].next).not.toHaveProperty('sessionExecutionRouteV1')

    const firstAuthority = { preserved: 'initial', concurrentMainField: 'retained', preferredModelId: firstModel.id }
    firstResult.resolve(persisted('session-a', 2, firstAuthority))
    await expect(firstSelection).resolves.toBe('superseded')
    await vi.waitFor(() => expect(test.persist).toHaveBeenCalledTimes(2))
    expect(test.persist.mock.calls[1]?.[0].previous).toEqual(firstAuthority)

    const secondAuthority = { ...firstAuthority, preferredModelId: secondModel.id, preferredApiProvider: 'two' }
    secondResult.resolve(persisted('session-a', 3, secondAuthority))
    await expect(secondSelection).resolves.toBe('selected')
    expect(test.state.sessions[0]).toMatchObject({ id: 'session-a', updatedAt: 3, model: secondModel.id, metadata: secondAuthority })

    const switchPending = deferred<PatchSessionStateCommandResult>()
    test.persist.mockImplementationOnce(() => switchPending.promise)
      .mockImplementationOnce(async (input) => persisted(input.sessionId, 6, input.next as RendererSafeSessionMetadata))
    const returning = test.coordinator.select({ modelId: firstModel.id })
    await vi.waitFor(() => expect(test.persist).toHaveBeenCalledTimes(3))
    test.advanceSessionEpoch()
    test.update({ currentSessionId: 'session-b', selectedModel: test.original.id })
    test.advanceSessionEpoch()
    test.update({ currentSessionId: 'session-a' })
    const finalSelection = test.coordinator.select({ modelId: secondModel.id })
    switchPending.resolve(persisted('session-a', 5, { retainedFromFirstMainResponse: true, preferredModelId: firstModel.id }))
    await expect(returning).resolves.toBe('superseded')
    await expect(finalSelection).resolves.toBe('selected')
    expect(test.persist.mock.calls[3]?.[0].previous).toEqual({
      retainedFromFirstMainResponse: true,
      preferredModelId: firstModel.id,
    })
    expect(test.state.sessions.find((item) => item.id === 'session-b')?.metadata).toEqual({ untouched: true })
  })

  it('handles disappeared targets, selective rollbacks, and empty or mismatched Main responses', async () => {
    const firstModel = chatModel('first')
    const secondModel = chatModel('second')
    const pending = deferred<PatchSessionStateCommandResult>()
    const disappeared = harness({ availableModels: [chatModel('original'), firstModel] })
    disappeared.persist.mockReturnValue(pending.promise)
    const disappearedSel = disappeared.coordinator.select({ modelId: firstModel.id })
    await vi.waitFor(() => expect(disappeared.persist).toHaveBeenCalledOnce())
    disappeared.update({ availableModels: [disappeared.original] })
    pending.resolve(persisted('session-a', 2, { preferredModelId: firstModel.id }))
    await expect(disappearedSel).resolves.toBe('unavailable')
    expect(disappeared.state.selectedModel).toBe(firstModel.id)

    const firstFailure = deferred<PatchSessionStateCommandResult>()
    const rollback = harness({ availableModels: [chatModel('original'), firstModel, secondModel] })
    rollback.persist
      .mockImplementationOnce(() => firstFailure.promise)
      .mockImplementationOnce(async (input) => persisted(input.sessionId, 3, input.next as RendererSafeSessionMetadata))
    const failedSel = rollback.coordinator.select({ modelId: firstModel.id })
    await vi.waitFor(() => expect(rollback.persist).toHaveBeenCalledOnce())
    const newerSel = rollback.coordinator.select({ modelId: secondModel.id })
    firstFailure.reject(new Error('Main unavailable'))
    await expect(failedSel).resolves.toBe('unavailable')
    await expect(newerSel).resolves.toBe('selected')
    expect(rollback.state.selectedModel).toBe(secondModel.id)

    rollback.persist.mockResolvedValueOnce(null)
    await expect(rollback.coordinator.select({ modelId: firstModel.id })).resolves.toBe('unavailable')
    expect(rollback.state.selectedModel).toBe(secondModel.id)

    rollback.persist.mockResolvedValueOnce(persisted('session-b', 4, {}))
    await expect(rollback.coordinator.select({ modelId: firstModel.id })).resolves.toBe('unavailable')
    expect(rollback.state.selectedModel).toBe(secondModel.id)
  })
})

describe('workbench workspace, plan, and clarification domain actions', () => {
  const workspace: Workspace = { id: 'workspace-selected', name: 'Selected workspace', path: 'D:\\workspace\\selected', branch: 'main' }
  const session: SessionInfo = { id: 'session-current', title: 'Current conversation', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: {} }
  const workContext: SessionWorkContext = {
    runPosture: 'external-project',
    workspaceBinding: { workspaceId: workspace.id, kind: 'external-folder', name: workspace.name, rootPath: workspace.path },
  }
  const resolveWorkspaceWorkContext = vi.fn()
  const patchSessionState = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    resolveWorkspaceWorkContext.mockResolvedValue(workContext)
    patchSessionState.mockResolvedValue({ sessionId: session.id, updatedAt: 2, metadata: {} })
    vi.stubGlobal('window', { workbench: { resolveWorkspaceWorkContext, patchSessionState } })
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [session],
      currentSessionId: session.id,
      currentWorkspace: null,
      workspaces: [workspace],
      pendingUserQuestionQueue: createEmptyPendingClarificationQueue(),
      pendingUserQuestion: null,
    })
  })

  afterEach(() => {
    useWorkbenchStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('resolves work context when persisting workspace preference and skips rebinding when persistence is disabled', async () => {
    useWorkbenchStore.getState().setCurrentWorkspace(workspace, { persistSessionPreference: true })
    expect(resolveWorkspaceWorkContext).toHaveBeenCalledExactlyOnceWith(workspace)
    await vi.waitFor(() => expect(useWorkbenchStore.getState().sessions[0]?.workContext).toEqual(workContext))
    expect(patchSessionState).toHaveBeenCalledTimes(2)

    resolveWorkspaceWorkContext.mockClear()
    patchSessionState.mockClear()
    const chatWorkspace: Workspace = { id: 'workspace-chat', name: 'Chat workspace', path: 'D:\\workspace\\chat', branch: 'main' }
    const sessionWorktree: Workspace = {
      id: 'workspace-chat-worktree', name: 'Chat worktree', path: 'D:\\workspace\\chat-worktree',
      branch: 'feature/session-current', kind: 'worktree', baseWorkspaceId: chatWorkspace.id,
      basePath: chatWorkspace.path, sessionId: session.id,
    }
    const activeMetadata = { workspaceId: chatWorkspace.id, marker: 'preserve-me' }
    useWorkbenchStore.setState({
      sessions: [{ ...session, metadata: activeMetadata, workContext }],
      currentWorkspace: chatWorkspace,
      workspaces: [chatWorkspace, workspace],
      sessionWorktrees: { [session.id]: sessionWorktree },
    })

    for (const browsingTarget of [workspace, { ...chatWorkspace, branch: 'refreshed-branch', changedFiles: 3 }]) {
      useWorkbenchStore.getState().setCurrentWorkspace(browsingTarget, { persistSessionPreference: false })
      const state = useWorkbenchStore.getState()
      expect(state.currentWorkspace).toBe(browsingTarget)
      expect(state.sessions[0]?.metadata).toEqual(activeMetadata)
      expect(state.sessions[0]?.workContext).toBe(workContext)
      expect(state.sessionWorktrees[session.id]).toBe(sessionWorktree)
    }
    expect(resolveWorkspaceWorkContext).not.toHaveBeenCalled()
    expect(patchSessionState).not.toHaveBeenCalled()

    useWorkbenchStore.getState().setCurrentWorkspace(workspace)
    expect(resolveWorkspaceWorkContext).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(patchSessionState).toHaveBeenCalledTimes(1))
  })

  it('keeps message updates from manufacturing summaries or rewriting historical metadata', () => {
    const metadata = {
      summary: 'User-owned summary',
      taskDescription: 'User-owned task',
      status: 'active',
      memoryLayerHint: 'core',
      sessionContextAiProjection: { version: 1, updatedAt: 1, summary: 'Retired summary', notes: ['retired note'] },
      unknownHistoricalField: { keep: true },
    }
    const before = structuredClone(metadata)
    useWorkbenchStore.setState({ sessions: [{ ...session, metadata }] })
    useWorkbenchStore.getState().setMessages([
      { id: 'user', role: 'user', content: 'A new question', timestamp: 1, isComplete: true },
      { id: 'assistant', role: 'assistant', content: 'A new answer that must remain in the transcript.', timestamp: 2, isComplete: true },
    ])
    expect(useWorkbenchStore.getState().sessions[0]?.metadata).toEqual(before)
    expect(useWorkbenchStore.getState().messages.at(-1)?.content).toBe('A new answer that must remain in the transcript.')
    expect(patchSessionState).not.toHaveBeenCalled()
  })

  it('does not let a late clear for session A delete session B mounted Plan', () => {
    resetPlanOperationOwnershipForTest()
    const workspaceA: Workspace = { id: 'workspace-a', name: 'Workspace A', path: 'D:\\projects\\a', branch: 'main' }
    const workspaceB: Workspace = { id: 'workspace-b', name: 'Workspace B', path: 'D:\\projects\\b', branch: 'main' }
    const planA: Plan = {
      id: 'plan-a', title: 'Plan A', status: 'active', steps: [], progress: 0,
      createdAt: 1, updatedAt: 1, sessionId: 'session-a', projectPath: workspaceA.path,
    }
    const planB: Plan = {
      id: 'plan-b', title: 'Plan B', status: 'active', steps: [], progress: 0,
      createdAt: 1, updatedAt: 1, sessionId: 'session-b', projectPath: workspaceB.path,
    }
    const sessionA: SessionInfo = {
      id: 'session-a', title: 'Session A', createdAt: 1, updatedAt: 1, messageCount: 0,
      metadata: {
        preferredWorkspaceId: workspaceA.id, preferredProjectPath: workspaceA.path,
        sessionCurrentPlanMount: { version: 1, updatedAt: 1, plan: planA },
      },
    }
    const sessionB: SessionInfo = {
      id: 'session-b', title: 'Session B', createdAt: 1, updatedAt: 1, messageCount: 0,
      metadata: {
        preferredWorkspaceId: workspaceB.id, preferredProjectPath: workspaceB.path,
        sessionCurrentPlanMount: { version: 1, updatedAt: 1, plan: planB },
      },
    }
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [sessionA, sessionB],
      currentSessionId: sessionB.id,
      currentWorkspace: workspaceB,
      workspaces: [workspaceA, workspaceB],
      currentPlan: planB,
    })

    const ownerA = beginPlanOperation(useWorkbenchStore.getState(), { kind: 'manage', planId: planA.id, sessionId: sessionA.id, projectPath: workspaceA.path })
    const ownerB = beginPlanOperation(useWorkbenchStore.getState(), { kind: 'focus', planId: planB.id, sessionId: sessionB.id, projectPath: workspaceB.path })

    useWorkbenchStore.getState().updatePlanFromServer({
      steps: [{ id: 'step-b', index: 0, title: 'B survives', status: 'in_progress' }],
      metadata: {
        id: planB.id, title: planB.title, createdAt: new Date(1).toISOString(), updatedAt: new Date(2).toISOString(),
        scope: 'session', status: 'active', source: 'user_created', sessionId: sessionB.id, projectPath: workspaceB.path,
      },
    }, ownerB)
    useWorkbenchStore.getState().updatePlanFromServer({ steps: [] }, ownerA)

    const state = useWorkbenchStore.getState()
    expect(state.currentSessionId).toBe(sessionB.id)
    expect(state.currentPlan?.id).toBe(planB.id)
    expect(state.currentPlan?.steps[0]?.title).toBe('B survives')
    expect(state.sessions.find((candidate) => candidate.id === sessionA.id)?.metadata).not.toHaveProperty('sessionCurrentPlanMount')
    expect(state.sessions.find((candidate) => candidate.id === sessionB.id)?.metadata).toHaveProperty('sessionCurrentPlanMount.plan.id', planB.id)
  })

  it('queues pending clarifications per session, advances on removal, and isolates results for reused request ids', () => {
    const clarification = (id: string): ClarificationRequest => ({
      id,
      source: 'clarify',
      questions: [{
        key: 'choice', title: id, prompt: `Choose for ${id}`,
        options: [{ id: 'yes', label: 'Yes' }], multiSelect: false, allowOther: false,
      }],
    })
    const first = clarification('shared-id')
    const second = clarification('shared-id')

    useWorkbenchStore.getState().enqueuePendingUserQuestion('session-1', first)
    useWorkbenchStore.getState().enqueuePendingUserQuestion('session-2', second)
    expect(useWorkbenchStore.getState().pendingUserQuestion).toBe(first)
    expect(useWorkbenchStore.getState().pendingUserQuestionQueue.order).toHaveLength(2)

    useWorkbenchStore.getState().removePendingUserQuestion('session-1', first.id)
    expect(useWorkbenchStore.getState().pendingUserQuestion).toBe(second)
    expect(useWorkbenchStore.getState().pendingUserQuestionQueue.order).toHaveLength(1)

    useWorkbenchStore.getState().recordClarificationResult('session-1', {
      request: first,
      result: buildClarificationResult({ request: first, status: 'skipped' }),
    })
    useWorkbenchStore.getState().recordClarificationResult('session-2', {
      request: second,
      result: buildClarificationResult({ request: second, status: 'dismissed' }),
    })
    expect(useWorkbenchStore.getState().clarificationResults).toMatchObject({
      [pendingClarificationKey('session-1', first.id)]: { result: { status: 'skipped' } },
      [pendingClarificationKey('session-2', second.id)]: { result: { status: 'dismissed' } },
    })
  })
})

describe('session metadata patch, worksurface recovery, and agent configuration projection', () => {
  it('diffs session metadata without mutating inputs or serializing shared references', () => {
    const previous = { unchanged: { value: 1 }, changed: 'before', removed: true }
    const next = { unchanged: { value: 1 }, changed: 'after', added: ['value'] }
    expect(buildRendererSessionMetadataPatch(previous, next)).toEqual({
      set: { added: ['value'], changed: 'after' },
      remove: ['removed'],
    })
    expect(previous).toEqual({ unchanged: { value: 1 }, changed: 'before', removed: true })

    const schema = { toJSON() { throw new Error('untouched schema serialized') } }
    expect(buildRendererSessionMetadataPatch({ schema, mode: 'old' }, { schema, mode: 'new' })).toEqual({
      set: { mode: 'new' },
    })
    expect(buildRendererSessionMetadataPatch({ keep: true, remove: 'value' }, { keep: true, remove: undefined }))
      .toEqual({ remove: ['remove'] })
    expect(buildRendererSessionMetadataPatch(null, {})).toBeNull()
  })

  it('recovers worksurface state with fallback for empty or retired surfaces and restores file/message focus', () => {
    expect(deriveRecoveredWorksurfaceState(null)).toMatchObject({
      activeView: 'chat',
      sessionFocus: { path: null },
      chatMessageFocus: { messageId: null },
      filesWorksurface: { selectedPath: null },
      diffWorksurface: { selectedPath: null },
    })

    const retiredMetadata = {
      preferredActiveView: 'memory',
      memoryLayerHint: 'core',
      [PREFERRED_CHAT_MESSAGE_FOCUS_KEY]: { messageId: 'message-1', source: 'timeline' },
      unknownHistoricalField: { keep: true },
    }
    const before = structuredClone(retiredMetadata)
    expect(deriveRecoveredWorksurfaceState(retiredMetadata)).toMatchObject({
      activeView: 'chat',
      chatMessageFocus: { messageId: 'message-1', source: 'timeline' },
    })
    expect(retiredMetadata).toEqual(before)

    expect(deriveRecoveredWorksurfaceState({
      preferredActiveView: 'files',
      [PREFERRED_SESSION_FOCUS_KEY]: { path: 'src/store/index.ts', startLine: 10, endLine: 20, source: 'runtime' },
      [PREFERRED_CHAT_MESSAGE_FOCUS_KEY]: { messageId: 'message-1', toolCallId: 'tool-call-1', label: 'Result', source: 'timeline' },
    })).toMatchObject({
      activeView: 'files',
      sessionFocus: { path: 'src/store/index.ts', startLine: 10, endLine: 20, source: 'runtime' },
      chatMessageFocus: { messageId: 'message-1', toolCallId: 'tool-call-1', label: 'Result', source: 'timeline' },
      filesWorksurface: { selectedPath: 'src/store/index.ts', startLine: 10, endLine: 20, source: 'runtime' },
      diffWorksurface: { selectedPath: null },
    })
  })

  it('projects agent configuration updates only for matching sessions and respects newer user edits', () => {
    const makeSession = (id = 's'): SessionInfo => ({
      id, title: 'Conversation', createdAt: 1, updatedAt: 5, messageCount: 2,
      agentConfig: { id: 'old', name: 'Old', role: 'Writer', model: 'm' },
      metadata: { agentConfig: { id: 'old', name: 'Old', role: 'Writer', model: 'm' }, preferredModelId: 'm', permission: 'keep' },
    })
    const event: AgentManagementChanged = {
      target: 'profile',
      session: {
        sessionId: 's', updatedAt: 10,
        before: { agentConfig: { id: 'old', name: 'Old', role: 'Writer' } },
        set: { agentConfig: { id: 'new', name: 'New', role: 'Reviewer' } },
        remove: [],
      },
    }

    const other = makeSession('other')
    const projected = projectAgentConfigurationChange([makeSession(), other], event)
    expect(projected[1]).toBe(other)
    expect(projected[0]).toMatchObject({
      updatedAt: 10, agentConfig: { id: 'new', model: 'm' }, metadata: { preferredModelId: 'm', permission: 'keep' },
    })

    const activity = { ...makeSession(), updatedAt: 20, messageCount: 3 }
    expect(projectAgentConfigurationChange([activity], event)[0]).toMatchObject({
      updatedAt: 20, agentConfig: { id: 'new' }, messageCount: 3,
    })
    const userEdit = { ...activity, metadata: { ...activity.metadata, agentConfig: { id: 'user', name: 'User', role: 'Writer' } } }
    expect(projectAgentConfigurationChange([userEdit], event)[0]).toBe(userEdit)

    const withOverride = makeSession()
    withOverride.metadata!.runtimeContextPolicyOverride = { compaction: { enabled: true } }
    const cleared = projectAgentConfigurationChange([withOverride], {
      target: 'context',
      session: {
        sessionId: 's', updatedAt: 10,
        before: { runtimeContextPolicyOverride: withOverride.metadata!.runtimeContextPolicyOverride },
        set: {},
        remove: ['runtimeContextPolicyOverride'],
      },
    })
    expect(cleared[0].metadata).not.toHaveProperty('runtimeContextPolicyOverride')
    expect(cleared[0].metadata?.permission).toBe('keep')
  })
})

describe('Plan operation response ownership', () => {
  function planSession(id: string, workspace: Workspace): SessionInfo {
    return {
      id,
      title: id,
      createdAt: 1,
      updatedAt: 1,
      messageCount: 0,
      metadata: {
        preferredWorkspaceId: workspace.id,
        preferredProjectPath: workspace.path,
      },
    }
  }

  function planSnapshot(): PlanOperationStateSnapshot {
    const workspaceA: Workspace = {
      id: 'workspace-a',
      name: 'Workspace A',
      path: 'D:\\projects\\a',
      branch: 'main',
    }
    const workspaceB: Workspace = {
      id: 'workspace-b',
      name: 'Workspace B',
      path: 'D:\\projects\\b',
      branch: 'main',
    }
    return {
      currentSessionId: 'session-b',
      sessions: [planSession('session-a', workspaceA), planSession('session-b', workspaceB)],
      currentWorkspace: workspaceB,
      workspaces: [workspaceA, workspaceB],
      currentPlan: null,
      planWorksurfacePlan: null,
      planList: [],
    }
  }

  beforeEach(() => {
    resetPlanOperationOwnershipForTest()
  })

  it('routes a late response only to its inactive owner session', () => {
    const snapshot = planSnapshot()
    const ownerA = beginPlanOperation(snapshot, {
      kind: 'list',
      sessionId: 'session-a',
    })
    const ownerB = beginPlanOperation(snapshot, {
      kind: 'focus',
      sessionId: 'session-b',
    })

    expect(classifyPlanOperationResponse(ownerB, snapshot)).toBe('active')
    expect(classifyPlanOperationResponse(ownerA, snapshot)).toBe('inactive-session')
  })

  it('rejects an older generation for the same session and project', () => {
    const snapshot = planSnapshot()
    const older = beginPlanOperation(snapshot, {
      kind: 'list',
      sessionId: 'session-b',
    })
    const newer = beginPlanOperation(snapshot, {
      kind: 'focus',
      sessionId: 'session-b',
    })

    expect(classifyPlanOperationResponse(newer, snapshot)).toBe('active')
    expect(classifyPlanOperationResponse(older, snapshot)).toBe('stale')
  })

  it('rejects a response after the owner session changes projects', () => {
    const snapshot = planSnapshot()
    const owner = beginPlanOperation(snapshot, {
      kind: 'manage',
      sessionId: 'session-b',
    })
    snapshot.sessions = snapshot.sessions.map((candidate) => candidate.id === 'session-b'
      ? {
          ...candidate,
          metadata: {
            preferredWorkspaceId: 'workspace-a',
            preferredProjectPath: 'D:\\projects\\a',
          },
        }
      : candidate)
    snapshot.currentWorkspace = snapshot.workspaces[0] ?? null

    expect(classifyPlanOperationResponse(owner, snapshot)).toBe('stale')
  })

  it('bounds ownership records across hundreds of distinct targets with LRU semantics', () => {
    const snapshot = planSnapshot()
    const first = beginPlanOperation(snapshot, {
      kind: 'list',
      sessionId: null,
      projectPath: 'D:\\projects\\target-0',
    })
    let evicted = first
    for (let index = 1; index < PLAN_OPERATION_OWNER_TARGET_LIMIT; index += 1) {
      const owner = beginPlanOperation(snapshot, {
        kind: 'list',
        sessionId: null,
        projectPath: `D:\\projects\\target-${index}`,
      })
      if (index === 1) evicted = owner
    }

    expect(classifyPlanOperationResponse(first, {
      ...snapshot,
      currentWorkspace: { ...snapshot.currentWorkspace!, path: 'D:\\projects\\target-0' },
    })).toBe('active')

    const second = beginPlanOperation(snapshot, {
      kind: 'list',
      sessionId: null,
      projectPath: 'D:\\projects\\target-overflow',
    })
    expect(classifyPlanOperationResponse(first, {
      ...snapshot,
      currentWorkspace: { ...snapshot.currentWorkspace!, path: 'D:\\projects\\target-0' },
    })).toBe('active')
    expect(classifyPlanOperationResponse(second, {
      ...snapshot,
      currentWorkspace: { ...snapshot.currentWorkspace!, path: 'D:\\projects\\target-overflow' },
    })).toBe('active')
    expect(classifyPlanOperationResponse(
      {
        ...evicted,
      },
      {
        ...snapshot,
        currentWorkspace: { ...snapshot.currentWorkspace!, path: 'D:\\projects\\target-1' },
      },
    )).toBe('stale')
  })
})
