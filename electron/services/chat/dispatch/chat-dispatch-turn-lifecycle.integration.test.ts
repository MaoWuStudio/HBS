// SPDX-License-Identifier: MPL-2.0
import {
  admittedUserTurn,
  catalogCall,
  completedHistoryTurns,
  createChunkBackedRawHarnessModel,
  createCoreProfileSession,
  durableCoreWorkspaceToolMetadata,
  harness,
  installChatDispatchHarnessLifecycle,
  registerCoreToolWorkspace,
  selectWorkspacePermissionProfile,
} from './test-support/chat-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessMessage, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { ComputerUseService, installComputerUseService, resetComputerUseServiceForTesting } from '../../computer-use/computer-use-service'
import type { ComputerUseSidecarClient } from '../../computer-use/sidecar-client'
import { AgentHookRuntime, installAgentHookRuntime } from '../../harness/hooks/agent-hook-runtime'
import { loadContextCompactionSessionSegments } from '../../harness/compaction/context-compaction-session-store'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { createSession, getDb, getMessages, getSessionMetadata, getSessionHistoryRevision, type DbMessage } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory, readHbsHarnessCoreSessionMessagePageInDatabase } from '../../persistence/database/hbs-harness-core-session-history-read'
import { projectRendererMessagePage } from '../../persistence/renderer-message-page-read-model'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from '../../persistence/database/harness-session-transcript-owner'
import { beginSessionHistoryRewind, getSessionHistoryRewindStatus } from '../../persistence/database/session-history-rewind'
import { projectRendererChatSendParams, normalizeRendererChatUserTurnDraft } from './chat-user-turn-admission'
import { beginChatDispatchToSession, dispatchChatToSession, handleChatStop, handleChatContinue, initializeChatRuntime, shutdownChatHandlers } from './chat-runtime'

describe('chat dispatch turn lifecycle, routing, and terminal settlement', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-turn-lifecycle-')

  it('leaves a child desktop lease intact through the entire parent dispatch cleanup', async () => {
    const sessionId = 'desktop-parent'
    createCoreProfileSession(sessionId, 'Desktop parent')
    harness.providerName = 'openai-compatible-deepseek'
    const notifyTurnEnded = vi.fn(async () => {})
    const sidecarClient = {
      callTool: async () => ({ isError: false, content: [{ type: 'text', text: '{"status":"ok","windows":[]}' }] }),
      configureOverlay: async () => {}, notifyTurnEnded, shutdown: async () => {},
    } as unknown as ComputerUseSidecarClient
    const desktop = installComputerUseService(new ComputerUseService({ sidecarClient }))
    const identity = { sessionId: 'desktop-child', rootSessionId: sessionId, turnId: 'child-turn',
      callId: 'child-call', actor: 'agent-task' as const, label: 'Child' }
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      await desktop.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity })
      yield { type: 'text_delta', delta: 'Parent finished.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      const turn = admittedUserTurn({ messageId: 'parent-user', displayContent: 'Check status.' })
      const result = await dispatchChatToSession({
        sessionId, content: turn.displayContent, rawUserContent: turn.displayContent, userMessageId: turn.messageId,
        rendererUserTurnClaim: 'new', userTurnAdmission: turn, backendType: 'native_agent',
        apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], emitResponses: false,
      })
      expect(result).toMatchObject({ ok: true, completed: true })
      expect(notifyTurnEnded).not.toHaveBeenCalled()
      expect(desktop.getState()).toMatchObject({ status: 'running', sessionId: identity.sessionId, turnId: identity.turnId })
      await desktop.finishTurn(identity.sessionId, identity.turnId)
      expect(notifyTurnEnded).toHaveBeenCalledOnce()
      expect(desktop.getState().status).toBe('idle')
    } finally {
      await resetComputerUseServiceForTesting()
    }
  })

  it('routes retry progress to the active reply and leaves it out of history', async () => {
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const { providerTransportProgress } = await import('../../providers/protocol/provider-request-manifest-observer')
    const sessionId = 'retry-live-progress', model = 'gpt-5'
    createCoreProfileSession(sessionId, 'Retry progress')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    const send = vi.fn(), origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), { mainFrame: { url: `${origin}/#/chat` }, getURL: () => `${origin}/#/chat`, isDestroyed: () => false, send })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    let attempts = 0
    let late: ReturnType<typeof providerTransportProgress>
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (++attempts === 1) {
        yield { type: 'error', code: 'openai_http_503', message: 'busy', retryable: true }
        return
      }
      late = providerTransportProgress(request.cacheHint)
      late?.('sent')
      late?.('connected')
      yield { type: 'text_delta', delta: 'Recovered' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce({ provider: 'openai', model, apiKey: 'fixture' })
      const admission = admittedUserTurn({ messageId: 'progress-user', displayContent: 'Hello' })
      const outcome = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'openai', model, allowedTools: [] })
      expect(outcome).toMatchObject({ ok: true })
      late?.('connected')
      const updates = send.mock.calls.flatMap(call => call.slice(1)).filter(value =>
        value?.type === 'message_metadata' && value.meta?.providerRecovery !== undefined)
      expect(updates.map(msg => msg.meta.providerRecovery?.status ?? 'clear')).toEqual(['waiting', 'retrying', 'clear'])
      const messages = send.mock.calls.flatMap(call => call.slice(1))
      const owners = messages.filter(msg => msg?.type === 'attempt_started').map(msg => msg.requestId)
      expect(owners).toEqual([expect.any(String), expect.any(String)])
      expect(owners[0]).not.toBe(owners[1])
      const steps = messages.filter(msg => msg?.type === 'attempt_progress')
      expect(steps.map(msg => msg.progress)).toEqual([
        { requestId: owners[0], status: 'failed', attempt: 1, turnSequence: 1, wire: 0 },
        ...['sent', 'connected', 'responding', 'completed'].map(status => ({
          requestId: owners[1], status, attempt: 2, turnSequence: 1, wire: 1,
        })),
      ])
      expect(steps.every(msg => msg.sessionId === sessionId && msg.messageId === updates[0].messageId)).toBe(true)
      const history = readHbsHarnessCoreSessionHistory({ sessionId })
      expect(JSON.stringify(history.messagePage)).not.toContain('providerRecovery')
    } finally { initializeChatRuntime(() => null) }
  })

  it.each(['during', 'after'])('isolates a usage clear %s a request without resetting unrelated wire comparisons', async clearWhen => {
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const { buildProviderRequestManifest } = await import('../../providers/protocol/provider-request-manifest')
    const { publishProviderRequestManifest } = await import('../../providers/protocol/provider-request-manifest-observer')
    const { clearAgentUsageInDatabase } = await import('../../persistence/agent-usage-ledger')
    const { readAgentUsageInDatabase } = await import('../../persistence/agent-usage-read-model')
    const sessionId = 'chat-clear-tier-' + clearWhen, model = 'gpt-6.1-terra'
    createCoreProfileSession(sessionId, 'Clear usage')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    let turn = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      turn++
      if (turn === 1 && clearWhen === 'during') clearAgentUsageInDatabase(getDb())
      publishProviderRequestManifest(request.cacheHint, buildProviderRequestManifest({
        protocol: 'openai-responses', operation: 'responses.create', messages: ['one'], tools: [],
        wireRequest: { input: ['one'], max_output_tokens: 100 + turn },
      }))
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'usage', final: true, usage: { inputTokens: 1000, outputTokens: 1, cachedInputTokens: turn * 100 } }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const send = async (thinkingTier: 'mid' | 'high') => {
      const projected = projectRendererChatSendParams({ sessionId, content: 'Hello', thinkingTier,
        userTurn: { version: 1, messageId: 'tier-user-' + turn, displayContent: 'Hello' }, requestId: 'tier-request-' + turn,
        backendType: 'native_agent', apiProvider: 'openai', model, allowedTools: [] })
      if (!projected.ok) throw new Error('Expected renderer admission')
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce({ provider: 'openai', model, apiKey: 'fixture' })
      expect(await dispatchChatToSession({ ...projected.params, emitResponses: false })).toMatchObject({ ok: true })
      return readAgentUsageInDatabase(getDb(), { since: 0, until: Date.now() + 1, kind: 'answer' }).details
    }
    expect(await send('mid')).toMatchObject(clearWhen === 'during' ? [] : [{ cachedInputTokens: 100 }])
    if (clearWhen === 'after') clearAgentUsageInDatabase(getDb())
    const after = await send('high')
    expect(after).toMatchObject([{ cachedInputTokens: 200, diagnostics: ['options'] }])
    expect(after[0]?.reasoningTierChange).toBeUndefined()
    expect((await send('mid'))[0]?.reasoningTierChange).toEqual({
      from: 'high', to: 'mid', previousCacheReadInputTokens: 200, previousCacheMeasuredInputTokens: 1000,
    })
  })

  it('preserves the queued processing tier through Main admission, Core, and the OpenAI request on each turn', async () => {
    const { normalizeQueuedChatSendRequest } = await import('./chat-user-turn-admission')
    const { createResponsesHarnessModelRequest } = await import('../../providers/openai-responses/harness-model')
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const model = 'gpt-6.2-sol'
    const config = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model, apiKey: 'fixture' }
    const sessionId = 'chat-speed-tier'
    createCoreProfileSession(sessionId, 'Processing tier')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    const wireTiers: unknown[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      wireTiers.push(createResponsesHarnessModelRequest(config, request).service_tier)
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    for (const speedTier of ['fast', 'standard', 'ultrafast'] as const) {
      const send = { sessionId, content: 'Hello', userTurn: { version: 1, messageId: `speed-${speedTier}`, displayContent: 'Hello' },
        requestId: `request-${speedTier}`, backendType: 'native_agent', apiProvider: 'openai', model, speedTier, allowedTools: [] }
      const projected = projectRendererChatSendParams(normalizeQueuedChatSendRequest(send))
      if (!projected.ok) throw new Error('Expected renderer admission')
      expect(projected.params).not.toHaveProperty('thinkingTier')
      expect(normalizeQueuedChatSendRequest({ ...send, thinkingTier: 'off' })).toHaveProperty('thinkingTier', 'off')
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce(config)
      expect(await dispatchChatToSession({ ...projected.params, emitResponses: false })).toMatchObject({ ok: true })
      expect(projectRendererChatSendParams({ ...send, speedTier: 'invalid-tier' }).ok).toBe(false)
    }
    expect(getSessionMetadata(sessionId)?.lastChatSpeedSelection).toEqual({ route: 'responses', model, tier: 'ultrafast' })
    for (const kind of ['delegate', 'watch', 'scheduled', 'resume']) {
      const messageId = ['delegate', 'watch'].includes(kind) ? 'voice-user-' + kind : kind
      const projected = projectRendererChatSendParams({ sessionId, content: kind, requestId: 'request-' + kind,
        backendType: 'native_agent', ...(kind === 'resume' ? {} : { apiProvider: 'openai', model }),
        userTurn: { version: 1, messageId, displayContent: kind } })
      if (!projected.ok) throw new Error('Expected recovery admission')
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce(config)
      expect(await dispatchChatToSession({ ...projected.params, emitResponses: false,
        ...(kind === 'scheduled' ? { scheduledDelivery: true } : {}) })).toMatchObject({ ok: true })
    }
    expect(wireTiers).toEqual(['fast', 'default', ...Array(5).fill('ultrafast')])
  })

  it.each([false, true])('restores the processing tier on retry and honors a new choice for the same model (changed=%s)', async changed => {
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const model = 'gpt-6.2-sol', sessionId = `speed-retry-${changed}`
    const config = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model, apiKey: 'fixture' }
    createCoreProfileSession(sessionId, 'Retry processing tier')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    const observed: Array<HarnessModelRequest['speedTier']> = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      observed.push(request.speedTier)
      yield { type: 'text_delta', delta: 'Reply' }
      if (observed.length === 1) yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'interrupted', retryable: true } }
      else yield { type: 'done', finishReason: 'stop' }
    } }
    vi.mocked(resolveApiProviderConfig).mockReturnValueOnce(config)
    const projected = projectRendererChatSendParams({ sessionId, content: 'Hello',
      userTurn: { version: 1, messageId: sessionId + '-user', displayContent: 'Hello' }, requestId: sessionId + '-request',
      backendType: 'native_agent', apiProvider: 'openai', model, speedTier: 'fast', allowedTools: [], emitResponses: false })
    if (!projected.ok) throw new Error('Expected renderer admission')
    expect(await dispatchChatToSession(projected.params)).toMatchObject({ ok: false, completed: true })
    const continuationMessageId = readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement!.assistantMessageId!
    vi.mocked(resolveApiProviderConfig).mockReturnValueOnce(config)
    expect(await handleChatContinue({ sessionId, continuationMessageId, continuationReason: 'manual',
      ...(changed ? { speedSelection: { provider: 'openai', model, tier: 'standard' as const } } : {}),
    })).toMatchObject({ ok: true })
    expect(observed).toEqual(['fast', changed ? 'standard' : 'fast'])
  })

  it('registers the admitted OpenAI credential for dashboard observations before the first model response', async () => {
    const { installDashboardRateTracker } = await import('../../providers/usage/provider-rate-observations')
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const sessionId = 'openai-dashboard-first-send', model = 'gpt-6-luna'
    const track = vi.fn(), detach = installDashboardRateTracker({ track, read: () => undefined })
    harness.providerName = 'openai-responses'; harness.requestedModel = model
    vi.mocked(resolveApiProviderConfig).mockReturnValueOnce({ provider: 'openai', apiKey: 'fixture', apiKeyEntryId: 'test-entry', baseUrl: 'https://api.openai.com/v1', model })
    createCoreProfileSession(sessionId, 'Dashboard first send')
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream() {
      expect(track).toHaveBeenCalledWith(sessionId, expect.objectContaining({ model, credentialId: 'test-entry' }))
      yield { type: 'text_delta', delta: 'OK' }; yield { type: 'done', finishReason: 'stop' }
    } }
    try {
      const projected = projectRendererChatSendParams({ sessionId, content: 'Hello', userTurn: { version: 1, messageId: 'dashboard-first-user', displayContent: 'Hello' },
        backendType: 'native_agent', apiProvider: 'openai', model, allowedTools: [], requestId: 'dashboard-first-request', emitResponses: false })
      if (!projected.ok) throw new Error('Expected renderer admission')
      expect(await dispatchChatToSession(projected.params)).toMatchObject({ ok: true })
      expect(track).toHaveBeenCalledOnce()
    } finally { detach() }
  })

  it.each([['gpt-6.2-sol', false], ['gpt-6-sol', true]] as const)(
    'admits text and explains unavailable Chat Completions tools before taking a model lease for %s',
    async (model, toolCapableWithReasoningOff) => {
      const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
      harness.providerName = 'openai-compatible-openai'
      harness.requestedModel = model
      harness.rawHarnessModel = { capabilities: { toolCalls: toolCapableWithReasoningOff, reasoning: true }, async *stream() {
        yield { type: 'text_delta', delta: 'OK' }; yield { type: 'done', finishReason: 'stop' }
      } }
      for (const withTools of [true, false]) {
        const sessionId = `chat-tools-${model}-${withTools}`
        createCoreProfileSession(sessionId, 'Chat function tools')
        vi.mocked(resolveApiProviderConfig).mockReturnValueOnce({ provider: 'openai', apiKey: 'fixture', model, openaiProtocol: 'chat_completions' })
        const content = withTools ? 'Read notes.txt.' : 'Hello.'
        const projected = projectRendererChatSendParams({
          sessionId, content, userTurn: { version: 1, messageId: `${sessionId}-user`, displayContent: content },
          backendType: 'native_agent', apiProvider: 'openai', model, thinkingTier: 'mid',
          allowedTools: withTools ? ['file_read'] : [], requestId: `${sessionId}-request`, emitResponses: false,
        })
        if (!projected.ok) throw new Error('Expected renderer admission')
        const result = await dispatchChatToSession(projected.params)
        if (withTools) {
          expect(result).toMatchObject({ ok: false, errorMessage: expect.stringContaining('Responses') })
          expect(harness.providerAcquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
        } else expect(result).toMatchObject({ ok: true })
      }
    },
  )

  it('honors Stop hook feedback through public dispatch without resending the human message', async () => {
    const sessionId = 'public-hook-stop'
    createCoreProfileSession(sessionId, 'Hook stop integration')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: requests.length === 1 ? 'Draft.' : 'Verified.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    let checks = 0
    const execute = vi.fn(async () => ({ exitCode: 0, stderr: '', stdout: checks++ === 0 ? '{"decision":"block","reason":"Verify before finishing."}' : '' }))
    const release = installAgentHookRuntime(new AgentHookRuntime({ read: () => [{ id: 'stop', name: 'Completion check', event: 'Stop', command: 'configured check', enabled: true }], execute, completed: vi.fn() }))
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Complete the task.' })
    try {
      const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [], emitResponses: false })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(requests).toHaveLength(2)
      expect(requests[1].context.flatMap(item => item.content)).toContainEqual({ type: 'text', text: 'Verify before finishing.' })
      expect(requests[1].messages.filter(message => message.role === 'user')).toHaveLength(1)
      expect(requests[1].messages.filter(message => message.role === 'user')).toEqual(requests[0].messages.filter(message => message.role === 'user'))
      expect(execute).toHaveBeenCalledTimes(2)
    } finally { release() }
  })

  it.each([false, true])('preserves the full model route through Renderer admission, durable history and a second turn (explicit=%s)', async explicit => {
    const modelId = '网关😀/'.repeat(300) + (explicit ? 'EXPLICIT' : 'DEFAULT')
    harness.providerName = 'openai-compatible-openai'
    harness.requestedModel = modelId
    const sessionId = `long-model-${explicit}`
    createCoreProfileSession(sessionId, 'Long gateway model identity')
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (explicit) expect(request.modelId).toBe(modelId)
      yield { type: 'text_delta', delta: 'Full route preserved' }; yield { type: 'done', finishReason: 'stop' }
    } }
    for (const suffix of ['first', 'second']) {
      const messageId = `${sessionId}-${suffix}`
      const projected = projectRendererChatSendParams({ sessionId, content: 'Question', userTurn: { version: 1, messageId, displayContent: 'Question' }, backendType: 'native_agent', apiProvider: 'openai', ...(explicit ? { model: modelId } : {}), allowedTools: [], requestId: `${messageId}-request`, emitResponses: false })
      expect(projected.ok).toBe(true)
      if (!projected.ok) throw new Error('Renderer admission failed')
      const outcome = await dispatchChatToSession(projected.params)
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
    }
    expect(requests).toHaveLength(2)
    const snapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    if (explicit) expect(snapshot!.turns.map(turn => turn.modelId)).toEqual([modelId, modelId])
    const rows = getMessages(sessionId).filter(row => row.role === 'assistant')
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row.modelId).toBe(modelId)
  })

  it('persists deep correctable tool arguments and delivers the failure to the next sampling request', async () => {
    harness.providerName = 'openai-compatible-openai'
    const sessionId = 'deep-correctable-read'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'deep-tool')
    createSession({ id: sessionId, title: 'Deep invalid tool argument', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['file_read'], 'deep-tool'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId)
    const argumentsJson = '{"path":' + '{"value":'.repeat(3_000) + '"leaf"' + '}'.repeat(3_000) + '}'
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      if (++samples === 1) {
        yield { type: 'tool_call', call: { id: 'deep-read', name: 'read', arguments: JSON.parse(argumentsJson), argumentsJson } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        expect(request.messages.find(message => message.toolResult?.callId === 'deep-read')?.toolResult?.status).toBe('failed')
        yield { type: 'text_delta', delta: 'I can correct the arguments.' }; yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Read a file and correct bad arguments.' })
    const outcome = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-5.6', allowedTools: ['file_read'], requestId: `${sessionId}-request`, emitResponses: false })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, completed: true })
    expect(samples).toBe(2)
    expect(harness.workspaceAuthorityWriteCount).toBe(0)
    const snapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(snapshot!.turns[0]!.status).toBe('completed')
    expect(snapshot!.messages.find(message => message.toolCalls?.[0]?.id === 'deep-read')!.toolCalls![0]!.argumentsJson).toBe(argumentsJson)
    expect(snapshot!.messages.find(message => message.toolResult?.callId === 'deep-read')!.toolResult!.status).toBe('failed')
  })

  it.each(['a', '中', '😀'])('dispatches and retains %s text beyond the former HBS length limit', async character => {
    // The supplementary character case also crosses the former four-million
    // UTF-16 code-unit ceiling in persistent presentation metadata.
    const content = character.repeat(character === '😀' ? 2_097_153 : 1_048_577) + '\nOriginal tail 😀'
    const sessionId = `complete-fingerprint-${character.codePointAt(0)}`
    createCoreProfileSession(sessionId, 'Complete dispatch fingerprint')
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: content })
    const result = await dispatchChatToSession({
      sessionId, content, rawUserContent: content,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: `${sessionId}-request`, emitResponses: false,
    })
    expect(result.ok).toBe(true)
    expect(harness.providerSendHarnessCoreModelMessage).toHaveBeenCalledOnce()
    const sent = harness.providerSendHarnessCoreModelMessage.mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> }
    expect(sent.messages.some(message => message.role === 'user' && message.content.includes(content))).toBe(true)
    expect(getMessages(sessionId).find(row => row.id === admission.messageId)?.content === content).toBe(true)
    const stored = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(stored?.messages.some(message => message.role === 'user'
      && message.content.some(part => part.type === 'text' && part.text.includes(content)))).toBe(true)
    const database = getDb()
    const page = database.transaction(() =>
      projectRendererMessagePage(sessionId, readHbsHarnessCoreSessionMessagePageInDatabase(database, { sessionId })))()
    expect(page.messages.find(message => message.id === admission.messageId)?.content === content).toBe(true)
  })

  it('sends the complete durable prefix through Core without legacy fallback', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-full-history'
    createCoreProfileSession(sessionId, 'Complete history')
    // Store the completed prefix in one transaction, then exercise both append and reload
    // through real dispatch across the 128-message boundary.
    const messages: HarnessMessage[] = Array.from({ length: 128 }, (_, index) => ({
      id: 'history-' + (index + 1), role: index % 2 ? 'assistant' : 'user', createdAt: index + 1,
      content: [{ type: 'text', text: 'durable message ' + (index + 1) }],
    }))
    await createHbsHarnessStorage({ resolveDatabase: getDb }).save({
      schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: messages.length, messages,
      turns: completedHistoryTurns(messages), contextCheckpoints: [],
    }, null)
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'text', content: 'durable message 130' }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const messageId = 'history-129'
    const content = 'durable message 129'
    await expect(dispatchChatToSession({
      sessionId, content, rawUserContent: content, userMessageId: messageId, rendererUserTurnClaim: 'new',
      userTurnAdmission: admittedUserTurn({ messageId, displayContent: content }),
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: 'request-full-history-prefix', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    const currentUser: DbMessage = {
      id: 'history-131',
      sessionId,
      role: 'user',
      content: 'new durable tail',
      timestamp: 131,
      isComplete: true,
    }
    const admission = admittedUserTurn({
      messageId: currentUser.id,
      displayContent: currentUser.content,
    })
    harness.providerSendHarnessCoreModelMessage.mockClear()

    await expect(dispatchChatToSession({
      sessionId,
      content: currentUser.content,
      rawUserContent: currentUser.content,
      userMessageId: currentUser.id,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'request-full-history',
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    const providerInput = harness.providerSendHarnessCoreModelMessage.mock.calls[0]![0] as {
      messages: Array<{ role: string; content: string }>
    }
    const conversation = providerInput.messages.filter((message) => (
      message.role === 'user' || message.role === 'assistant'
    ))
    expect(conversation).toHaveLength(131)
    for (const [index, message] of conversation.slice(0, 130).entries()) {
      expect(message.role).toBe(index % 2 ? 'assistant' : 'user')
      const expected = 'durable message ' + (index + 1)
      if (message.role === 'assistant') expect(message.content).toBe(expected)
      else expect(message.content).toContain(expected)
    }
    expect(conversation[130]).toMatchObject({ role: 'user', content: expect.stringContaining(currentUser.content) })
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'core_v1' },
    )
  }, 90_000) // Correctness pressure coverage; this is not a latency SLA.

  it('lets durable Core exclusively claim and settle two admitted text turns', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-durable-core-two-turns'
    const retiredProjection = { version: 1, updatedAt: 1, summary: 'RETIRED_MEMORY_MUST_NOT_ENTER_MODEL_CONTEXT', notes: ['retired hint'] }
    createSession({
      id: sessionId,
      title: 'Durable Core turns',
      createdAt: 1,
      updatedAt: 1,
      metadata: { summary: retiredProjection.summary, sessionContextAiProjection: retiredProjection, memoryLayerHint: 'core' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    let answer = 0
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      answer += 1
      yield { type: 'text', content: `Core answer ${answer}` }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())

    for (const [index, question] of ['first question', 'follow up'].entries()) {
      const messageId = `durable-core-user-${index + 1}`
      await expect(dispatchChatToSession({
        sessionId,
        content: question,
        rawUserContent: question,
        userMessageId: messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admittedUserTurn({
          messageId,
          displayContent: question,
        }),
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
        allowedTools: [],
        requestId: `request-durable-core-${index + 1}`,
        emitResponses: false,
      })).resolves.toMatchObject({ ok: true, completed: true })
    }

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).toHaveBeenCalledTimes(2)
    for (const [request] of harness.providerSendHarnessCoreModelMessage.mock.calls) {
      expect(JSON.stringify(request)).not.toContain(retiredProjection.summary)
    }
    expect(getSessionMetadata(sessionId)?.sessionContextAiProjection).toEqual(retiredProjection)
    expect(getMessages(sessionId).map((message) => [
      message.id,
      message.role,
      message.content,
      message.isComplete,
    ])).toEqual([
      ['durable-core-user-1', 'user', 'first question', 1],
      [expect.stringMatching(/^assistant-/u), 'assistant', 'Core answer 1', 1],
      ['durable-core-user-2', 'user', 'follow up', 1],
      [expect.stringMatching(/^assistant-/u), 'assistant', 'Core answer 2', 1],
    ])
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'core_v1' },
    )
    expect(loadContextCompactionSessionSegments(sessionId)).toEqual([])
  })

  it('fails closed after Core storage commits when its admission history projection fails', async () => {
    harness.providerName = 'xai-responses'
    const sessionId = 'session-core-admission-projection-failure'
    createSession({
      id: sessionId,
      title: 'Core projection failure',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    harness.coreHistoryProjectionFailuresRemaining = 1
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const sent = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: sent } } as unknown as BrowserWindow
    initializeChatRuntime(() => win)
    const admission = admittedUserTurn({
      messageId: 'core-projection-failure-user',
      displayContent: 'persist me before projection',
    })

    try {
      const dispatch = beginChatDispatchToSession({
        sessionId,
        content: admission.displayContent,
        rawUserContent: admission.displayContent,
        userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admission,
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
        allowedTools: [],
        requestId: 'request-core-admission-projection-failure',
        emitResponses: true,
      })

      await expect(dispatch.admission).resolves.toMatchObject({
        ok: false,
        errorCode: 'assistant_turn_terminal_commit_failed',
      })
      await expect(dispatch.completion).resolves.toMatchObject({
        ok: false,
        errorCode: 'assistant_turn_terminal_commit_failed',
      })
      expect(getMessages(sessionId)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: admission.messageId,
          role: 'user',
          content: admission.displayContent,
          isComplete: 1,
        }),
      ]))
      expect(getSessionMetadata(sessionId)).toHaveProperty(
        HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
        { schemaVersion: 1, owner: 'core_v1' },
      )
      expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
      expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
      expect(consoleError).toHaveBeenCalledWith(
        '[ChatHandler] Assistant terminal settlement failed:',
        expect.objectContaining({
          message: 'synthetic Core admission history projection failure',
        }),
      )
      const errorEvents = sent.mock.calls
        .map(([, payload]) => payload as Record<string, unknown> | undefined)
        .filter((payload) => payload?.type === 'error' && payload.sessionId === sessionId)
      expect(errorEvents).toEqual([
        expect.objectContaining({
          type: 'error',
          code: 'assistant_turn_terminal_commit_failed',
          message: 'The assistant response could not be committed to durable history.',
        }),
      ])
    } finally {
      initializeChatRuntime(() => null)
      consoleError.mockRestore()
    }
  })

  it.each(['throw', 'invalid'] as const)(
    'settles a Provider failure with the admitted assistant identity when terminal metadata is %s',
    async (failure) => {
      harness.providerName = 'xai-responses'
      harness.coreTerminalMetadataFailure = failure
      const sessionId = `session-core-terminal-metadata-${failure}`
      createCoreProfileSession(sessionId, 'Terminal metadata recovery')
      harness.rawHarnessModel = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream() {
          yield { type: 'text_delta', delta: 'partial answer retained' }
          yield { type: 'error', code: 'provider_failed', message: 'Provider stopped after partial output.' }
        },
      }
      const admission = admittedUserTurn({
        messageId: `core-terminal-metadata-user-${failure}`,
        displayContent: 'retain the partial answer',
      })

      await expect(dispatchChatToSession({
        sessionId,
        content: admission.displayContent,
        rawUserContent: admission.displayContent,
        userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admission,
        backendType: 'native_agent',
        apiProvider: 'deepseek',
        model: 'deepseek-v4-flash',
        allowedTools: [],
        requestId: `request-core-terminal-metadata-${failure}`,
        emitResponses: false,
      })).resolves.toMatchObject({ ok: false, errorCode: 'provider_failed' })

      const assistantId = harness.coreBoundAssistantMessageId
      expect(assistantId).toBeTypeOf('string')
      const history = readHbsHarnessCoreSessionHistory({ sessionId })
      expect(history.turnSettlement).toMatchObject({
        status: 'failed',
        assistantMessageId: assistantId,
        outputMessageIds: [assistantId],
      })
      const assistants = history.messages.filter((message) => message.role === 'assistant')
      expect(assistants).toEqual([expect.objectContaining({
        id: assistantId,
        content: 'partial answer retained',
        isComplete: 1,
      })])
      expect(JSON.parse(assistants[0]?.metadata ?? '{}')).toMatchObject({
        requestId: `request-core-terminal-metadata-${failure}`,
        userMessageId: admission.messageId,
        turnError: {
          code: 'provider_failed',
          message: 'Provider stopped after partial output.',
        },
      })
      expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    },
  )

  it('settles a failed sample after a tool call without executing the tool or losing its terminal assistant', async () => {
    harness.providerName = 'anthropic-messages'
    const sessionId = 'session-core-interrupted-tool-call'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'core-interrupted-tool-call')
    const targetPath = path.join(workspaceRoot, 'should-not-exist.txt')
    createSession({
      id: sessionId,
      title: 'Interrupted Core tool call',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['file_write'], 'core-interrupted-tool-call'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId)
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream() {
        yield { type: 'text_delta', delta: 'about to write the file' }
        yield {
          type: 'tool_call',
          call: {
            id: 'interrupted-write',
            name: 'write',
            arguments: { path: 'should-not-exist.txt', content: 'not committed' },
            argumentsJson: '{"path":"should-not-exist.txt","content":"not committed"}',
          },
        }
        yield { type: 'error', code: 'provider_failed', message: 'Sample interrupted before completion.' }
      },
    }
    const admission = admittedUserTurn({
      messageId: 'core-interrupted-tool-call-user',
      displayContent: 'Write a file.',
    })

    await expect(dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: ['file_write'],
      requestId: 'request-core-interrupted-tool-call',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: false, errorCode: 'provider_failed' })

    expect(fs.existsSync(targetPath)).toBe(false)
    expect(harness.workspaceAuthorityWriteCount).toBe(0)
    const snapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(snapshot?.messages).toEqual([
      expect.objectContaining({ role: 'user' }),
      expect.objectContaining({
        role: 'assistant',
        content: [{ type: 'text', text: 'about to write the file' }],
        toolCalls: [expect.objectContaining({ id: 'interrupted-write' })],
      }),
      expect.objectContaining({
        role: 'tool',
        toolResult: expect.objectContaining({ callId: 'interrupted-write', status: 'cancelled' }),
        metadata: expect.objectContaining({ executed: false }),
      }),
      expect.objectContaining({
        id: harness.coreBoundAssistantMessageId,
        role: 'assistant',
        metadata: expect.objectContaining({ incomplete: true }),
      }),
    ])
    const history = readHbsHarnessCoreSessionHistory({ sessionId })
    expect(history.turnSettlement).toMatchObject({
      status: 'failed',
      assistantMessageId: harness.coreBoundAssistantMessageId,
      outputMessageIds: snapshot?.messages.slice(1).map((message) => message.id),
    })
    expect(history.messages.at(-1)).toMatchObject({ id: harness.coreBoundAssistantMessageId, isComplete: 1 })
  })

  it('keeps each Core generation valid until stopping all chats persists its terminal', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-core-stop-generation-order'
    createSession({
      id: sessionId,
      title: 'Core stop generation order',
      createdAt: 1,
      updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    let releaseSample!: () => void
    const sampleHold = new Promise<void>((resolve) => { releaseSample = resolve })
    let sampleStarted!: () => void
    const sampleStart = new Promise<void>((resolve) => { sampleStarted = resolve })
    let sampleSignal: AbortSignal | undefined
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      sampleSignal = request.signal
      sampleStarted()
      await sampleHold
      yield { type: 'text_delta', delta: 'settled after stop' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const admission = admittedUserTurn({
      messageId: 'core-stop-generation-user',
      displayContent: 'hold the Core turn',
    })
    const dispatch = beginChatDispatchToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      model: 'deepseek-v4-flash',
      allowedTools: [],
      requestId: 'request-core-stop-generation-order',
      emitResponses: false,
    })
    await expect(dispatch.admission).resolves.toEqual({ ok: true })
    await sampleStart
    const stopped = handleChatStop()
    expect(sampleSignal?.aborted).toBe(true)
    expect(sampleSignal?.reason?.message).toBe('All chat generation was stopped by the user.')
    releaseSample()
    await expect(dispatch.completion).resolves.toMatchObject({
      ok: false,
      errorCode: 'user_cancelled',
    })
    await expect(stopped).resolves.toMatchObject({
      ok: true,
      historyMutations: [expect.objectContaining({ sessionId })],
    })
    const history = readHbsHarnessCoreSessionHistory({ sessionId })
    expect(history.turnSettlement).toMatchObject({ status: 'cancelled' })
    expect(history.turnSettlement?.status).not.toBe('running')
    expect(history.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: admission.messageId, role: 'user', isComplete: 1 }),
      expect.objectContaining({ role: 'assistant', isComplete: 1 }),
    ]))
    expect(harness.providerStop.mock.calls).toEqual([[sessionId]])
  })

  it('retains rewind through pre-admission refusal and closes it only after a new durable user even when the Provider fails', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionId = 'session-real-dispatch-rewind'
    createCoreProfileSession(sessionId, 'Rewind admission')
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'text', content: 'original answer' }
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const quotes = [{ sourceRole: 'assistant', sourceMessageId: 'quoted-source', scope: 'selection', text: 'preserved structured quote' }] as const
    const normalized = normalizeRendererChatUserTurnDraft({ version: 1, messageId: 'rewind-original-user', displayContent: 'original question', quotes })
    if (!normalized.ok) throw new Error(normalized.reasonCode)
    const original = normalized.admission
    await expect(dispatchChatToSession({
      sessionId, content: 'preserved structured quote\noriginal question', rawUserContent: original.displayContent,
      userMessageId: original.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: original,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: 'request-rewind-original', emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    const rewound = beginSessionHistoryRewind({ sessionId, userMessageId: original.messageId, requestId: 'begin-real-rewind', expectedHistoryRevision: getSessionHistoryRevision(sessionId) })
    expect(rewound.rewindStatus.pending?.draft.quotes).toEqual(quotes)
    const rewindId = rewound.rewindStatus.pending!.rewindId

    harness.rawHarnessModel = null
    const refused = admittedUserTurn({ messageId: 'rewind-refused-user', displayContent: 'not admitted' })
    await expect(dispatchChatToSession({
      sessionId, content: refused.displayContent, rawUserContent: refused.displayContent,
      userMessageId: refused.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: refused,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: 'request-rewind-refused', emitResponses: false,
    })).resolves.toMatchObject({ ok: false })
    expect(getSessionHistoryRewindStatus(sessionId).rewindStatus.pending?.rewindId).toBe(rewindId)
    expect(getMessages(sessionId)).toEqual([])

    harness.rawHarnessModel = createChunkBackedRawHarnessModel((params) => harness.providerSendHarnessCoreModelMessage(params), true)
    harness.providerSendHarnessCoreModelMessage.mockImplementation(() => (async function* () {
      yield { type: 'error', content: 'synthetic provider failure after admission' }
    })())
    const admitted = admittedUserTurn({ messageId: 'rewind-new-user', displayContent: 'new admitted direction' })
    const dispatch = beginChatDispatchToSession({
      sessionId, content: admitted.displayContent, rawUserContent: admitted.displayContent,
      userMessageId: admitted.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admitted,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: [],
      requestId: 'request-rewind-new', emitResponses: false,
    })
    await expect(dispatch.admission).resolves.toEqual({ ok: true })
    expect(getSessionHistoryRewindStatus(sessionId).rewindStatus).toMatchObject({ pending: null, markers: [{ rewindId, status: 'committed', committedMessageId: admitted.messageId }] })
    await expect(dispatch.completion).resolves.toMatchObject({ ok: false })
    expect(getSessionHistoryRewindStatus(sessionId).rewindStatus.pending).toBeNull()
  })

  it('pins liveLeanDisclosure on a fresh session first turn inside an active live call', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { LIVE_LEAN_DISCLOSURE_METADATA_KEY } = await import('../../harness/tool-bindings/live-call-tool')
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const model = 'gpt-6.1-terra'
    const config = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model, apiKey: 'fixture' }
    const sessionId = 'session-fresh-live-lean-disclosure'
    createCoreProfileSession(sessionId, 'Fresh live session')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    const seenToolNames: string[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      seenToolNames.push(...(request.tools ?? []).map(tool => tool.name))
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const { callId } = await livePerception.start(
      { actorKind: 'chat', actorLabel: '主助手', sessionId, rootSessionId: sessionId },
      false,
      async id => ({ ok: true, callId: id }),
      async () => true,
    )
    try {
      const admission = admittedUserTurn({ messageId: 'fresh-live-user-1', displayContent: '点一下目标' })
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce(config)
      const result = await dispatchChatToSession({
        sessionId,
        content: admission.displayContent,
        rawUserContent: admission.displayContent,
        userMessageId: admission.messageId,
        rendererUserTurnClaim: 'new',
        userTurnAdmission: admission,
        backendType: 'native_agent',
        apiProvider: 'openai',
        model,
        requestId: 'request-fresh-live-lean',
        emitResponses: false,
      })
      expect(result).toMatchObject({ ok: true, completed: true })
      expect(getSessionMetadata(sessionId)?.[LIVE_LEAN_DISCLOSURE_METADATA_KEY]).toBe(true)
      expect(seenToolNames).not.toContain('todo_write')
      expect(seenToolNames).not.toContain('file_read')
      expect(seenToolNames).not.toContain('run_command')
    } finally {
      livePerception.end(callId!)
    }
  })

  it('loads admitted provider search only after the live model selects it in the catalog', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { resolveApiProviderConfig } = await import('../../routing/api-provider-config')
    const sessionId = 'live-deferred-provider-search'
    const model = 'gpt-6.2-sol'
    const workspace = registerCoreToolWorkspace(sessionId, sessionId)
    createSession({
      id: sessionId, title: 'Live search', createdAt: 1, updatedAt: 1,
      metadata: { ...durableCoreWorkspaceToolMetadata(workspace, ['file_read', 'web_search'], sessionId), webSearchExecution: 'auto' },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId, 'user', ':danger-full-access')
    harness.providerName = 'openai-responses'
    harness.requestedModel = model
    const samples: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: true }, async *stream(request) {
      const step = samples.push(request)
      if (step <= 2) {
        const args: Record<string, string> = step === 1 ? { query: 'web_search' } : { name: 'web_search' }
        yield { type: 'tool_call', call: { id: 'select-' + step, name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const { callId } = await livePerception.start(
      { actorKind: 'chat', actorLabel: '主助手', sessionId, rootSessionId: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true,
    )
    try {
      vi.mocked(resolveApiProviderConfig).mockReturnValueOnce({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model, apiKey: 'fixture' })
      const admission = admittedUserTurn({ messageId: 'live-search-user', displayContent: 'Search this store.' })
      const result = await dispatchChatToSession({
        sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'openai', model, emitResponses: false,
      })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(samples).toHaveLength(3)
      expect(samples.map(s => s.hostedTools?.map(t => t.profileId) ?? [])).toEqual([[], [], ['openai-responses:web_search']])
      expect(samples[0]!.tools.find(t => t.name === 'access_tool_catalog')?.description).toContain('web_search')
      expect(samples[2]!.tools).toEqual(samples[0]!.tools)
      expect(samples[2]!.tools.some(t => t.name === 'web_search')).toBe(false)
    } finally {
      livePerception.end(callId!)
    }
  })

  // Keep this last: shutdownChatHandlers intentionally closes the module runtime permanently.
  it('persists active Core terminals and keeps stopping Providers after one stop fails', async () => {
    harness.providerName = 'openai-compatible-deepseek'
    const sessionIds = [
      'session-core-shutdown-terminal-order-a',
      'session-core-shutdown-terminal-order-b',
    ] as const
    const samples = new Map<string, Readonly<{
      hold: Promise<void>
      release(): void
      started: Promise<void>
      markStarted(): void
    }>>()
    for (const sessionId of sessionIds) {
      createSession({
        id: sessionId,
        title: `Core shutdown terminal order ${sessionId.at(-1)}`,
        createdAt: 1,
        updatedAt: 1,
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
        harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      })
      let release!: () => void
      let markStarted!: () => void
      samples.set(sessionId, {
        hold: new Promise<void>((resolve) => { release = resolve }),
        release: () => release(),
        started: new Promise<void>((resolve) => { markStarted = resolve }),
        markStarted: () => markStarted(),
      })
    }
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { create_goal: true } }]
    const sampleSignals = new Map<string, AbortSignal>()
    let shutdownGoalCreated = false
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      const sample = samples.get(request.sessionId)
      if (!sample) throw new Error('shutdown_test_sample_missing')
      if (request.sessionId === sessionIds[0] && !shutdownGoalCreated) {
        shutdownGoalCreated = true
        const args = { objective: 'Complete the checks after preserving restart recovery.' }
        yield catalogCall('shutdown-create-goal', 'create_goal', args)
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      sampleSignals.set(request.sessionId, request.signal)
      sample.markStarted()
      await sample.hold
      yield { type: 'text_delta', delta: 'cancelled during shutdown' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const order: string[] = []
    const providerStopError = new Error('Provider stop failed')
    harness.providerStop.mockImplementation((stoppedSessionId?: string) => {
      order.push(`stop:${stoppedSessionId}`)
      samples.get(stoppedSessionId ?? '')?.release()
      if (stoppedSessionId === sessionIds[0]) throw providerStopError
    })
    harness.providerDestroyAll.mockImplementation(() => {
      const terminals = sessionIds.map((sessionId) => (
        readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement?.status ?? 'missing'
      ))
      order.push(`destroy:${terminals.join(',')}`)
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      const dispatches = sessionIds.map((sessionId) => {
        const admission = admittedUserTurn({
          messageId: `core-shutdown-terminal-user-${sessionId.at(-1)}`,
          displayContent: 'keep this turn open',
        })
        return {
          sessionId,
          dispatch: beginChatDispatchToSession({
            sessionId,
            content: admission.displayContent,
            rawUserContent: admission.displayContent,
            userMessageId: admission.messageId,
            rendererUserTurnClaim: 'new',
            userTurnAdmission: admission,
            backendType: 'native_agent',
            apiProvider: 'deepseek',
            model: 'deepseek-v4-flash',
            allowedTools: sessionId === sessionIds[0] ? ['create_goal'] : [],
            requestId: `request-core-shutdown-terminal-order-${sessionId.at(-1)}`,
            emitResponses: false,
          }),
        }
      })

      await Promise.all(dispatches.map(({ dispatch }) => (
        expect(dispatch.admission).resolves.toEqual({ ok: true })
      )))
      await Promise.all(sessionIds.map((sessionId) => samples.get(sessionId)!.started))
      await expect(shutdownChatHandlers()).resolves.toBeUndefined()
      expect(currentChatGoalController()!.readCurrent(sessionIds[0])).toMatchObject({
        status: 'paused', waitReason: 'restarted', activeWorkCount: 0,
        text: 'Complete the checks after preserving restart recovery.',
      })
      await Promise.all(dispatches.map(({ dispatch }) => (
        expect(dispatch.completion).resolves.toMatchObject({
          ok: false,
          errorCode: 'user_cancelled',
        })
      )))

      expect(order).toEqual([
        ...sessionIds.map((sessionId) => `stop:${sessionId}`),
        'destroy:cancelled,cancelled',
      ])
      expect(harness.providerDestroyAll).toHaveBeenCalledOnce()
      expect(consoleError).toHaveBeenCalledWith(
        `[ChatHandler] Shutdown Provider stop (${sessionIds[0]}) failed:`,
        providerStopError,
      )
      for (const sessionId of sessionIds) {
        expect(sampleSignals.get(sessionId)?.reason?.message).toBe('The provider dispatch was cancelled because the chat runtime is shutting down.')
        expect(readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement).toMatchObject({
          status: 'cancelled',
        })
      }
    } finally {
      consoleError.mockRestore()
    }
  })
})
