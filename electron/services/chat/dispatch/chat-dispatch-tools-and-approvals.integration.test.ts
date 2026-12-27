// SPDX-License-Identifier: MPL-2.0
import {
  admittedUserTurn,
  catalogCall,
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
import { EventEmitter, once } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { installServiceConfigurationService, ServiceConfigurationService } from '../../config/service-configuration'
import type { HarnessModelEvent, HarnessModelRequest, JsonObject } from '@hongbaoshu/harness-core'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, type HbsToolApprovalRequestedEvent } from '@shared/permissions/toolApprovals'
import { CLARIFICATION_TOOL_NAME, type ClarificationRequest } from '@shared/tools/clarification'
import { DESKTOP_BUILTIN_TOOL_DESCRIPTIONS } from '@shared/tools/desktopBuiltinToolDescriptions'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { currentStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { currentChatTurnControlService } from '../../harness/sessions/chat-turn-control-service'
import { createSession, updateSessionMeta, getDb, getMessages, getSessionMetadata } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { readHbsHarnessCoreSessionHistory } from '../../persistence/database/hbs-harness-core-session-history-read'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from '../../persistence/database/harness-session-transcript-owner'
import { pendingClarificationRequests, resolvePendingClarificationRequest } from '../permissions/clarification'
import { beginChatDispatchToSession, dispatchChatToSession, handleChatStop, initializeChatRuntime, handleHbsToolApprovalResponse } from './chat-runtime'

describe('chat dispatch workspace tool loop, discovery, and approval flows', () => {
  installChatDispatchHarnessLifecycle('chat-dispatch-tools-')

  it('routes a text chat call invitation to the foreground without issuing a video grant', async () => {
    const sessionId = 'invite-live'
    harness.providerName = 'openai-responses'
    harness.requestedModel = 'gpt-6.1-terra'
    createCoreProfileSession(sessionId, 'Call invitation')
    const send = vi.fn()
    const win = { isDestroyed: () => false, isFocused: () => true, webContents: { isDestroyed: () => false, send } } as unknown as BrowserWindow
    initializeChatRuntime(() => win)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1 && request.tools.some(tool => tool.name === 'request_voice_call')) {
        const args = { video: 'share_window', query: 'Steam' }
        yield { type: 'tool_call', call: { id: 'invite', name: 'request_voice_call', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: '待接听' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const user = admittedUserTurn({ messageId: 'invite-user', displayContent: '邀请我通话并共享 Steam。' })
    try {
      await dispatchChatToSession({ sessionId, userMessageId: user.messageId, rendererUserTurnClaim: 'new',
        content: user.displayContent, rawUserContent: user.displayContent, userTurnAdmission: user,
        requestId: 'invite-request', backendType: 'native_agent', apiProvider: 'openai', model: harness.requestedModel })
      expect(requests[0]?.tools.map(tool => tool.name)).toContain('request_voice_call')
      expect(send.mock.calls.filter(([, event]) => event?.type === 'invite-call').map(([, event]) => event))
        .toEqual([{ type: 'invite-call', sessionId, request: { action: 'share_window', query: 'Steam' } }])
      expect(requests).toHaveLength(2)
    } finally { initializeChatRuntime(() => null) }
  })

  it('delivers an Astra update during a pending question and finishes the same turn after the answer', async () => {
    const sessionId = 'astra-interaction'
    harness.providerName = 'openai-responses'
    harness.requestedModel = 'gpt-6.3-astra'
    createCoreProfileSession(sessionId, 'Interactive')
    const workspace = registerCoreToolWorkspace(sessionId, 'interactive')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace } })
    selectWorkspacePermissionProfile(sessionId)
    const send = vi.fn(), origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), { mainFrame: { url: origin }, getURL: () => origin, isDestroyed: () => false, send })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    const requests: HarnessModelRequest[] = []
    const update = '已完成检查，正在准备报告。'
    const notify = 'send_message_to_user_async'
    const followUp = '另附一行摘要。'
    const question = { task_handle: 'format', questions: [{ key: 'format', prompt: '报告用什么格式？' }] }
    let pendingAtDelivery = false
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1 && request.tools.some(tool => tool.name === notify)) {
        yield { type: 'tool_call', call: { id: 'ask', name: CLARIFICATION_TOOL_NAME, async: true, arguments: question, argumentsJson: JSON.stringify(question) } }
      } else if (requests.length === 2) {
        yield { type: 'tool_call', call: { id: 'update', name: notify, arguments: { message: update }, argumentsJson: JSON.stringify({ message: update }) } }
      } else if (requests.length === 3) {
        const pending = [...pendingClarificationRequests.values()].find(entry => entry.sessionId === sessionId)
        pendingAtDelivery = pending?.request.async === true && send.mock.calls.some(([, payload]) =>
          payload?.type === 'response' && payload.sessionId === sessionId && !payload.isComplete && payload.content.trim() === update)
        if (pending) resolvePendingClarificationRequest({ requestId: pending.request.id, status: 'submitted', answers: { format: { otherText: 'Markdown' } } })
        const args = { task_handles: ['format'] }
        yield { type: 'tool_call', call: { id: 'wait', name: 'wait_for_tools', arguments: args, argumentsJson: JSON.stringify(args) } }
      } else if (requests.length === 4) {
        currentChatTurnControlService()!.enqueue({ type: 'enqueue', sessionId, mode: 'steer', send: {
          sessionId, requestId: 'astra-follow-up', content: followUp, backendType: 'native_agent',
          apiProvider: 'openai', model: harness.requestedModel!, thinkingTier: 'off',
          userTurn: { version: 1, messageId: 'astra-follow-up-user', displayContent: followUp },
        } })
        yield { type: 'done', finishReason: 'stop' }
        return
      } else {
        yield { type: 'text_delta', delta: '已按要求完成报告。' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'done', finishReason: 'tool_calls' }
    } }
    const admission = admittedUserTurn({ messageId: sessionId + '-input', displayContent: '请检查并生成报告' })
    try {
      const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        backendType: 'native_agent', apiProvider: 'openai', model: harness.requestedModel, userMessageId: admission.messageId,
        userTurnAdmission: admission, rendererUserTurnClaim: 'new', requestId: 'astra-initial', thinkingTier: 'off' })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(requests[0]?.tools.map(tool => tool.name)).toContain(notify)
      expect(requests[0]?.tools.find(tool => tool.name === CLARIFICATION_TOOL_NAME)).toMatchObject({
        async: true, description: DESKTOP_BUILTIN_TOOL_DESCRIPTIONS.ask_user_question,
      })
      expect(requests[0]?.systemPrompt).toContain('[HongBaoShu Ask User Question Guidance]')
      expect(pendingAtDelivery).toBe(true)
      expect(requests[2]?.messages.find(message => message.toolResult?.callId === 'update')?.content)
        .toEqual([{ type: 'text', text: '{"accepted":true}' }])
      expect(JSON.stringify(requests.at(-1)?.messages.find(message => message.toolResult?.callId === 'ask')?.content)).toContain('Markdown')
      expect(requests.slice(2).some(request => request.messages.some(message =>
        message.role === 'assistant' && message.content.some(part => part.type === 'text' && part.text.includes(update))))).toBe(false)
      expect(JSON.stringify(requests.at(-1)?.messages.at(-1))).toContain(followUp)
      const snapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
      expect(snapshot?.turns).toHaveLength(1)
      expect(snapshot?.turns[0]?.steeringMessageIds).toEqual(['astra-follow-up-user'])
      expect(snapshot?.messages.filter(message => message.delivery === 'async')).toMatchObject([
        { role: 'assistant', modelVisibility: 'history_only', content: [{ type: 'text', text: update }] },
      ])
      expect(snapshot?.messages.at(-1)?.content).toEqual([{ type: 'text', text: '已按要求完成报告。' }])
    } finally { initializeChatRuntime(() => null) }
  })

  it('enforces surface and workspace choices on explicit, dynamic, and catalog execution paths', async () => {
    const sessionId = 'capability-surface-policy'
    const release = installServiceConfigurationService(new ServiceConfigurationService({
      inventory: vi.fn(), writeAsset: vi.fn(), deleteAsset: vi.fn(), credential: vi.fn(), openAuthorization: vi.fn(), changed: vi.fn(),
    }))
    onTestFinished(() => release())
    harness.providerName = 'openai-compatible-deepseek'
    harness.discoveryMode = 'dynamic'
    harness.imageChannelEnabled = true
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true,
      tools: { file_read: true, search_files: true, generate_image: true, configure_service: true, run_code: false } }]
    createCoreProfileSession(sessionId, 'Workspace policy')
    const workspace = registerCoreToolWorkspace(sessionId, 'workspace-policy')
    fs.writeFileSync(path.join(workspace, 'sample.txt'), 'needle')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace,
      preferredWorkspaceCollectionId: 'demo', imageGenerationExecution: 'openai' } })
    selectWorkspacePermissionProfile(sessionId)
    harness.capabilityRules = [
      { kind: 'tool', id: 'configure_service', surface: 'chat', timing: 'start' },
      { kind: 'tool', id: 'generate_image', surface: 'chat', timing: 'start' },
      { kind: 'tool', id: 'file_read', surface: 'chat', enabled: false },
    ]
    harness.workspaceCollections = { schemaVersion: 1, collections: [{
      id: 'demo', name: 'Demo', workspaceIds: [harness.workspaces[0]!.id], capabilityRules: [
        { kind: 'tool', id: 'search_files', surface: 'chat', timing: 'lookup' },
        { kind: 'tool', id: 'generate_image', surface: 'chat', timing: 'lookup' },
        { kind: 'tool', id: 'file_read', surface: 'chat', enabled: true, timing: 'start' },
      ],
    }] }
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield catalogCall('lookup', 'grep', { pattern: 'needle' })
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', finishReason: 'stop' }
      }
    } }
    const admission = admittedUserTurn({ messageId: sessionId + '-input', displayContent: '请生成图片',
      attachments: [{ type: 'file', name: 'note.txt', mimeType: 'text/plain', content: Buffer.from('sample').toString('base64') }] })
    const result = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', userMessageId: admission.messageId,
      userTurnAdmission: admission, rendererUserTurnClaim: 'new', allowedTools: ['file_read', 'search_files', 'generate_image', 'configure_service'], emitResponses: false })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      const names = request.tools.map(tool => tool.name)
      expect(names).toContain('configure_service')
      for (const name of ['read', 'grep', 'generate_image']) expect(names).not.toContain(name)
      const catalog = request.tools.find(tool => tool.name === 'access_tool_catalog')?.description
      expect(catalog).toContain('generate_image (')
      expect(catalog).toContain('grep (')
      expect(catalog).not.toContain('read (')
    }
    expect(JSON.stringify(requests[1]!.messages.find(message => message.toolResult?.callId === 'lookup')?.content)).toContain('sample.txt:1:needle')
  })

  it('streams search progress through the actual Host and keeps it out of model history', async () => {
    const sessionId = 'host-search-progress'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'search-progress')
    fs.writeFileSync(path.join(workspaceRoot, 'sample.txt'), 'needle\n')
    createSession({ id: sessionId, title: 'Search progress', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['search_files'], 'search-progress'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId)
    const send = vi.fn(), origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), { mainFrame: { url: `${origin}/#/chat` }, getURL: () => `${origin}/#/chat`, isDestroyed: () => false, send })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    try {
      let step = 0
      harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
        if (++step === 1) {
          const args = { pattern: 'needle' }
          yield { type: 'tool_call', call: { id: 'search', name: 'grep', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(JSON.stringify(request.messages)).not.toContain('file_search')
          expect(JSON.stringify(request.messages)).toContain('sample.txt:1:needle')
          yield { type: 'text_delta', delta: 'Found.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      } }
      const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Search for needle.' })
      const outcome = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', allowedTools: ['search_files'] })
      expect(outcome).toMatchObject({ ok: true })
      const messages = send.mock.calls.flatMap(call => call.slice(1)).filter(value => value && typeof value === 'object')
      const progress = messages.filter(message => message.type === 'tool_progress')
      expect(progress.length).toBeGreaterThan(0)
      expect(progress.at(-1)).toMatchObject({ sessionId, callId: 'search', progress: { scannedFiles: 1, matchCount: 1, phase: 'cleanup' } })
      expect(messages.findIndex(message => message.type === 'tool_progress')).toBeLessThan(messages.findIndex(message => message.type === 'tool_result'))
    } finally { initializeChatRuntime(() => null) }
  })

  it('projects discovery only on the current turn and keeps default wire tools stable', async () => {
    const { createOpenAICompatibleHarnessModelRequest } = await import('../../providers/openai-compatible/openai-compatible-harness-model')
    const { estimateModelJsonTokens } = await import('@shared/runtime/context/providerTextTokenEstimate')
    harness.providerName = 'openai-compatible-deepseek'
    harness.imageChannelEnabled = true
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', active: true, tools: { generate_image: true, run_code: false } }]
    const config = { provider: 'deepseek', apiKey: 'fixture', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash' }
    const wires: ReturnType<typeof createOpenAICompatibleHarnessModelRequest>[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      wires.push(createOpenAICompatibleHarnessModelRequest(config, request))
      yield { type: 'text_delta', delta: 'OK' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    for (const mode of ['suggest', 'query', 'dynamic']) {
      harness.discoveryMode = mode
      const sessionId = 'discovery-mode-' + mode
      createCoreProfileSession(sessionId, 'Discovery')
      const workspace = registerCoreToolWorkspace(sessionId, 'discovery')
      updateSessionMeta(sessionId, { metadata: { preferredWorkspacePath: workspace, preferredProjectPath: workspace, imageGenerationExecution: 'openai' } })
      selectWorkspacePermissionProfile(sessionId)
      for (const [index, content] of ['请生成图片', '你好'].entries()) {
        const admission = admittedUserTurn({ messageId: sessionId + '-' + index, displayContent: content })
        const result = await dispatchChatToSession({ sessionId, content, rawUserContent: content, backendType: 'native_agent',
          apiProvider: config.provider, model: config.model, userMessageId: admission.messageId, userTurnAdmission: admission,
          rendererUserTurnClaim: 'new', allowedTools: ['generate_image'], emitResponses: false })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      }
    }
    expect(wires).toHaveLength(6)
    const messages = wires.map(item => JSON.stringify(item.messages))
    expect(messages.map(text => text.includes('宿主本地匹配'))).toEqual([true, false, false, false, true, false])
    expect(messages[0]).toContain('按需工具 generate_image')
    // A promoted tool still carries the explicit route hint, without a catalog lookup suggestion.
    expect(messages[4]).toContain('本轮模型偏好 · 会话 · 指定目标')
    expect(messages[4]).not.toContain('按需工具 generate_image')
    expect(messages[5]).not.toContain('本轮模型偏好')
    expect(messages[0].indexOf('宿主本地匹配')).toBeGreaterThan(messages[0].indexOf('请生成图片'))
    for (const index of [1, 2, 3, 5]) expect(wires[index].tools).toEqual(wires[0].tools)
    expect(JSON.stringify(wires[4].tools)).toContain('sourceImages')
    expect(JSON.stringify(wires[0].tools)).not.toContain('sourceImages')
    const tools = wires.map(item => estimateModelJsonTokens(JSON.stringify(item.tools), 'codex'))
    expect(tools[4]).toBeGreaterThan(tools[0])
  })

  it('runs ordinary main and side Core conversations independently through questions, approval rejection and stop', async () => {
    harness.providerName = 'anthropic-messages'
    const mainId = 'conversation-main-interruptions', sideId = 'conversation-side-interruptions'
    const workspaceRoot = registerCoreToolWorkspace(sideId, 'side-interruptions')
    delete harness.workspaces[0]!.sessionId
    const metadata = { preferredWorkspaceId: harness.workspaces[0]!.id, preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredUseWorktree: false, preferredExecEnvironment: 'local' }
    for (const id of [mainId, sideId]) {
      createCoreProfileSession(id, id)
      updateSessionMeta(id, { metadata: { ...metadata, ...(id === sideId ? { parentSessionId: mainId } : {}) } })
      selectWorkspacePermissionProfile(id)
    }
    const questions = new Map<string, ClarificationRequest>()
    const approvals: HbsToolApprovalRequestedEvent[] = []
    let receiveApproval: (request: HbsToolApprovalRequestedEvent) => void = () => {}
    const approvalReceived = new Promise<HbsToolApprovalRequestedEvent>((resolve) => { receiveApproval = resolve })
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` }, getURL: () => `${origin}/#/chat`, isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) {
          const request = payload as HbsToolApprovalRequestedEvent
          approvals.push(request)
          receiveApproval(request)
        }
        if (channel === 'bridge:message' && payload && typeof payload === 'object' && 'type' in payload && payload.type === 'clarification_request'
          && 'sessionId' in payload && typeof payload.sessionId === 'string' && 'request' in payload) {
          questions.set(payload.sessionId, payload.request as ClarificationRequest)
        }
      },
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        requests.push(request)
        const toolResults = request.messages.filter((message) => message.role === 'tool')
        const secondTurn = request.messages.at(-1)?.role === 'user' && request.messages.at(-1)?.content.some((part) => part.type === 'text' && part.text.includes('Ask before continuing second'))
        if (!toolResults.length || secondTurn) {
          const args = { questions: [{ key: 'choice', title: '选项', prompt: `Choose for ${request.sessionId}`, options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }], allowOther: true }] }
          yield { type: 'tool_call', call: { id: secondTurn ? 'same-second-call-id' : 'same-provider-question-id', name: CLARIFICATION_TOOL_NAME, arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        if (request.sessionId === sideId && toolResults.length === 1) {
          const args = { cmd: "Write-Output 'side must wait for approval'", workdir: workspaceRoot, sandbox_permissions: 'require_escalated', justification: 'Exercise the side session approval response.' }
          yield { type: 'tool_call', call: { id: 'side-command', name: 'exec_command', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }; return
        }
        yield { type: 'text_delta', delta: `Completed ${request.sessionId}` }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const dispatch = (sessionId: string, suffix: string) => {
      const admission = admittedUserTurn({ messageId: `${sessionId}-${suffix}`, displayContent: `Ask before continuing ${suffix}` })
      return beginChatDispatchToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission, backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-sonnet-4-5', allowedTools: [CLARIFICATION_TOOL_NAME, 'run_command'], requestId: `${sessionId}-${suffix}-request`, emitResponses: false })
    }
    const main = dispatch(mainId, 'first'), side = dispatch(sideId, 'first')
    try {
      await expect(main.admission).resolves.toEqual({ ok: true })
      await expect(side.admission).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(questions.size).toBe(2))
      const mainQuestion = questions.get(mainId)!, sideQuestion = questions.get(sideId)!
      expect(mainQuestion.id).not.toBe(sideQuestion.id)
      expect(resolvePendingClarificationRequest({ requestId: sideQuestion.id, status: 'submitted', answers: { choice: { optionIds: ['two'], otherText: 'side answer' } } })).toMatchObject({ ok: true })
      expect(pendingClarificationRequests.has(mainQuestion.id)).toBe(true)
      // Await the actual handoff; real command-policy preparation can be slower under a full CI run.
      // If dispatch settles instead, report that result immediately rather than waiting for a missing event.
      const approval = await Promise.race([
        approvalReceived,
        side.completion.then((result) => { throw new Error(`Side conversation settled before requesting approval: ${JSON.stringify(result)}`) }),
      ])
      expect(approvals).toHaveLength(1)
      expect(approval).toMatchObject({ sessionId: sideId, requestKind: 'full_access' })
      expect(handleHbsToolApprovalResponse({ requestId: approvals[0]!.requestId, decision: 'reject' })).toMatchObject({ ok: true, status: 'accepted' })
      await expect(side.completion).resolves.toMatchObject({ ok: true, completed: true })
      expect(readHbsHarnessCoreSessionHistory({ sessionId: mainId }).turnSettlement?.status).toBe('running')
      expect(pendingClarificationRequests.has(mainQuestion.id)).toBe(true)
      const sideRequests = requests.filter((request) => request.sessionId === sideId)
      expect(JSON.stringify(sideRequests.at(-1)?.messages)).toContain('side answer')
      expect(JSON.stringify(sideRequests.at(-1)?.messages)).toMatch(/denied|rejected|reject/iu)
      expect(harness.workspaceAuthorityWriteCount).toBe(0)
      expect(resolvePendingClarificationRequest({ requestId: mainQuestion.id, status: 'submitted', answers: { choice: { optionIds: ['one'], otherText: 'main answer' } } })).toMatchObject({ ok: true })
      await expect(main.completion).resolves.toMatchObject({ ok: true, completed: true })
      expect(JSON.stringify(requests.filter((request) => request.sessionId === mainId).at(-1)?.messages)).not.toContain('side answer')
      expect(getMessages(mainId).filter((message) => message.role === 'user').map((message) => message.id)).toEqual([`${mainId}-first`])
      expect(getMessages(sideId).filter((message) => message.role === 'user').map((message) => message.id)).toEqual([`${sideId}-first`])

      questions.clear()
      const mainWaiting = dispatch(mainId, 'second'), sideWaiting = dispatch(sideId, 'second')
      await expect(mainWaiting.admission).resolves.toEqual({ ok: true }); await expect(sideWaiting.admission).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(questions.size).toBe(2))
      const stopped = await handleChatStop(sideId)
      expect(stopped.historyMutations.map((mutation) => mutation.sessionId)).toEqual([sideId])
      await expect(sideWaiting.completion).resolves.toMatchObject({ ok: false, errorCode: 'user_cancelled' })
      expect(readHbsHarnessCoreSessionHistory({ sessionId: mainId }).turnSettlement?.status).toBe('running')
      expect(pendingClarificationRequests.has(questions.get(mainId)!.id)).toBe(true)
      await handleChatStop(mainId)
      await expect(mainWaiting.completion).resolves.toMatchObject({ ok: false, errorCode: 'user_cancelled' })
    } finally {
      await handleChatStop(mainId); await handleChatStop(sideId)
      initializeChatRuntime(() => null)
    }
  }, 60_000)

  it.each(['openai-responses', 'openai-compatible'] as const)('preserves OpenAI %s tool progress, calls and results through public dispatch', async (protocol) => {
    harness.providerName = protocol === 'openai-responses' ? protocol : 'openai-compatible-openai'
    const sessionId = `session-${protocol}-tool-reference`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, `${protocol}-tool-reference`)
    fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'OpenAI route tool reference proof', 'utf8')
    createSession({
      id: sessionId, title: 'OpenAI tool references', createdAt: 1, updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(workspaceRoot, ['file_read'], 'openai-reference-integration'),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const projected: Record<string, unknown>[] = []
    const origin = 'http://127.0.0.1:5173'
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` }, getURL: () => `${origin}/#/chat`, isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === 'bridge:message' && payload && typeof payload === 'object') projected.push(payload as Record<string, unknown>)
      },
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: true },
      async *stream(request) {
        requests.push(request)
        if (!request.messages.some((message) => message.role === 'tool')) {
          yield { type: 'reasoning_delta', delta: 'Read the file.' }
          yield { type: 'tool_call_delta', callId: 'openai-read', name: 'read', argumentsDelta: '{"path":' }
          yield { type: 'tool_call_delta', callId: 'openai-read', argumentsDelta: '"notes.txt"}' }
          yield { type: 'tool_call', call: { id: 'openai-read', name: 'read', arguments: { path: 'notes.txt' }, argumentsJson: '{"path":"notes.txt"}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Read complete.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    harness.providerAcquireHarnessCoreSessionModelLease.mockImplementation(() => ({
      ownerIdentity: `test-owner:${harness.providerName}`,
      model: harness.rawHarnessModel, toolCallReferenceProtocol: protocol,
      release: harness.providerReleaseHarnessCoreSessionModelLease,
    }))
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Read notes.txt.' })
    try {
      expect(await dispatchChatToSession({
        sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
        userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
        backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-5.6', allowedTools: ['file_read'],
        requestId: `${sessionId}-request`, emitResponses: true,
      })).toMatchObject({ ok: true, completed: true })
      const toolEvents = projected.filter((event) => ['tool_call_delta', 'tool_call', 'tool_result'].includes(String(event.type)))
      expect(toolEvents.map((event) => event.type)).toEqual(['tool_call_delta', 'tool_call_delta', 'tool_call', 'tool_result'])
      expect(toolEvents.every((event) => event.callId === 'openai-read')).toBe(true)
      expect(toolEvents.map((event) => event.providerToolCallRef)).toEqual(Array(4).fill(expect.objectContaining({ protocol, turnSequence: 1, toolCallId: 'openai-read' })))
      expect(toolEvents[3]).toMatchObject({ success: true })
      expect(JSON.stringify(toolEvents[3])).toContain('OpenAI route tool reference proof')
      expect(requests).toHaveLength(2)
      expect(requests[1]?.messages.find((message) => message.role === 'tool')?.toolResult?.status).toBe('completed')
      expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    } finally {
      initializeChatRuntime(() => null)
    }
  })

  it.each([
    { provider: 'openai-codex', adapter: 'openai-codex-oauth' },
    { provider: 'openai', adapter: 'openai-responses' },
  ])('completes a $provider tool turn with a workspace preset and an unverified MCP manifest', async ({ provider, adapter }) => {
    harness.providerName = adapter
    harness.requestedModel = 'gpt-6-luna'
    const sessionId = `session-${provider}-workspace-preset`
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'codex-workspace-preset')
    const presetRoot = path.join(workspaceRoot, '.hongbaoshu', 'tool-presets')
    const mcpRoot = path.join(workspaceRoot, '.hongbaoshu', 'mcp', 'workspace-docs-browser')
    fs.mkdirSync(presetRoot, { recursive: true })
    fs.mkdirSync(mcpRoot, { recursive: true })
    fs.writeFileSync(path.join(presetRoot, 'safe-readonly.json'), JSON.stringify({
      id: 'safe-readonly', kind: 'tool-preset', schemaVersion: 1, version: '0.2.0', name: 'Safe Readonly',
      source: 'local', scope: 'workspace', enabled: true, readOnly: true,
      toolNames: ['glob_files', 'search_files', 'list_files', 'file_read', 'runtime.list_domains'],
    }))
    fs.writeFileSync(path.join(mcpRoot, 'server.json'), JSON.stringify({
      id: 'workspace-docs-browser', kind: 'mcp-server', schemaVersion: 1, version: '0.2.0', name: 'Workspace Docs Browser',
      source: 'local', scope: 'workspace', enabled: true, transport: 'stdio', command: 'never-launch-test-mcp',
      capabilityHints: ['docs.read', 'docs.search', 'plans.read', 'assets.inspect'], workspaceScoped: true,
    }))
    fs.writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"hongbaoshu-workbench","scripts":{"dev":"vite"}}')
    harness.agentProfiles = [{ id: 'master', kind: 'coordinator', skillRefs: [],
      toolPresetRefs: [{ kind: 'tool-preset', id: 'safe-readonly' }],
      mcpRefs: [{ kind: 'mcp-server', id: 'workspace-docs-browser' }],
    }]
    createCoreProfileSession(sessionId, 'OpenAI Codex workspace tool preset')
    updateSessionMeta(sessionId, { metadata: { preferredWorkspaceId: harness.workspaces[0]!.id,
      preferredWorkspacePath: workspaceRoot, preferredProjectPath: workspaceRoot, preferredExecEnvironment: 'local' } })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          const names = request.tools.map(tool => tool.name)
          expect(names.filter(name => name === 'read')).toEqual(['read'])
          expect(names).not.toContain('docs.read')
          const args = { path: 'package.json' }
          yield { type: 'tool_call', call: { id: 'read-package', name: 'read', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        const result = request.messages.find(message => message.role === 'tool')
        expect(result?.toolResult).toMatchObject({ callId: 'read-package', toolName: 'read', isError: false })
        expect(JSON.stringify(result?.content)).toContain('hongbaoshu-workbench')
        yield { type: 'text_delta', delta: 'hongbaoshu-workbench\nvite' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: '请调用一次文件读取工具（file_read），读取当前工作区根目录的 package.json。' })

    const result = await dispatchChatToSession({
      sessionId, content: admission.displayContent, rawUserContent: admission.displayContent,
      userMessageId: admission.messageId, rendererUserTurnClaim: 'new', userTurnAdmission: admission,
      backendType: 'native_agent', apiProvider: provider, model: 'gpt-6-luna', emitResponses: false,
    })

    expect(getSessionMetadata(sessionId)?.agentCapabilityRegistry).toMatchObject({ entries: expect.arrayContaining([
      expect.objectContaining({ name: 'file_read', kind: 'tool-preset.tool', sourceRef: expect.objectContaining({ id: 'safe-readonly' }) }),
      expect.objectContaining({ name: 'docs.read', kind: 'mcp.tool', audit: expect.objectContaining({ executable: false }) }),
    ]) })
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true, assistantResponseText: 'hongbaoshu-workbench\nvite' })
    expect(requests).toHaveLength(2)
    expect(readHbsHarnessCoreSessionHistory({ sessionId }).turnSettlement).toMatchObject({ status: 'completed' })
  })

  it('keeps an unsupported xAI Host-tool turn unassigned instead of claiming legacy', async () => {
    harness.providerName = 'xai-responses'
    harness.rawHarnessModel = createChunkBackedRawHarnessModel(
      (params) => harness.providerSendHarnessCoreModelMessage(params),
      false,
    )
    const sessionId = 'session-xai-legacy-main-read-tool'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'xai-legacy-main-read-tool')
    createSession({
      id: sessionId,
      title: 'xAI legacy Main read tool',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(
        workspaceRoot,
        ['file_read'],
        'xai-legacy-read-tool-integration',
      ),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const admission = admittedUserTurn({
      messageId: 'xai-legacy-main-read-user',
      displayContent: 'Read notes.txt if the active Provider supports it.',
    })

    await expect(dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'xai',
      model: 'grok-4.5',
      allowedTools: ['file_read'],
      requestId: 'request-xai-legacy-main-read-tool',
      emitResponses: false,
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_core_tool_model_unavailable',
    })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerAcquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.providerReleaseHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'unassigned_v1' },
    )
    expect(getMessages(sessionId)).toEqual([])
  })

  it.each([
    { version: 'v1', direct: [], deferred: [] },
    { version: 'v2', direct: [], deferred: [] },
    { version: 'v1', direct: ['dispatch_agent_task'], deferred: ['inspect_workflows', 'get_goal'] },
    { version: 'v2', direct: ['wait_for_activity'], deferred: ['start_workflow', 'get_goal'] },
  ])('narrows mounted session tools to the explicit caller selection ($version, $direct, $deferred)', async ({ version, direct, deferred }) => {
    expect(currentAgentTaskService()).toBeDefined()
    expect(currentStageWorkflowService()).toBeDefined()
    expect(currentChatGoalController()).toBeDefined()
    const sessionId = `explicit-session-tools-${version}-${direct.length}`
    const workspace = registerCoreToolWorkspace(sessionId, 'explicit-selection')
    const allowedTools = ['file_read', ...direct, ...deferred]
    createSession({ id: sessionId, title: 'Scoped tools', createdAt: 1, updatedAt: 1,
      metadata: { ...durableCoreWorkspaceToolMetadata(workspace, allowedTools, 'explicit-selection'), asyncToolSurfaceVersion: version },
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'unassigned_v1' })
    selectWorkspacePermissionProfile(sessionId)
    const requests: HarnessModelRequest[] = []
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false }, async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'list', name: 'access_tool_catalog', arguments: {}, argumentsJson: '{}' } }
      } else if (requests.length === 2) yield catalogCall('read-goal', 'get_goal', {})
      else yield { type: 'text_delta', delta: 'Finished.' }
      yield { type: 'done' }
    } }
    const admission = admittedUserTurn({ messageId: `${sessionId}-user`, displayContent: 'Check the available tools.' })
    const outcome = await dispatchChatToSession({ sessionId, content: admission.displayContent, rawUserContent: admission.displayContent, userMessageId: admission.messageId,
      userTurnAdmission: admission, rendererUserTurnClaim: 'new', backendType: 'native_agent', apiProvider: 'deepseek',
      model: 'deepseek-v4-flash', allowedTools, emitResponses: false })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true })
    expect(requests).toHaveLength(3)
    const sessionTools = new Set(['dispatch_agent_task', 'inspect_agent_tasks', 'send_agent_message', 'interrupt_agent',
      'list_task_activity', 'followup_agent_task', 'wait_for_activity', 'read_task_result', 'control_task_worktree', 'transfer_task_service',
      'start_workflow', 'inspect_workflows', 'control_workflow', 'get_goal', 'create_goal', 'update_goal'])
    const names = requests[0]!.tools.map(tool => tool.name)
    expect(names).toContain('read')
    expect(names.filter(name => sessionTools.has(name))).toEqual(direct)
    const description = requests[0]!.tools.find(tool => tool.name === 'access_tool_catalog')!.description!
    const listed = requests[1]!.messages.find(message => message.toolResult?.callId === 'list')!.content[0]!
    if (listed.type !== 'text') throw new Error('Expected a catalog listing.')
    expect((JSON.parse(listed.text) as string[]).filter(name => sessionTools.has(name)).sort()).toEqual([...deferred].sort())
    for (const name of sessionTools) expect(description.includes(`${name} (`), name).toBe(deferred.includes(name))
    const read = requests[2]!.messages.find(message => message.toolResult?.callId === 'read-goal')
    expect(read?.toolResult?.status).toBe(deferred.includes('get_goal') ? 'completed' : 'failed')
  })

  it('continues model-only after a real durable Core tool turn', async () => {
    harness.providerName = 'anthropic-messages'
    const sessionId = 'session-durable-core-main-read-tool'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'core-main-read-tool')
    fs.writeFileSync(
      path.join(workspaceRoot, 'notes.txt'),
      'production Core read proof\nsecond line\n',
      'utf8',
    )
    createSession({
      id: sessionId,
      title: 'Durable Core Main read tool',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(
        workspaceRoot,
        ['file_read'],
        'core-read-tool-integration',
      ),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    const rawRequests: HarnessModelRequest[] = []
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        const hasToolResult = request.messages.some((message) => message.role === 'tool')
        if (!hasToolResult) {
          yield {
            type: 'tool_call',
            call: {
              id: 'call-core-main-read-tool',
              name: 'read',
              arguments: { path: 'notes.txt' },
              argumentsJson: '{"path":"notes.txt"}',
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'The Main-bound file was read.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const admission = admittedUserTurn({
      messageId: 'durable-core-main-read-user',
      displayContent: 'Read notes.txt and confirm it.',
    })

    const dispatchResult = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: ['file_read'],
      requestId: 'request-durable-core-main-read-tool',
      emitResponses: false,
    })
    expect(dispatchResult).toMatchObject({ ok: true, completed: true })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerAcquireHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(harness.providerReleaseHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(harness.workspaceAuthorityPathResolutionCount).toBeGreaterThan(0)
    expect(rawRequests).toHaveLength(2)
    const toolResult = rawRequests[1]?.messages.find((message) => message.role === 'tool')
    expect(toolResult?.toolResult).toMatchObject({
      callId: 'call-core-main-read-tool',
      toolName: 'read',
      status: 'completed',
      isError: false,
    })
    expect(toolResult?.content).toEqual([
      expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('production Core read proof'),
      }),
    ])
    const durableHistory = readHbsHarnessCoreSessionHistory({ sessionId })
    const durableSnapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(durableHistory.turnSettlement).toMatchObject({ status: 'completed' })
    expect(durableHistory.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
    ])
    expect(durableSnapshot?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    expect(new Set(durableSnapshot?.messages.map((message) => message.id)).size).toBe(4)
    expect(JSON.parse(durableHistory.messages[1]?.toolCalls ?? '[]')).toEqual([
      expect.objectContaining({
        id: 'call-core-main-read-tool',
        name: 'read',
        status: 'completed',
        result: expect.stringContaining('production Core read proof'),
      }),
    ])
    expect(durableSnapshot?.messages[2]).toMatchObject({
      role: 'tool',
      content: [expect.objectContaining({
        type: 'text',
        text: expect.stringContaining('production Core read proof'),
      })],
      toolResult: expect.objectContaining({
        callId: 'call-core-main-read-tool',
        toolName: 'read',
        status: 'completed',
        isError: false,
      }),
    })
    expect(durableSnapshot?.messages[3]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'The Main-bound file was read.' }],
    })
    expect(getMessages(sessionId).map((message) => message.id)).toEqual(
      durableSnapshot?.messages.map((message) => message.id),
    )
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'core_v1' },
    )

    const followUp = admittedUserTurn({
      messageId: 'durable-core-main-read-follow-up-user',
      displayContent: 'Now answer once more without using a tool.',
    })
    await expect(dispatchChatToSession({
      sessionId,
      content: followUp.displayContent,
      rawUserContent: followUp.displayContent,
      userMessageId: followUp.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: followUp,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: [],
      requestId: 'request-durable-core-main-read-follow-up',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerAcquireHarnessCoreSessionModelLease).toHaveBeenCalledTimes(2)
    expect(harness.providerReleaseHarnessCoreSessionModelLease).toHaveBeenCalledTimes(2)
    expect(rawRequests).toHaveLength(3)
    // User attachments can arrive through steering after this sampling starts.
    // The session reader can read future attachments without granting workspace access.
    expect(rawRequests[2]?.tools.map(tool => tool.name)).toEqual([
      'read',
      'read_tool_result', 'access_tool_catalog', 'run_tool_script',
    ])
    expect(rawRequests[2]?.messages.some((message) => message.role === 'tool')).toBe(true)
    expect(rawRequests[2]?.messages.at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: expect.stringContaining(followUp.displayContent) }],
    })
    const continuedSnapshot = await createHbsHarnessStorage({
      resolveDatabase: getDb,
    }).load(sessionId)
    expect(continuedSnapshot?.turns).toHaveLength(2)
    expect(continuedSnapshot?.messages.slice(-2)).toMatchObject([{
      role: 'user',
      content: [{ type: 'text', text: expect.stringContaining(followUp.displayContent) }],
    }, {
      role: 'assistant',
      content: [{ type: 'text', text: 'The Main-bound file was read.' }],
    }])
  })

  it('runs a real Main-bound file write through the durable Core tool loop', async () => {
    harness.providerName = 'anthropic-messages'
    const sessionId = 'session-durable-core-main-write-tool'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'core-main-write-tool')
    const targetPath = path.join(workspaceRoot, 'core-created.txt')
    createSession({
      id: sessionId,
      title: 'Durable Core Main write tool',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(
        workspaceRoot,
        ['file_write'],
        'core-write-tool-integration',
      ),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    selectWorkspacePermissionProfile(sessionId)
    const rawRequests: HarnessModelRequest[] = []
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
        rawRequests.push(request)
        const hasToolResult = request.messages.some((message) => message.role === 'tool')
        if (!hasToolResult) {
          yield {
            type: 'tool_call',
            call: {
              id: 'call-core-main-write-tool',
              name: 'write',
              arguments: {
                path: 'core-created.txt',
                content: 'written once by the durable Core loop\n',
              },
              argumentsJson: JSON.stringify({
                path: 'core-created.txt',
                content: 'written once by the durable Core loop\n',
              }),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'The Main-bound file was written.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const admission = admittedUserTurn({
      messageId: 'durable-core-main-write-user',
      displayContent: 'Create core-created.txt once.',
    })

    const dispatchResult = await dispatchChatToSession({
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
      requestId: 'request-durable-core-main-write-tool',
      emitResponses: false,
    })
    expect(dispatchResult).toMatchObject({ ok: true, completed: true })

    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerAcquireHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(harness.providerReleaseHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(rawRequests).toHaveLength(2)
    expect(rawRequests[0]?.tools.map((tool) => tool.name)).toEqual([
      'write',
      'read',
      'read_tool_result', 'access_tool_catalog', 'run_tool_script',
    ])
    const toolResult = rawRequests[1]?.messages.find((message) => message.role === 'tool')
    expect(toolResult?.toolResult).toMatchObject({
      callId: 'call-core-main-write-tool',
      toolName: 'write',
      status: 'completed',
      isError: false,
    })
    expect(harness.workspaceAuthorityWriteCount).toBe(1)
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('written once by the durable Core loop\n')

    const durableHistory = readHbsHarnessCoreSessionHistory({ sessionId })
    const durableSnapshot = await createHbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    expect(durableHistory.turnSettlement).toMatchObject({ status: 'completed' })
    expect(durableHistory.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'assistant',
    ])
    expect(durableSnapshot?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    expect(durableSnapshot?.messages[1]).toMatchObject({
      role: 'assistant',
      toolCalls: [expect.objectContaining({
        id: 'call-core-main-write-tool',
        name: 'write',
      })],
    })
    expect(durableSnapshot?.messages[2]).toMatchObject({
      role: 'tool',
      toolResult: expect.objectContaining({
        callId: 'call-core-main-write-tool',
        toolName: 'write',
        status: 'completed',
        isError: false,
      }),
    })
    expect(durableSnapshot?.messages[1]?.toolCalls?.[0]?.id).toBe(
      durableSnapshot?.messages[2]?.toolResult?.callId,
    )
    expect(durableSnapshot?.messages[1]?.toolCalls?.[0]?.name).toBe(
      durableSnapshot?.messages[2]?.toolResult?.toolName,
    )
    expect(durableSnapshot?.messages[3]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'The Main-bound file was written.' }],
    })
    expect(JSON.parse(durableHistory.messages[1]?.toolCalls ?? '[]')).toEqual([
      expect.objectContaining({
        id: 'call-core-main-write-tool',
        name: 'write',
        status: 'completed',
      }),
    ])
    expect(getMessages(sessionId).map((message) => message.id)).toEqual(
      durableSnapshot?.messages.map((message) => message.id),
    )
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'core_v1' },
    )
  })

  it('fails closed when a Core-owned read tool surface carries a forged capability identity', async () => {
    harness.providerName = 'anthropic-messages'
    harness.rawHarnessModel = createChunkBackedRawHarnessModel(
      (params) => harness.providerSendHarnessCoreModelMessage(params),
      true,
    )
    const sessionId = 'session-core-forged-read-tool-surface'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'core-forged-read-tool')
    createSession({
      id: sessionId,
      title: 'Core forged read tool surface',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(
        workspaceRoot,
        ['file_read'],
        'core-read-tool-integration',
      ),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'core_v1',
    })
    const forgedFileRead = {
      ...createBuiltinCapability('file_read'),
      name: 'search_files',
    }
    const admission = admittedUserTurn({
      messageId: 'core-forged-read-tool-user',
      displayContent: 'Use the admitted read capability.',
    })
    const dispatchResult = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: ['file_read'],
      capabilityEntries: [forgedFileRead],
      requestId: 'request-core-forged-read-tool-surface',
      emitResponses: false,
    })
    expect(dispatchResult).toMatchObject({
      ok: false,
      errorCode: 'chat_session_core_route_unsupported',
    })

    expect(harness.providerAcquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    expect(getMessages(sessionId)).toEqual([])
  })

  it('does not fall back or claim ownership when Host tool binding issuance throws', async () => {
    harness.providerName = 'anthropic-messages'
    const sessionId = 'session-unassigned-read-tool-binding-failure'
    const workspaceRoot = registerCoreToolWorkspace(sessionId, 'unassigned-binding-failure')
    createSession({
      id: sessionId,
      title: 'Unassigned read tool binding failure',
      createdAt: 1,
      updatedAt: 1,
      metadata: durableCoreWorkspaceToolMetadata(
        workspaceRoot,
        ['file_read'],
        'core-read-tool-integration',
      ),
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    })
    harness.rawHarnessModel = Object.freeze({
      capabilities: Object.freeze({ toolCalls: true, reasoning: false }),
      async *stream(): AsyncGenerator<HarnessModelEvent> {
        yield { type: 'text_delta', delta: 'This must never be sampled.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    harness.workspaceToolBindingFailuresRemaining = 1
    const admission = admittedUserTurn({
      messageId: 'unassigned-read-tool-binding-failure-user',
      displayContent: 'Use the admitted read capability.',
    })

    const dispatchResult = await dispatchChatToSession({
      sessionId,
      content: admission.displayContent,
      rawUserContent: admission.displayContent,
      userMessageId: admission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      model: 'claude-sonnet-4-5',
      allowedTools: ['file_read'],
      requestId: 'request-unassigned-read-tool-binding-failure',
      emitResponses: false,
    })
    expect(dispatchResult).toMatchObject({ ok: false })

    expect(harness.workspaceToolBindingFailuresRemaining).toBe(0)
    expect(harness.providerAcquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.providerReleaseHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(harness.providerSendHarnessCoreModelMessage).not.toHaveBeenCalled()
    expect(harness.providerSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.workspaceAuthorityPathResolutionCount).toBe(0)
    expect(getMessages(sessionId)).toEqual([])
    expect(getSessionMetadata(sessionId)).toHaveProperty(
      HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY,
      { schemaVersion: 1, owner: 'unassigned_v1' },
    )
  })

  it.each(['full_access', 'request', 'approve_for_me'] as const)('runs local file tools in an unbound session and retains its execution directory on the next turn (%s)', async mode => {
    const sessionId = `unbound-local-execution-${mode}`
    createCoreProfileSession(sessionId, 'No project required')
    selectWorkspacePermissionProfile(sessionId, mode === 'approve_for_me' ? 'reviewer' : 'user', mode === 'full_access' ? ':danger-full-access' : ':workspace')
    const outside = path.join(harness.storageRoot, 'unbound-external.txt')
    fs.writeFileSync(outside, 'outside alpha', 'utf8')
    const origin = 'http://127.0.0.1:5173'
    let externalApprovalPrompts = 0
    let reviewerSamples = 0
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${origin}/#/chat` },
      getURL: () => `${origin}/#/chat`,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === HBS_TOOL_APPROVAL_REQUESTED_CHANNEL) {
          externalApprovalPrompts += 1
          const event = payload as HbsToolApprovalRequestedEvent
          queueMicrotask(() => {
            handleHbsToolApprovalResponse({ requestId: event.requestId, decision: 'allow_once' })
          })
        }
      },
    })
    const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false }) as unknown as BrowserWindow
    if (mode === 'request') {
      initializeChatRuntime(() => win, { kind: 'development-origin', origin })
    }
    const steps: Array<{ name: string; arguments: JsonObject }> = [
      { name: 'write', arguments: { path: 'session-output.txt', content: 'durable local alpha' } },
      { name: 'read', arguments: { path: outside } },
      { name: 'edit', arguments: { path: mode === 'full_access' ? outside : 'session-output.txt', edits: [{ old_string: 'alpha', new_string: 'beta' }] } },
      { name: 'read', arguments: { path: 'session-output.txt' } },
    ]
    let samples = 0
    harness.rawHarnessModel = { capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: true }, async *stream(request) {
      if (request.finalOutput?.name === 'hbs_approval_review') {
        reviewerSamples += 1
        yield { type: 'text_delta', delta: '{"outcome":"allow"}' }
        yield { type: 'final_output', value: { outcome: 'allow' } }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      const step = samples++
      expect(request.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'exec_command']))
      for (const message of request.messages.filter(message => message.toolResult)) expect(message.toolResult?.status, JSON.stringify(message)).toBe('completed')
      const call = steps[step]
      if (call) {
        yield { type: 'tool_call', call: { id: `unbound-${step}`, name: call.name, arguments: call.arguments, argumentsJson: JSON.stringify(call.arguments) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', delta: 'Local work complete.' }; yield { type: 'done' } }
    } }
    const send = async (id: string) => {
      const user = admittedUserTurn({ messageId: id, displayContent: 'Read and update the requested local files.' })
      return dispatchChatToSession({ sessionId, content: user.displayContent, rawUserContent: user.displayContent, userMessageId: id,
        rendererUserTurnClaim: 'new', userTurnAdmission: user, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash',
        requestId: id, emitResponses: false })
    }
    try {
      const firstTurn = await send('unbound-user')
      expect(firstTurn, JSON.stringify(firstTurn)).toMatchObject({ ok: true, completed: true })
      expect(fs.readFileSync(outside, 'utf8')).toBe(mode === 'full_access' ? 'outside beta' : 'outside alpha')
      if (mode === 'request') expect(externalApprovalPrompts).toBe(1)
      if (mode === 'approve_for_me') expect(reviewerSamples).toBe(1)
      // Resume and read the relative output again; no UI workspace was registered.
      steps[5] = { name: 'read', arguments: { path: 'session-output.txt' } }
      expect(await send('unbound-followup')).toMatchObject({ ok: true, completed: true })
      expect(harness.workspaces).toEqual([])
      const metadata = getSessionMetadata(sessionId)
      expect(metadata?.preferredWorkspacePath).toBeUndefined()
      expect(metadata?.preferredWorkspaceId).toBeUndefined()
    } finally {
      if (mode === 'request') initializeChatRuntime(() => null)
    }
  })
})
