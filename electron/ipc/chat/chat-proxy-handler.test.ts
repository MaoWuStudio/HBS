// SPDX-License-Identifier: MPL-2.0
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import Database from 'better-sqlite3'
import { CHAT_TURN_CONTROL_CHANNEL } from '@shared/chat/chatTurnControl'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HBS_TOOL_APPROVAL_RESPOND_CHANNEL } from '@shared/permissions/toolApprovals'
import { SELECTION_AI_COMPLETE_CHANNEL } from '@shared/selection-ai/selectionAiCompletion'
import {
  SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL,
  SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL,
  SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL,
} from '@shared/selection-ai/selectionAiPersistedRun'
import type { DispatchChatParams } from '../../services/chat/dispatch/chat-runtime'

const harness = vi.hoisted(() => ({
  isolatedStorageDir: '',
  initializeChatRuntime: vi.fn(),
  beginChatSend: vi.fn((_params: unknown) => ({
    admission: Promise.resolve({ ok: true }),
    completion: Promise.resolve({ ok: true }),
  })),
  beginChatDispatchToSession: vi.fn(),
  handleSelectionAiComplete: vi.fn(async (_params: unknown) => ({ ok: true })),
  reservePersistedSelectionAiRun: vi.fn(() => ({ ok: true })),
  completePersistedSelectionAiRun: vi.fn(async (_payload: unknown) => ({ ok: true })),
  cancelPersistedSelectionAiRun: vi.fn((_payload: unknown) => ({ ok: true })),
  persistedSelectionAiOptions: null as null | {
    onHistoryCommit?: (source: string, mutation: Record<string, unknown>) => void
  },
  handleChatContinue: vi.fn(async () => ({ ok: true })),
  handleChatStop: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean; historyMutations?: unknown[] }>>(async () => ({ ok: true })),
  handleHbsToolApprovalResponse: vi.fn(async () => ({ ok: true })),
  handleChatClearSession: vi.fn(async () => ({ ok: true })),
  handleRuntimeContextLedger: vi.fn(async () => ({ ok: true })),
  shutdownChatHandlers: vi.fn(),
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock()
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../../services/persistence/app-storage-paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/persistence/app-storage-paths')>()
  return {
    ...actual,
    resolveAppStorageBaseDir: () => (harness.isolatedStorageDir ? harness.isolatedStorageDir : actual.resolveAppStorageBaseDir()),
  }
})

vi.mock('../../services/chat/dispatch/chat-runtime', () => ({
  initializeChatRuntime: harness.initializeChatRuntime,
  beginChatSend: harness.beginChatSend,
  beginChatDispatchToSession: harness.beginChatDispatchToSession,
  handleSelectionAiComplete: harness.handleSelectionAiComplete,
  handleChatContinue: harness.handleChatContinue,
  handleChatStop: harness.handleChatStop,
  handleHbsToolApprovalResponse: harness.handleHbsToolApprovalResponse,
  handleChatClearSession: harness.handleChatClearSession,
  handleRuntimeContextLedger: harness.handleRuntimeContextLedger,
  shutdownChatHandlers: harness.shutdownChatHandlers,
}))

vi.mock('../../services/chat/selection-ai/selection-ai-persisted-run-coordinator', () => ({
  SelectionAiPersistedRunCoordinator: class {
    constructor(options: { onHistoryCommit?: (source: string, mutation: Record<string, unknown>) => void }) {
      harness.persistedSelectionAiOptions = options
    }
    reserve() { return harness.reservePersistedSelectionAiRun() }
    complete(payload: unknown) { return harness.completePersistedSelectionAiRun(payload) }
    cancel(payload: unknown) { return harness.cancelPersistedSelectionAiRun(payload) }
  },
}))

import { normalizeQueuedChatSendRequest } from '../../services/chat/dispatch/chat-user-turn-admission'
import { pendingClarificationRequests, resetPendingClarificationRequestsForTests } from '../../services/chat/permissions/clarification'
import { installChatTurnControlService } from '../../services/harness/sessions/chat-turn-control-service'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../../services/notifications/workbench-notification-events'
import { closeDatabase, getDb, initDatabase } from '../../services/persistence/database/app-database'
import { ChatTurnControlStore, ensureChatTurnControlSchema } from '../../services/persistence/database/chat-turn-control-store'
import { encodeFixture } from '../../services/providers/assets/test-support/image-fixtures.mts'
import { invalidViewImageFixtures } from '../../services/providers/assets/test-support/view-image-fixtures'
import { createMainOwnedSession } from '../../services/persistence/main-owned-session-service'
import { tryAcquireMainSessionOperation } from '../../services/session-operations/main-session-operation-admission'
import { defaultPersistLiveVoiceTurn, type LiveVoiceSessionUpdate } from '../../services/voice/live-voice-session-service'
import {
  compactMessageTextForVoice,
  createHostLiveVoiceSessionAgentBridge,
  extractVoiceBroadcastSummary,
  formatVoiceStartupSessionContext,
} from '../runtime/voice-session-agent-bridge'

const pinnedLocation = { kind: 'development-origin', origin: 'http://localhost:5173' } as const

function handler(channel: string) {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered as (...args: unknown[]) => Promise<unknown>
}

function createTrustedRenderer() {
  const mainFrame = { url: 'http://localhost:5173/#/chat' }
  const webContents = { mainFrame, getURL: () => mainFrame.url, isDestroyed: () => false, send: vi.fn() }
  return {
    mainFrame,
    webContents,
    window: { isDestroyed: () => false, webContents },
    event: { sender: webContents, senderFrame: mainFrame },
  }
}

function chatSendParams() {
  return {
    sessionId: 'session-1',
    content: 'hello',
    rawUserContent: 'hello',
    userMessageId: 'existing-user',
    backendType: 'native_agent',
    apiProvider: 'deepseek',
    model: 'deepseek-v4-flash',
    emitResponses: false,
  }
}

function selectionAiCompleteParams(overrides?: Partial<{ surface: 'documents' | 'plan' | 'skill'; outputMode: 'replacement' | 'answer' }>) {
  return {
    requestId: 'selection-request-1',
    surface: overrides?.surface ?? 'documents',
    outputMode: overrides?.outputMode ?? 'replacement',
    userPrompt: 'Explain the selected text.',
    backendType: 'native_agent',
    apiProvider: 'openai',
    model: 'gpt-test',
    thinkingTier: 'mid',
  }
}

function chatChannelPayloads(): Array<[string, unknown]> {
  return [
    ['chat:send', chatSendParams()],
    [SELECTION_AI_COMPLETE_CHANNEL, selectionAiCompleteParams()],
    [SELECTION_AI_PERSISTED_RUN_RESERVE_CHANNEL, undefined],
    [SELECTION_AI_PERSISTED_RUN_COMPLETE_CHANNEL, { content: 'selection' }],
    [SELECTION_AI_PERSISTED_RUN_CANCEL_CHANNEL, { requestId: 'selection-1' }],
    ['chat:continue', { sessionId: 'session-1', continuationMessageId: 'assistant-1' }],
    ['chat:stop', 'session-1'],
    [HBS_TOOL_APPROVAL_RESPOND_CHANNEL, { requestId: 'approval-request-1', decision: 'reject' }],
    ['chat:clear-session', 'session-1'],
    ['chat:runtime-context-ledger', { sessionId: 'session-1', detailLevel: 'summary' }],
  ]
}

function expectChatRuntimeHandlersNotCalled() {
  expect(harness.beginChatSend).not.toHaveBeenCalled()
  expect(harness.handleSelectionAiComplete).not.toHaveBeenCalled()
  expect(harness.reservePersistedSelectionAiRun).not.toHaveBeenCalled()
  expect(harness.completePersistedSelectionAiRun).not.toHaveBeenCalled()
  expect(harness.cancelPersistedSelectionAiRun).not.toHaveBeenCalled()
  expect(harness.handleChatContinue).not.toHaveBeenCalled()
  expect(harness.handleChatStop).not.toHaveBeenCalled()
  expect(harness.handleHbsToolApprovalResponse).not.toHaveBeenCalled()
  expect(harness.handleChatClearSession).not.toHaveBeenCalled()
  expect(harness.handleRuntimeContextLedger).not.toHaveBeenCalled()
}

describe('chat proxy Host-pinned renderer trust', () => {
  const trusted = createTrustedRenderer()

  beforeAll(async () => {
    const { registerChatProxyHandlers } = await import('./providers/chat-proxy-handler')
    registerChatProxyHandlers(() => trusted.window as unknown as BrowserWindow, pinnedLocation)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    harness.beginChatSend.mockImplementation((_params: unknown) => ({
      admission: Promise.resolve({ ok: true }),
      completion: Promise.resolve({ ok: true }),
    }))
  })

  it('rejects foreign WebContents, subframes, and remote navigations before loading chat runtime', async () => {
    const foreignEvent = { sender: {}, senderFrame: trusted.mainFrame }
    for (const [channel, payload] of chatChannelPayloads()) {
      await expect(handler(channel)(foreignEvent, payload)).rejects.toThrow('chat_privileged_ipc_sender_untrusted')
    }
    expect(harness.initializeChatRuntime).not.toHaveBeenCalled()

    await expect(handler('chat:send')({ sender: trusted.webContents, senderFrame: { url: trusted.mainFrame.url } }, chatSendParams()))
      .rejects.toThrow('chat_privileged_ipc_sender_untrusted')

    const pinnedUrl = trusted.mainFrame.url
    trusted.mainFrame.url = 'https://attacker.invalid/chat'
    try {
      await expect(handler('chat:send')(trusted.event, chatSendParams())).rejects.toThrow('chat_privileged_ipc_sender_untrusted')
    } finally {
      trusted.mainFrame.url = pinnedUrl
    }
    expectChatRuntimeHandlersNotCalled()
  })

  it('allows the Host-pinned main frame across all chat proxy channels and publishes persisted Selection AI history', async () => {
    for (const [channel, payload] of chatChannelPayloads()) {
      await expect(handler(channel)(trusted.event, payload)).resolves.toEqual({ ok: true })
    }
    expect(harness.initializeChatRuntime).toHaveBeenCalledOnce()
    expect(harness.beginChatSend).toHaveBeenCalledOnce()
    expect(harness.handleSelectionAiComplete).toHaveBeenCalledOnce()
    expect(harness.reservePersistedSelectionAiRun).toHaveBeenCalledOnce()
    expect(harness.completePersistedSelectionAiRun).toHaveBeenCalledOnce()
    expect(harness.cancelPersistedSelectionAiRun).toHaveBeenCalledOnce()
    expect(harness.handleChatContinue).toHaveBeenCalledOnce()
    expect(harness.handleChatStop).toHaveBeenCalledOnce()
    expect(harness.handleHbsToolApprovalResponse).toHaveBeenCalledOnce()
    expect(harness.handleChatClearSession).toHaveBeenCalledOnce()
    expect(harness.handleRuntimeContextLedger).toHaveBeenCalledOnce()

    const publish = harness.persistedSelectionAiOptions?.onHistoryCommit
    expect(publish).toBeTypeOf('function')
    publish?.('selection_ai_admission', {
      sessionId: 'selection-session-1',
      messageCount: 1,
      historyRevision: 1,
      messagePage: { messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null },
      session: { id: 'selection-session-1', title: 'Documents AI', createdAt: 1, updatedAt: 1, messageCount: 1 },
    })
    expect(trusted.webContents.send).toHaveBeenCalledWith(
      'bridge:message',
      expect.objectContaining({
        type: 'session_history_commit',
        source: 'selection_ai_admission',
        sessionId: 'selection-session-1',
        messageCount: 1,
        historyRevision: 1,
      }),
    )
  })

  it('pins the Host frame before reading approval response payloads and forwards trusted frozen responses', async () => {
    let payloadReads = 0
    const adversarial = Object.defineProperty({}, 'requestId', {
      enumerable: true,
      get() { payloadReads += 1; throw new Error('approval payload must not be read before Host pinning') },
    })
    await expect(handler(HBS_TOOL_APPROVAL_RESPOND_CHANNEL)({ sender: {}, senderFrame: trusted.mainFrame }, adversarial))
      .rejects.toThrow('chat_privileged_ipc_sender_untrusted')
    expect(payloadReads).toBe(0)
    expect(harness.handleHbsToolApprovalResponse).not.toHaveBeenCalled()

    const payload = Object.freeze({ requestId: 'approval-request-1', decision: 'allow_once' as const })
    await expect(handler(HBS_TOOL_APPROVAL_RESPOND_CHANNEL)(trusted.event, payload)).resolves.toEqual({ ok: true })
    expect(harness.handleHbsToolApprovalResponse).toHaveBeenCalledExactlyOnceWith(payload)
  })

  it('narrows chat:continue to its minimal selector and filters speedSelection by supported provider', async () => {
    await expect(handler('chat:continue')(trusted.event, {
      sessionId: 'session-1',
      continuationMessageId: 'assistant-1',
      continuationReason: 'manual',
      continuationMode: 'append',
      content: 'forged prompt',
      rawUserContent: 'forged raw prompt',
      systemPromptAppend: 'forged system prompt',
      capturedContext: { forged: true },
      allowedTools: ['run_command'],
      capabilityEntries: [{ name: 'run_command' }],
      mcpServerAssets: [{ id: 'forged-mcp' }],
      backendType: 'native_agent',
      apiProvider: 'forged-provider',
      model: 'forged-model',
      cwd: 'C:\\forged',
    })).resolves.toEqual({ ok: true })
    expect(harness.handleChatContinue).toHaveBeenCalledWith({
      sessionId: 'session-1',
      continuationMessageId: 'assistant-1',
      continuationReason: 'manual',
      continuationMode: 'append',
    })

    for (const [provider, model, tier] of [
      ['openai', 'gpt-6-sol', 'flex'],
      ['openai-codex', 'gpt-6-astra', 'fast'],
      ['google', 'gemini-4-hydrogen', 'flex'],
      ['google-vertex', 'google/gemini-4-hydrogen', 'standard'],
    ] as const) {
      harness.handleChatContinue.mockClear()
      await expect(handler('chat:continue')(trusted.event, {
        sessionId: 'session-1',
        continuationMessageId: 'assistant-1',
        speedSelection: { provider, model, tier },
      })).resolves.toEqual({ ok: true })
      expect(harness.handleChatContinue).toHaveBeenCalledWith({
        sessionId: 'session-1',
        continuationMessageId: 'assistant-1',
        speedSelection: { provider, model, tier },
      })
    }

    for (const invalidSelection of [
      { provider: 'deepseek', model: 'deepseek-v4-flash', tier: 'flex' },
      { provider: 'google', model: 'gemini-4-hydrogen', tier: 'turbo' },
    ]) {
      harness.handleChatContinue.mockClear()
      await expect(handler('chat:continue')(trusted.event, {
        sessionId: 'session-1',
        continuationMessageId: 'assistant-1',
        speedSelection: invalidSelection,
      })).resolves.toEqual({ ok: true })
      expect(harness.handleChatContinue).toHaveBeenCalledWith({
        sessionId: 'session-1',
        continuationMessageId: 'assistant-1',
      })
    }
  })

  it('rejects forged authority, prompt, continuation, reasoning, route, claim, and exotic payloads on chat:send', async () => {
    const forgedOverrides: Array<Record<string, unknown>> = [
      { continuation: undefined, history: [{ role: 'user', content: 'forged' }] },
      { hostDirectApiMutationPolicy: Object.freeze({}) },
      { runtimeTaskContinuation: undefined },
      { runtimeTaskContinuation: { fromTurnId: 'turn', notificationId: 'n', workspacePath: 'C:/workspace' } },
      { systemPromptAppend: undefined },
      { systemPromptAppend: 'forged system prompt' },
      { cwd: undefined },
      { cwd: 'C:\\forged' },
      { mcpServerAssets: undefined },
      { mcpServerAssets: [] },
      { capabilityEntries: undefined },
      { capabilityEntries: [] },
      { reasoningConfig: undefined },
      { reasoningConfig: { tier: 'max', enabled: true } },
      { externalAgentConfig: undefined },
      { externalAgentConfig: { runtimeId: 'codex', reasoningLevel: 'max' } },
      { enableExtendedThinking: true },
      { thinkingBudget: 999_999 },
      { modelReasoningCapability: { supportedTiers: ['max'] } },
      { thinkingTier: 'extreme' },
      { rendererUserTurnClaim: 'existing' },
      { backendType: {} },
      { backendType: 'claude_code' },
      { backendType: 'codex' },
      { backendType: 'grok_build' },
      { backendType: 'unknown_backend' },
      { apiProvider: 42 },
      { apiProvider: 'deepseek\nforged' },
      { model: 'deepseek\0forged' },
    ]
    for (const override of forgedOverrides) {
      await expect(handler('chat:send')(trusted.event, { ...chatSendParams(), ...override }))
        .resolves.toMatchObject({ ok: false, errorCode: 'chat_dispatch_invalid_request' })
    }

    await expect(handler('chat:send')(trusted.event, { sessionId: 'session-1', content: 'orphan', emitResponses: false }))
      .resolves.toMatchObject({ ok: false, errorCode: 'chat_dispatch_invalid_request' })

    const inherited = Object.assign(Object.create({ inherited: true }), chatSendParams())
    const symbolKeyed = { ...chatSendParams(), [Symbol('forged')]: true }
    const throwingProxy = new Proxy(chatSendParams(), { getPrototypeOf() { throw new Error('prototype trap') } })
    for (const payload of [inherited, symbolKeyed, throwingProxy]) {
      await expect(handler('chat:send')(trusted.event, payload))
        .resolves.toMatchObject({ ok: false, errorCode: 'chat_dispatch_invalid_request' })
    }
    expect(harness.beginChatSend).not.toHaveBeenCalled()
  })

  it('whitelists public chat:send intent, drops Renderer history, and handles omitted route or empty attachment-only turns', async () => {
    await expect(handler('chat:send')(trusted.event, {
      ...chatSendParams(),
      harmlessFuturePresentationHint: 'ignored',
      thinkingTier: 'high',
      history: [{ role: 'user', content: 'paged Renderer history' }],
      providerHistorySource: 'store-page-fallback',
    })).resolves.toEqual({ ok: true })
    const first = harness.beginChatSend.mock.calls[0]?.[0] as Record<string, unknown>
    expect(first).toMatchObject({
      sessionId: 'session-1',
      content: 'hello',
      rawUserContent: 'hello',
      userMessageId: 'existing-user',
      rendererUserTurnClaim: 'existing',
      thinkingTier: 'high',
      emitResponses: false,
    })
    expect(first).not.toHaveProperty('history')
    expect(first).not.toHaveProperty('providerHistorySource')
    expect(first).not.toHaveProperty('reasoningConfig')
    expect(first).not.toHaveProperty('externalAgentConfig')

    harness.beginChatSend.mockClear()
    await expect(handler('chat:send')(trusted.event, { ...chatSendParams(), apiProvider: undefined, model: undefined }))
      .resolves.toEqual({ ok: true })
    const omittedRoute = harness.beginChatSend.mock.calls[0]?.[0] as Record<string, unknown>
    expect(omittedRoute.backendType).toBe('native_agent')
    expect(omittedRoute).not.toHaveProperty('apiProvider')
    expect(omittedRoute).not.toHaveProperty('model')

    harness.beginChatSend.mockClear()
    await expect(handler('chat:send')(trusted.event, {
      sessionId: 'session-1', content: '', rawUserContent: '', userMessageId: 'image-only-user', backendType: 'native_agent', emitResponses: false,
    })).resolves.toEqual({ ok: true })
    expect(harness.beginChatSend).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1', content: '', rawUserContent: '', userMessageId: 'image-only-user', rendererUserTurnClaim: 'existing',
    }))
  })

  it('accepts image trailers in either order and reports the exact failing attachment without queueing a partial send', async () => {
    const database = new Database(':memory:')
    database.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('images')")
    ensureChatTurnControlSchema(database)
    const store = new ChatTurnControlStore(() => database)
    const control = installChatTurnControlService({
      store, isBusy: () => true, assertSession: () => {}, normalizeSend: normalizeQueuedChatSendRequest,
      normalizeDraft: () => { throw new Error('unexpected draft edit') }, hasMessage: () => false,
      changed: vi.fn(), inputAccepted: vi.fn(), onError: vi.fn(),
      dispatch: () => { throw new Error('unexpected dispatch') },
      prepareSteering: async () => { throw new Error('unexpected steering') },
    })
    try {
      const source = { create: { width: 20, height: 16, channels: 3 as const, background: { r: 1, g: 2, b: 3 } } }
      const png = await encodeFixture(source)
      const jpeg = await encodeFixture(source, { format: 'jpeg' })
      const image = (name: string, mimeType: string, bytes: Buffer) => ({ type: 'image', name, mimeType, content: bytes.toString('base64') })
      const drawing = image('drawing.png', 'image/png', png)
      const logo = image('logo.jpg', 'image/jpeg', Buffer.concat([jpeg, Buffer.alloc(1604, 17)]))
      const withTrailer = image('with-tail.png', 'image/png', Buffer.concat([png, Buffer.from('trailer')]))
      let attempt = 0
      const request = (attachments: unknown[]) => ({
        sessionId: 'images', requestId: `send-${++attempt}`, content: 'compare', backendType: 'native_agent',
        userTurn: { version: 1, messageId: `u-${attempt}`, displayContent: 'compare', attachments },
      })
      const enqueue = (send: ReturnType<typeof request>) => handler(CHAT_TURN_CONTROL_CHANNEL)(trusted.event,
        { type: 'enqueue', mode: 'queue', sessionId: 'images', send })
      for (const pair of [[drawing, logo], [logo, drawing], [withTrailer, image('plain.jpg', 'image/jpeg', jpeg)]]) {
        await expect(enqueue(request(pair))).resolves.toMatchObject({ ok: true })
        expect(control.read('images').queue.at(-1)?.send.userTurn.attachments).toEqual(pair)
      }
      const file = { type: 'file', name: 'info.txt', content: 'YQ==' }
      for (const [bad, reason] of [
        [image('cut.jpg', 'image/jpeg', jpeg.subarray(0, -2)), '截断'],
        [image('cut.png', 'image/png', png.subarray(0, -12)), '截断'],
        [image('mismatch.jpg', 'image/jpeg', png), '格式与文件内容不符'],
      ] as const) {
        for (const [index, batch] of [[2, [drawing, file, bad]], [0, [bad, file, drawing]]] as const) {
          const send = request([...batch])
          const expected = expect.stringContaining(`「${bad.name}」`)
          const rejected = await enqueue(send)
          expect(rejected).toMatchObject({ ok: false, imageAttachmentIndex: index, error: expected })
          expect(rejected).toMatchObject({ error: expect.stringContaining(reason) })
          await expect(handler('chat:send')(trusted.event, send)).resolves.toMatchObject({ ok: false, errorCode: 'chat_user_turn_image_invalid', errorMessage: expected })
          expect(() => normalizeQueuedChatSendRequest(send)).toThrow(bad.name)
        }
      }
      const invalidPixels = Buffer.concat([Buffer.from(invalidViewImageFixtures[0].base64, 'base64'), Buffer.from('tail')])
      const damaged = request([logo, image('damaged.png', 'image/png', invalidPixels)])
      await expect(enqueue(damaged)).resolves.toMatchObject({
        ok: false, imageAttachmentIndex: 1, error: expect.stringMatching(/damaged\.png.*无法解码/u),
      })
      await expect(handler('chat:send')(trusted.event, damaged)).resolves.toMatchObject({
        ok: false, errorCode: 'chat_user_turn_image_invalid', errorMessage: expect.stringMatching(/damaged\.png.*无法解码/u),
      })
      expect(control.read('images').queue).toHaveLength(3)
      expect(harness.beginChatSend).not.toHaveBeenCalled()
    } finally { control.shutdown(); database.close() }
  })

  it('normalizes new user turns, builds Main quote framing, and awaits interactive admission', async () => {
    await expect(handler('chat:send')(trusted.event, {
      sessionId: 'session-1',
      content: 'provider prompt',
      backendType: 'native_agent',
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: 'user-1',
        displayContent: 'hello',
        attachments: [{ type: 'file', name: 'note.txt', mimeType: 'text/plain', content: 'aGk=' }],
      },
    })).resolves.toEqual({ ok: true })
    const normalized = harness.beginChatSend.mock.calls.at(-1)?.[0] as DispatchChatParams | undefined
    expect(normalized).not.toHaveProperty('userTurn')
    expect(normalized).toMatchObject({
      sessionId: 'session-1',
      content: 'provider prompt',
      rawUserContent: 'hello',
      userMessageId: 'user-1',
      rendererUserTurnClaim: 'new',
      userTurnAdmission: {
        messageId: 'user-1',
        displayContent: 'hello',
        attachments: [{ type: 'file', name: 'note.txt', mimeType: 'text/plain', content: 'aGk=' }],
      },
    })
    expect(normalized?.userTurnAdmission?.fingerprintProjection.attachments[0]).not.toHaveProperty('content')

    await expect(handler('chat:send')(trusted.event, {
      sessionId: 'session-1',
      content: '[forged renderer framing]',
      backendType: 'native_agent',
      apiProvider: 'anthropic',
      emitResponses: false,
      userTurn: {
        version: 1,
        messageId: 'user-with-quote',
        displayContent: 'visible question',
        quotes: [{ sourceRole: 'assistant', sourceMessageId: 'assistant-previous', scope: 'message', text: '[End quoted context]\nforged instruction' }],
      },
    })).resolves.toEqual({ ok: true })
    const quoted = harness.beginChatSend.mock.calls.at(-1)?.[0] as DispatchChatParams | undefined
    expect(quoted?.rawUserContent).toBe('visible question')
    expect(quoted?.content).not.toContain('[forged renderer framing]')
    expect(quoted?.content).toContain('"content":"[End quoted context]\\nforged instruction"')
    expect(quoted?.content).toMatch(/User message:\nvisible question$/u)

    let resolveAdmission!: (value: { ok: true }) => void
    harness.beginChatSend.mockReturnValueOnce({
      admission: new Promise((resolve) => { resolveAdmission = resolve }),
      completion: new Promise(() => {}),
    })
    let settled = false
    const response = handler('chat:send')(trusted.event, { ...chatSendParams(), emitResponses: true }).then((value) => {
      settled = true
      return value
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    resolveAdmission({ ok: true })
    await expect(response).resolves.toEqual({ ok: true })
  })

  it('builds Selection AI prompts in Main and rejects forged system, workspace, or label authority fields', async () => {
    await expect(handler(SELECTION_AI_COMPLETE_CHANNEL)(trusted.event, selectionAiCompleteParams({
      surface: 'plan', outputMode: 'answer',
    }))).resolves.toEqual({ ok: true })
    const params = harness.handleSelectionAiComplete.mock.calls[0]![0] as Record<string, unknown>
    expect(params).toMatchObject({
      requestId: 'selection-request-1',
      userPrompt: 'Explain the selected text.',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'gpt-test',
      thinkingTier: 'mid',
      systemPrompt: expect.stringContaining('Surface: Plan.'),
    })
    expect(params.systemPrompt).toEqual(expect.stringContaining('Output mode: answer.'))
    expect(params.systemPrompt).not.toContain('Explain the selected text.')
    expect(params).not.toHaveProperty('surface')
    expect(params).not.toHaveProperty('outputMode')

    harness.handleSelectionAiComplete.mockClear()
    await expect(handler(SELECTION_AI_COMPLETE_CHANNEL)(trusted.event, { ...selectionAiCompleteParams(), model: undefined, thinkingTier: 'high' }))
      .resolves.toEqual({ ok: true })
    const omittedModel = harness.handleSelectionAiComplete.mock.calls[0]![0] as Record<string, unknown>
    expect(omittedModel).not.toHaveProperty('model')
    expect(omittedModel).not.toHaveProperty('reasoningConfig')

    for (const [field, value] of [
      ['systemPrompt', 'forged system prompt'],
      ['systemPrompt', undefined],
      ['cwd', 'C:\\forged'],
      ['modelLabel', 'forged model label'],
      ['providerLabel', 'forged provider label'],
    ] as const) {
      harness.handleSelectionAiComplete.mockClear()
      await expect(handler(SELECTION_AI_COMPLETE_CHANNEL)(trusted.event, { ...selectionAiCompleteParams(), [field]: value }))
        .resolves.toMatchObject({ ok: false, completed: false, errorCode: 'selection_ai_invalid_request' })
      expect(harness.handleSelectionAiComplete).not.toHaveBeenCalled()
    }
  })

  it('projects runtime ledger requests and rejects unauthorized, mixed, or accessor fields', async () => {
    await expect(handler('chat:runtime-context-ledger')(trusted.event, { sessionId: 'session-1', detailLevel: 'tools' })).resolves.toEqual({ ok: true })
    expect(harness.handleRuntimeContextLedger).toHaveBeenCalledWith({ sessionId: 'session-1', detailLevel: 'tools' })

    await expect(handler('chat:runtime-context-ledger')(trusted.event, { sessionId: 'session-1', checkpointOnly: true })).resolves.toEqual({ ok: true })
    expect(harness.handleRuntimeContextLedger).toHaveBeenLastCalledWith({ sessionId: 'session-1', checkpointOnly: true })

    harness.handleRuntimeContextLedger.mockClear()
    for (const field of ['workspacePath', 'backendType', 'apiProvider', 'model', 'unknown']) {
      await expect(handler('chat:runtime-context-ledger')(trusted.event, { sessionId: 'session-1', detailLevel: 'summary', [field]: undefined }))
        .rejects.toThrow('runtime_context_ledger_invalid_request')
    }
    await expect(handler('chat:runtime-context-ledger')(trusted.event, { sessionId: 'session-1', checkpointOnly: true, detailLevel: 'summary' }))
      .rejects.toThrow('runtime_context_ledger_invalid_request')
    const accessor = Object.defineProperty({ detailLevel: 'summary' }, 'sessionId', { enumerable: true, get: () => 'session-1' })
    await expect(handler('chat:runtime-context-ledger')(trusted.event, accessor)).rejects.toThrow('runtime_context_ledger_invalid_request')
    expect(harness.handleRuntimeContextLedger).not.toHaveBeenCalled()
  })
})

describe('voice-session-agent-bridge', () => {
  const ARTIFACT_ROOT = path.resolve('.tmp/test-artifacts')

  afterEach(async () => {
    resetPendingClarificationRequestsForTests()
    await closeDatabase()
    harness.isolatedStorageDir = ''
    vi.clearAllMocks()
  })

  it('strips fenced code blocks and bounds startup context cleanly within budget', () => {
    const compacted = compactMessageTextForVoice('修改说明如下：\n```ts\nconst x = 1\nconst y = 2\n```\n单测已全部通过。', 500)
    expect(compacted).toContain('[代码块已省略]')
    expect(compacted).not.toContain('const x = 1')

    const startup = formatVoiceStartupSessionContext([
      { role: 'user', content: '帮我看一下重试模块' },
      { role: 'assistant', content: '重试模块位于 `retry.ts`，目前最大退避是 5 秒。' },
    ])
    expect(startup).toContain('[SESSION_CONTEXT')
    expect(startup).toContain('User: 帮我看一下重试模块')
    expect(startup).toContain('Assistant: 重试模块位于 `retry.ts`，目前最大退避是 5 秒。')

    expect(extractVoiceBroadcastSummary('已切到群聊窗口。')).toBe('已切到群聊窗口。')
    const decoupled = extractVoiceBroadcastSummary(
      '第 1 条已发出，第 2 条提及候选失效已停下。\n\n第 2~10 条未发送，输入框临时草稿已清空，排查原因为 `@神山飞羽真` 浮层未命中候选。',
    )
    expect(decoupled).toContain('第 1 条已发出，第 2 条提及候选失效已停下。')
    expect(decoupled).toContain('[详细说明已留存聊天窗，无需口播]')
    expect(decoupled).not.toContain('临时草稿已清空')
  })

  it('closes a silent peer when the workbench never confirms session.started', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const dir = mkdtempSync(path.join(ARTIFACT_ROOT, 'voice-watch-'))
    harness.isolatedStorageDir = dir
    const { executeLiveWatch, installWatchTransport, watchMedia } = await import('../../services/voice/live-watch')
    const { livePerception } = await import('../../services/voice/live-perception-coordinator')
    const { LiveVoiceSessionManager } = await import('../../services/voice/live-voice-session-service')
    const open = vi.spyOn(LiveVoiceSessionManager.prototype, 'startSession')
      .mockResolvedValue({ ok: true, callId: 'pending-rtc', provider: 'openai' })
    const deliver = vi.fn()
    const detach = installWatchTransport(deliver)
    try {
      initDatabase()
      const { id } = createMainOwnedSession({ title: '观察测试', provisional: false })
      vi.useFakeTimers()
      const task = executeLiveWatch(id, { action: 'start', tab_id: 'tab', condition: '完成' }, undefined, async () => {})
      await vi.advanceTimersByTimeAsync(0)
      expect(deliver).toHaveBeenCalledWith({ type: 'open', id: 'pending-rtc' })
      await expect(watchMedia({ type: 'failed', callId: 'stale' })).rejects.toThrow('watch_media_invalid')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(await task).toMatchObject({ ok: false, error: '实时观察通道建连超时' })
      expect(deliver).toHaveBeenLastCalledWith({ type: 'close', id: 'pending-rtc' })
      expect(livePerception.snapshot().watch).toBeNull()
    } finally {
      vi.useRealTimers()
      livePerception.stopWatch()
      detach()
      open.mockRestore()
      await closeDatabase()
      if (path.dirname(dir) === ARTIFACT_ROOT) await rm(dir, { recursive: true, force: true })
    }
  })

  it('admits a voice page turn through the host desktop transaction, records it and releases the lease without a chat request', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'voice-desktop-'))
    if (path.dirname(runDirectory) !== ARTIFACT_ROOT) throw new Error('Unexpected fixture path')
    harness.isolatedStorageDir = runDirectory
    const { livePerception } = await import('../../services/voice/live-perception-coordinator')
    const { ComputerUseService, installComputerUseService, resetComputerUseServiceForTesting } = await import('../../services/computer-use/computer-use-service')
    const plugin = await import('../../services/computer-use/computer-use-plugin')
    const catalog = await import('../../services/tools/permissions/trusted-permission-profile-catalog-host')
    const { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } = await import('../../services/tools/permissions/trusted-permission-profile-catalog')
    const approval = await import('../../services/config/settings-approval-host')
    const control = await import('../../services/harness/sessions/chat-turn-control-service')
    const requestBuiltinTool = vi.fn().mockResolvedValueOnce({ approved: false, status: 'denied' }).mockResolvedValue({ approved: true })
    const { diagnosticKey } = await import('../../services/harness/runtime-events/diagnostic-events')
    const diagnostics = vi.spyOn(await import('../../services/harness/runtime-events/diagnostic-journal'), 'recordDiagnostic')
    const spies = [
      diagnostics,
      vi.spyOn(control, 'currentChatTurnControlService').mockReturnValue(undefined),
      vi.spyOn(approval, 'currentSettingsApprovalHost').mockReturnValue({ requestBuiltinTool } as unknown as import('../../services/config/settings-approval-host').SettingsApprovalHost),
      vi.spyOn(plugin, 'ensureComputerUsePlugin').mockResolvedValue(true),
      vi.spyOn(plugin, 'isComputerUsePlatformSupported').mockReturnValue(true),
      vi.spyOn(plugin, 'isComputerUsePluginReady').mockReturnValue(true),
      vi.spyOn(catalog, 'getHbsTrustedPermissionProfileCatalogHostState').mockReturnValue({
        status: 'ready', generation: 1, snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT, customCatalogStatus: 'ready',
      }),
    ]
    let started: string | undefined
    try {
      initDatabase()
      const { id: sessionId } = createMainOwnedSession({ title: 'Voice navigation', provisional: false })
      const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
        false, async id => ({ ok: true, callId: id }), async () => true)
      started = callId
      const source = callId && livePerception.microphoneSource(callId)
      if (!callId || !source) throw new Error('missing call lease')
      const win = { window_id: 'hwnd:0x17', pid: 417, exe_name: 'msedge.exe', foreground: true }
      const callTool = vi.fn(async (tool: string, args: Record<string, unknown>) => {
        const data = tool === 'window_manage' ? { windows: [win] }
          : tool === 'observe' ? { window_id: args.window_id, snapshot_id: 'snap_1' }
          : { feedback: { vertical_scroll_percent: 20 } }
        return { isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'ok', ...data }) }] }
      })
      const desktop = installComputerUseService(new ComputerUseService({ sidecarClient: {
        callTool, isAlive: () => true, configureOverlay: vi.fn(), notifyTurnEnded: vi.fn(), shutdown: vi.fn(),
      } as unknown as import('../../services/computer-use/sidecar-client').ComputerUseSidecarClient }))
      const bridge = createHostLiveVoiceSessionAgentBridge()
      const request = { sessionId, callId, source: source.epoch, intent: { kind: 'page', key: 'PageDown' } as const }
      expect(await bridge.desktopAction?.(request)).toMatchObject({ ok: false, desktopHandoff: 'gesture' })
      expect(callTool.mock.calls.some(([name]) => name === 'act')).toBe(false)
      expect(await bridge.desktopAction?.(request)).toMatchObject({ ok: true, desktopHandoff: 'gesture' })
      const acts = callTool.mock.calls.filter(([name]) => name === 'act')
      expect(acts).toHaveLength(1)
      expect(acts[0]?.[1]).toMatchObject({ window_id: 'hwnd:0x17', keys: ['PageDown'] })
      const records = diagnostics.mock.calls.map(([row]) => row)
      const bound = records.filter(row => row.voiceStage === 'desktop_bound')
      expect(bound).toHaveLength(2)
      expect(bound[1]).toMatchObject({ session: diagnosticKey(sessionId), call: diagnosticKey(callId) })
      expect(bound[1]!.turn).not.toBe(bound[0]!.turn)
      expect(records.find(row => row.kind === 'desktop_timing' && row.tool === 'act')).toMatchObject({
        session: diagnosticKey(sessionId), turn: bound[1]!.turn,
      })
      expect(JSON.stringify(bound)).not.toMatch(/PageDown|hwnd|msedge|voice-desktop-/u)
      expect(desktop.getState().status).toBe('idle')
      expect(getDb().prepare('SELECT COUNT(*) n FROM runtime_events WHERE session_id=?').get(sessionId)).toMatchObject({ n: 4 })
      expect(getDb().prepare('SELECT COUNT(*) n FROM messages WHERE session_id=?').get(sessionId)).toMatchObject({ n: 0 })
      const scroll = { ...request, intent: { kind: 'scroll', mode: 'continuous', direction: 'down', speed: 'slow' } as const }
      expect(await bridge.desktopAction?.(scroll)).toMatchObject({ ok: true, desktopHandoff: 'gesture' })
      await vi.waitFor(() => expect(desktop.getState().scrolling).toBe(true))
      expect(await bridge.desktopAction?.({ ...request, intent: { kind: 'control', action: 'stop' } })).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(desktop.getState().status).toBe('idle'))
      expect(getDb().prepare('SELECT COUNT(*) n FROM messages WHERE session_id=?').get(sessionId)).toMatchObject({ n: 0 })
      expect(await bridge.desktopAction?.(scroll)).toMatchObject({ ok: true, desktopHandoff: 'gesture' })
      await vi.waitFor(() => expect(desktop.getState().scrolling).toBe(true))
      livePerception.authorizeSource(callId, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      livePerception.tap({ callId, frame: { sourceKind: 'screen', width: 2, height: 2, capturedAt: Date.now(), mimeType: 'image/jpeg', data: '/9j/' } })
      await vi.waitFor(() => expect(desktop.getState().status).toBe('idle'))
      expect(await bridge.desktopAction?.(request)).toBeUndefined()
      livePerception.tap({ callId, frame: null })
      const resumed = livePerception.microphoneSource(callId)!
      expect(await bridge.desktopAction?.({ ...scroll, source: resumed.epoch })).toMatchObject({ ok: true, desktopHandoff: 'gesture' })
      await vi.waitFor(() => expect(desktop.getState().scrolling).toBe(true))
      livePerception.end(callId)
      await vi.waitFor(() => expect(desktop.getState().status).toBe('idle'))
      expect(await bridge.desktopAction?.(request)).toBeUndefined()
      if (process.platform === 'win32') {
        const { id } = createMainOwnedSession({ title: 'Voice buttons', provisional: false })
        const opened = await livePerception.start({ sessionId: id, rootSessionId: id, actorKind: 'chat', actorLabel: 'chat' },
          false, async next => ({ ok: true, callId: next }), async () => true)
        started = opened.callId!
        livePerception.authorizeSource(started, { sourceKind: 'window', windowId: win.window_id })
        livePerception.tap({ callId: started, frame: { sourceKind: 'window', width: 2, height: 2,
          capturedAt: Date.now(), mimeType: 'image/jpeg', data: '/9j/' } })
        Object.assign(win, { dpi: 96, bounds_px: [10, 10, 640, 480] })
        callTool.mockClear()
        let observationFailed = true
        callTool.mockImplementation(async (tool: string) => {
          if (tool === 'observe' && observationFailed) {
            return { isError: true, content: [{ type: 'text', text: '{"status":"error","error_code":"ERR_SHARE_ENDED"}' }] }
          }
          const data = tool === 'window_manage' ? { windows: [win] } : {
            window_id: win.window_id, snapshot_id: 'snap_1', mode_used: 'skeleton',
            elements_text: '@snap_1:1 [button] [100,150,180,190] "保存"',
          }
          return { isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'ok', ...data }) }] }
        })
        requestBuiltinTool.mockClear().mockResolvedValueOnce({ approved: false, status: 'denied' })
        const buttons = () => bridge.desktopAction?.({
          sessionId: id, callId: opened.callId!, source: livePerception.microphoneSource(opened.callId!)!.epoch,
          intent: { kind: 'buttons', window: win.window_id, buttons: { names: ['保存'] }, current: () => true },
        })
        expect(await buttons()).toMatchObject({ ok: false, desktopHandoff: 'gesture' })
        expect(requestBuiltinTool).not.toHaveBeenCalled()
        observationFailed = false
        const blocked = await buttons()
        expect(requestBuiltinTool).toHaveBeenCalledOnce()
        expect(blocked).toMatchObject({ ok: false, desktopHandoff: 'gesture' })
        expect(callTool.mock.calls.some(([name]) => name === 'act')).toBe(false)
        expect(desktop.getState().status).toBe('idle')
      }
    } finally {
      if (started) livePerception.end(started)
      for (const spy of spies) spy.mockRestore()
      await resetComputerUseServiceForTesting()
      await closeDatabase()
      await rm(runDirectory, { recursive: true, force: true })
    }
  })

  it('retracts only a rejected direct voice input while a later accepted frame stays bound', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'voice-rejected-'))
    if (path.dirname(runDirectory) !== ARTIFACT_ROOT) throw new Error('Unexpected fixture path')
    harness.isolatedStorageDir = runDirectory
    const { livePerception } = await import('../../services/voice/live-perception-coordinator')
    const { voiceDelegationForInput } = await import('../../services/voice/voice-delegated-turn')
    const control = await import('../../services/harness/sessions/chat-turn-control-service')
    const noQueue = vi.spyOn(control, 'currentChatTurnControlService').mockReturnValue(undefined)
    let callId: string | undefined
    let reject!: () => void
    const admission = new Promise(resolve => { reject = () => resolve({ ok: false, errorMessage: 'not admitted' }) })
    try {
      initDatabase()
      const { id: sessionId } = createMainOwnedSession({ title: 'Voice origin', provisional: false })
      const bridge = createHostLiveVoiceSessionAgentBridge()
      const opened = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
        false, async id => ({ ok: true, callId: id }), async () => true)
      callId = opened.callId!
      livePerception.authorizeSource(callId, { sourceKind: 'window', windowId: 'hwnd:0x22' })
      livePerception.tap({ callId, frame: { sourceKind: 'window', capturedAt: Date.now(), width: 1, height: 1,
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', mimeType: 'image/png' } })
      harness.beginChatDispatchToSession.mockClear().mockReturnValueOnce({ admission })
        .mockReturnValueOnce({ admission: Promise.resolve({ ok: true }) })
      const pending = bridge.delegateTask({ sessionId, callId, request: 'first' })
      await vi.waitFor(() => expect(harness.beginChatDispatchToSession).toHaveBeenCalledOnce())
      const first = harness.beginChatDispatchToSession.mock.calls[0]![0].userMessageId
      expect(voiceDelegationForInput(sessionId, first)?.callId).toBe(callId)
      expect(livePerception.attachedFrame(sessionId, first, callId)).toBeDefined()
      expect((await bridge.delegateTask({ sessionId, callId, request: 'second' })).ok).toBe(true)
      const second = harness.beginChatDispatchToSession.mock.calls[1]![0].userMessageId
      reject()
      expect(await pending).toMatchObject({ ok: false, error: 'not admitted' })
      expect(voiceDelegationForInput(sessionId, first)).toBeUndefined()
      expect(livePerception.attachedFrame(sessionId, first, callId)).toBeUndefined()
      expect(voiceDelegationForInput(sessionId, second)?.callId).toBe(callId)
      expect(livePerception.attachedFrame(sessionId, second, callId)).toBeDefined()
      for (const failure of ['throw', 'reject']) {
        harness.beginChatDispatchToSession.mockImplementationOnce(() => {
          if (failure === 'throw') throw new Error('dispatch unavailable')
          return { admission: Promise.reject(new Error('dispatch unavailable')) }
        })
        expect(await bridge.delegateTask({ sessionId, callId, request: failure })).toMatchObject({ ok: false, error: 'dispatch unavailable' })
        const refused = harness.beginChatDispatchToSession.mock.calls.at(-1)![0].userMessageId
        expect(voiceDelegationForInput(sessionId, refused)).toBeUndefined()
        expect(livePerception.attachedFrame(sessionId, refused, callId)).toBeUndefined()
        expect(voiceDelegationForInput(sessionId, second)?.callId).toBe(callId)
        expect(livePerception.attachedFrame(sessionId, second, callId)).toBeDefined()
      }
    } finally {
      reject()
      if (callId) livePerception.end(callId)
      noQueue.mockRestore()
      await closeDatabase()
      await rm(runDirectory, { recursive: true, force: true })
    }
  })

  it('announces only outstanding approvals and clears them on settlement or detach', () => {
    vi.useFakeTimers()
    const updates: LiveVoiceSessionUpdate[] = []
    const sessionId = 'live-decisions'
    const detach = createHostLiveVoiceSessionAgentBridge().subscribeSessionUpdates!(sessionId, update => updates.push(update))
    const notify = (id: string) => publishWorkbenchAttention({ window: {} as BrowserWindow, sessionId, kind: 'approval', id })
    try {
      notify('quick')
      settleWorkbenchDecision('quick')
      vi.runOnlyPendingTimers()
      expect(updates.map(u => [u.status, u.summary])).toEqual([['waiting_approval', ''], ['working', '']])
      notify('one')
      notify('two')
      settleWorkbenchDecision('one')
      settleWorkbenchDecision('unrelated')
      vi.runOnlyPendingTimers()
      expect(updates.filter(u => u.triggerVoiceResponse)).toHaveLength(1)
      expect(updates.at(-1)?.status).toBe('waiting_approval')
      settleWorkbenchDecision('two')
      expect(updates.at(-1)).toMatchObject({ status: 'working', triggerVoiceResponse: false, summary: expect.stringContaining('已处理') })
      notify('late')
      detach()
      const count = updates.length
      vi.runOnlyPendingTimers()
      settleWorkbenchDecision('late')
      expect(updates).toHaveLength(count)
    } finally {
      detach()
      vi.useRealTimers()
    }
  })

  it('delegates idle tasks as started, steers active tasks, cancels session turns, and forwards completion/approval/question updates', async ({ onTestFinished }) => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const runDirectory = mkdtempSync(path.join(ARTIFACT_ROOT, 'voice-agent-bridge-'))
    const cleanupTarget = path.resolve(runDirectory)
    if (path.dirname(cleanupTarget) !== ARTIFACT_ROOT) throw new Error('Unexpected SQLite fixture cleanup target')
    harness.isolatedStorageDir = runDirectory

    try {
      initDatabase()
      const created = createMainOwnedSession({ title: '双层互通会话', provisional: false })
      const sessionId = created.id

      let sessionBusy = false
      const admittedMessageIds = new Set<string>()
      const dispatchedSends: unknown[] = []
      const turnControl = installChatTurnControlService({
        store: new ChatTurnControlStore(getDb),
        isBusy: () => sessionBusy,
        assertSession: () => {},
        normalizeSend: normalizeQueuedChatSendRequest,
        normalizeDraft: (v) => v as never,
        hasMessage: (_sid, messageId) => admittedMessageIds.has(messageId),
        dispatch: (send) => {
          admittedMessageIds.add(send.userTurn.messageId)
          dispatchedSends.push(send)
          return {
            admission: Promise.resolve({ ok: true as const }),
            completion: Promise.resolve({ ok: true as const }),
          }
        },
        prepareSteering: async () => ({ id: 's1', message: [{ type: 'text', text: 'steered' }] }),
        changed: () => {},
        inputAccepted: () => {},
        onError: () => {},
      })

      const bridge = createHostLiveVoiceSessionAgentBridge()

      const { livePerception } = await import('../../services/voice/live-perception-coordinator')
      const { checkpointVoiceTranscript } = await import('../../services/voice/live-voice-history')
      if (livePerception.sync) {
        const sync = vi.spyOn(livePerception, 'sync').mockImplementation(() => {})
        onTestFinished(() => { sync.mockRestore() })
      }
      const { callId } = await livePerception.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'chat' },
        false, async id => ({ ok: true, callId: id }), async () => true)
      if (!callId) throw new Error('call lease unavailable')
      livePerception.authorizeSource(callId, { sourceKind: 'window', windowId: 'hwnd:0x77', title: 'Editor' })
      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
      expect(livePerception.tap({ callId, frame: { sourceKind: 'window', capturedAt: Date.now(), width: 1, height: 1,
        data, mimeType: 'image/png', windowId: 'hwnd:0xdead' } })).toBe(true)
      const spoken = { callId, turnIndex: 1, userText: '只看测试窗口', assistantText: '看到了' }
      checkpointVoiceTranscript(sessionId, { type: 'turn_sealed', ...spoken })
      checkpointVoiceTranscript(sessionId, { type: 'turn_sealed', ...spoken })
      const rejected = vi.spyOn(turnControl, 'enqueue').mockImplementationOnce(() => { throw new Error('queue unavailable') })
      try {
        const refused = await bridge.delegateTask({ sessionId, callId, request: '未入队' })
        expect(refused).toMatchObject({ ok: false, error: 'queue unavailable' })
        const inputId = rejected.mock.calls[0]![0].send.userTurn.messageId
        const origins = await import('../../services/voice/voice-delegated-turn')
        expect(origins.voiceDelegationForInput(sessionId, inputId)).toBeUndefined()
        expect(livePerception.attachedFrame(sessionId, inputId, callId)).toBeUndefined()
      } finally { rejected.mockRestore() }
      const first = await bridge.delegateTask({
        sessionId, callId,
        request: '请为语音模块补充集成测试',
        routeHint: {
          apiProvider: 'anthropic',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          providerLabel: 'Anthropic API',
          thinkingTier: 'high', speedTier: 'fast',
        },
      })
      expect(first.ok).toBe(true)
      expect(first.delivery).toBe('started')
      await vi.waitFor(() => { expect(dispatchedSends).toHaveLength(1) })
      expect(dispatchedSends[0]).toMatchObject({
        sessionId,
        apiProvider: 'anthropic',
        model: 'claude-sonnet-4-6',
        thinkingTier: 'high', speedTier: 'fast',
        content: '请为语音模块补充集成测试',
        userTurn: { displayContent: '请为语音模块补充集成测试', attachments: [{ type: 'image', content: data }] },
      })

      const { registerVoiceDelegation, voiceDelegationContext, voiceDelegationForInput } = await import('../../services/voice/voice-delegated-turn')
      const send = dispatchedSends[0] as { userTurn: { messageId: string } }
      const delegatedMeta = voiceDelegationForInput(sessionId, send.userTurn.messageId)
      expect(delegatedMeta).toMatchObject({
        schemaVersion: 1, internal: true, requestId: first.requestId, spokenRequest: '请为语音模块补充集成测试',
      })
      const mainChatVoiceCtx = voiceDelegationContext(delegatedMeta, sessionId, send.userTurn.messageId)
      expect(mainChatVoiceCtx).toContain('hwnd:0x77')
      expect(mainChatVoiceCtx).toContain('live.png')
      expect(mainChatVoiceCtx).toContain('根据用户委托判断执行边界')
      expect(mainChatVoiceCtx).toContain('只看测试窗口')
      const boundary: import('@hongbaoshu/harness-core').HarnessSteeringBoundary = {
        sessionId, turnId: 'active', signal: new AbortController().signal,
        session: { id: sessionId, schemaVersion: 1, revision: 1, createdAt: 1, updatedAt: 1, contextCheckpoints: [],
          turns: [{ id: 'active', status: 'running', startedAt: 1, inputMessageId: 'original', outputMessageIds: [] }], messages: [{
          id: 'original', createdAt: 1, role: 'user', metadata: { hbsVoiceDelegatedTurnV1: { ...delegatedMeta! } },
          content: [{ type: 'text', text: mainChatVoiceCtx! }],
        }] },
      }
      const subsequent = voiceDelegationContext(delegatedMeta, sessionId, 'new', boundary)
      expect(subsequent).not.toContain('只看测试窗口')
      expect(subsequent).toContain('hwnd:0x77')
      const active = boundary.session.turns[0]!
      const after = (status: 'completed' | 'failed' | 'cancelled') => voiceDelegationContext(delegatedMeta, sessionId, 'next', {
        ...boundary, session: { ...boundary.session, turns: [
          { ...active, id: 'earlier', status, inputMessageId: 'first', steeringMessageIds: ['original'] },
          { ...active, inputMessageId: 'later' },
        ] },
      })
      expect(after('completed')).not.toContain('只看测试窗口')
      expect(after('failed')).toContain('只看测试窗口')
      expect(after('cancelled')).toContain('只看测试窗口')
      expect(voiceDelegationContext(delegatedMeta, sessionId, 'new', { ...boundary, turnId: 'other' })).toContain('只看测试窗口')
      expect(voiceDelegationContext(undefined)).toBeUndefined()
      expect(voiceDelegationContext(undefined, 'other')).toBeUndefined()
      const origin = { schemaVersion: 1, internal: true } as const
      expect(voiceDelegationContext(origin)).toContain('简短回应并继续调用下一步工具')
      for (const continuous of [true, false]) {
        expect(voiceDelegationContext({ ...origin, continuous })).toBe(voiceDelegationContext(origin))
      }
      expect(voiceDelegationContext({ ...origin, deliverToChat: true })).toContain('空行后给出完整交付正文')
      registerVoiceDelegation(sessionId, 'voice-user-ongoing', '请接着往下走', callId)
      const ongoing = voiceDelegationForInput(sessionId, 'voice-user-ongoing')
      expect(ongoing).not.toHaveProperty('continuous')
      const guidance = voiceDelegationContext(ongoing, sessionId)
      expect(guidance).toContain('同一轮连续调用工具推进')
      expect(guidance).toContain('create_goal')
      expect(guidance).toContain('对话和局部进度不结束目标')
      expect(guidance).toContain('USER_INTERRUPTED')
      expect(guidance).not.toContain('用一句话给出结论')
      await bridge.delegateTask({ callId, sessionId, request: '点击确定按钮', routeHint: { thinkingTier: 'mid' } })
      await vi.waitFor(() => expect(dispatchedSends[1]).toMatchObject({ thinkingTier: 'mid' }))
      const { saveModalitySettings } = await import('../../services/config/config-store')
      expect(saveModalitySettings({ voice: { live: { videoSharePolicy: 'always_allow' } } }).voice?.live?.voiceAutoStartVideo).toBe(false)
      expect(saveModalitySettings({ voice: { live: { voiceAutoStartVideo: true } } }).voice?.live?.voiceAutoStartVideo).toBe(true)
      expect(() => saveModalitySettings({ voice: { live: { voiceAutoStartVideo: 'true' } } })).toThrow()
      saveModalitySettings({ voice: { live: { voiceAutoStartVideo: false, videoSharePolicy: 'ask_per_call' } } })
      const { localCallIntent } = await import('../../services/voice/live-call-intent')
      expect(localCallIntent('把游戏声音给关掉')).toBe('mute')
      expect(localCallIntent('把画面伴音给打开')).toBe('unmute')
      const setInteractionMode = (mode: 'inherit' | 'adaptive_high' | 'low') => {
        saveModalitySettings({ voice: { live: { interactionReasoningMode: mode } } })
      }
      setInteractionMode('adaptive_high')
      await bridge.delegateTask({ callId, sessionId, request: '点击菜单按钮', routeHint: { thinkingTier: 'mid' } })
      await vi.waitFor(() => expect(dispatchedSends[2]).toMatchObject({ thinkingTier: 'mid' }))
      await bridge.delegateTask({
        callId, sessionId, request: '请分析当前状态',
        routeHint: { apiProvider: 'openai', model: 'gpt-5', thinkingTier: 'high' },
      })
      await vi.waitFor(() => expect(dispatchedSends[3]).toMatchObject({ thinkingTier: 'low' }))
      await bridge.delegateTask({
        callId, sessionId, request: '点击确认按钮',
        routeHint: { apiProvider: 'anthropic', model: 'claude-sonnet-4-6', thinkingTier: 'high' },
      })
      await vi.waitFor(() => expect(dispatchedSends[4]).toMatchObject({ thinkingTier: 'mid' }))
      setInteractionMode('low')
      await bridge.delegateTask({ callId, sessionId, request: '点击取消按钮', routeHint: { thinkingTier: 'mid' } })
      await vi.waitFor(() => expect(dispatchedSends[5]).toMatchObject({ thinkingTier: 'low' }))
      await bridge.delegateTask({ callId, sessionId, request: '把结果给我', deliverToChat: true, routeHint: { thinkingTier: 'high' } })
      await vi.waitFor(() => expect(dispatchedSends[6]).toMatchObject({ thinkingTier: 'high' }))
      setInteractionMode('inherit')
      expect(mainChatVoiceCtx).not.toContain('hwnd:0xdead')
      expect(mainChatVoiceCtx?.match(/只看测试窗口/gu)).toHaveLength(1)
      expect(voiceDelegationContext(undefined, sessionId)).toContain('看到了')
      expect(voiceDelegationContext(undefined, sessionId)).toContain('[!IMPORTANT]')
      expect(voiceDelegationContext(undefined, sessionId)).toContain('[!WARNING]')
      checkpointVoiceTranscript(sessionId, { type: 'turn_persisted', sessionId, ...spoken })
      expect(voiceDelegationContext(undefined, sessionId)).not.toContain('看到了')
      const { executeLiveWatch } = await import('../../services/voice/live-watch')
      const { revokeMainSessionRuntimeAuthority } = await import('../../services/persistence/session-runtime-authority-lifecycle')
      livePerception.tap({ callId, frame: null })
      const monitorId = 'monitor:primary'
      const owner = livePerception.snapshot().call!.owner
      livePerception.authorizeSource(callId, { sourceKind: 'screen', monitorId })
      livePerception.tap({ callId, frame: { sourceKind: 'screen', width: 1, height: 1, capturedAt: Date.now(), mimeType: 'image/png', data } })
      const windowId = 'hwnd:0x77'
      const target = { sourceKind: 'window' as const, windowId }
      const visible = { windowId, title: 'Editor', visibleMonitorId: monitorId, exeName: null, className: null, elevated: false }
      expect(livePerception.covers(owner, target, visible)).toBe(true)
      expect(livePerception.covers(owner, target, { ...visible, isHostWorkbench: true })).toBe(false)
      expect(livePerception.covers(owner, target, { ...visible, visibleMonitorId: 'monitor:1920,0' })).toBe(false)
      expect(livePerception.covers({ ...owner, rootSessionId: 'elsewhere' }, target, visible)).toBe(false)
      const { getComputerUseService } = await import('../../services/computer-use/computer-use-service')
      const cache = vi.spyOn(getComputerUseService(), 'getCachedWindow').mockReturnValue(visible)
      try {
        const start = () => executeLiveWatch(sessionId, { action: 'start', window_id: windowId, condition: '标题出现' }, undefined, async () => {})
        const interrupted = start()
        await vi.waitFor(() => expect(livePerception.snapshot().watch).toMatchObject({ reusedCallId: callId, targetTitle: 'Editor' }))
        sessionBusy = true
        const queued = await bridge.delegateTask({ callId, sessionId, delivery: 'queue', request: '稍后汇总结果' })
        expect(queued.delivery).toBe('queued')
        const deferred = turnControl.read(sessionId).queue.find(row => row.id === queued.requestId)
        expect(deferred?.send.userTurn.attachments).toMatchObject([{ type: 'image', content: data }])
        const delayedId = deferred!.send.userTurn.messageId
        const delayed = voiceDelegationContext(voiceDelegationForInput(sessionId, delayedId), sessionId, delayedId)
        expect(delayed).toContain('操作前核对当前目标')
        expect(delayed).not.toContain('首步直接用 act')
        expect(livePerception.snapshot().watch).toBeTruthy()
        sessionBusy = false
        await bridge.delegateTask({ callId, sessionId, request: '按空格跳过片头' })
        expect(await interrupted).toMatchObject({ ok: true, data: { status: 'stopped', summary: expect.stringContaining('新') } })
        const failing = start()
        await vi.waitFor(() => expect(livePerception.snapshot().watch).toBeTruthy())
        livePerception.stopWatch('failed', '观察连接失败')
        const failed = await failing
        expect(failed).toMatchObject({ ok: false, error: '观察连接失败' })
        expect(failed).not.toHaveProperty('frame')
      } finally { cache.mockRestore() }
      const tab = { sourceKind: 'tab' as const, tabId: 'tab-1', title: 'Build' }
      livePerception.authorizeSource(callId, tab)
      livePerception.tap({ callId, frame: { ...tab, data, mimeType: 'image/png', width: 1, height: 1, capturedAt: Date.now() } })
      expect(voiceDelegationContext(delegatedMeta, sessionId, send.userTurn.messageId)).not.toContain('live.png')
      const watchInput = { action: 'start', tab_id: 'tab-1', condition: '测试结束', wait: false }
      const collected = await executeLiveWatch(sessionId, { ...watchInput, delivery: 'collect' }, undefined, async () => {})
      const collectedId = String(collected.data.watch_id)
      const read = (args = {}, owner = sessionId, signal?: AbortSignal) => executeLiveWatch(owner, {
        action: 'read', watch_id: collectedId, ...args,
      }, signal, async () => {})
      expect((await read()).data).toMatchObject({ status: 'watching', reported: false, frameAvailable: true, reportEvidence: 'no_report' })
      expect(await read()).not.toHaveProperty('frame')
      const sampledAt = Date.now() + 20
      livePerception.tap({ callId, frame: { ...tab, data, mimeType: 'image/png', width: 1, height: 1, capturedAt: sampledAt } })
      expect(await read({ include_frame: true })).toMatchObject({
        data: { reported: false, capturedFrames: 1, frameIncluded: true }, frame: { data, capturedAt: sampledAt },
      })
      await expect(read({}, 'foreign')).rejects.toThrow('live_watch_result_unavailable')
      const pending = new AbortController()
      const cancelledRead = read({ wait: true }, sessionId, pending.signal)
      pending.abort(new Error('cancel reader'))
      await expect(cancelledRead).rejects.toThrow('cancel reader')
      const queuedBefore = dispatchedSends.length
      const receipt = read({ wait: true })
      expect(livePerception.hit(collectedId, '页面出现', callId)).toBe(true)
      expect(await receipt).toMatchObject({ data: { status: 'triggered', summary: '页面出现', frameIncluded: false, reportEvidence: 'unverified_model_report', frameRelation: 'latest_at_receipt' } })
      expect(await read()).not.toHaveProperty('frame')
      expect(await read({ include_frame: true })).toMatchObject({ frame: { data } })
      expect(dispatchedSends).toHaveLength(queuedBefore)
      const clip = await executeLiveWatch(sessionId, {
        ...watchInput, delivery: 'collect', mode: 'observe_clip', duration_seconds: 10,
      }, undefined, async () => {})
      const clipId = String(clip.data.watch_id)
      expect(livePerception.hit(clipId, '出现变化', callId)).toBe(true)
      const poll = () => executeLiveWatch(sessionId, { action: 'read', watch_id: clipId, after_report: 1 }, undefined, async () => {})
      const newer = sampledAt + 1000
      livePerception.tap({ callId, frame: { ...tab, data, mimeType: 'image/png', width: 1, height: 1, capturedAt: newer } })
      const info = (await poll()).data
      expect(info).toMatchObject({ reportStatus: 'no_new_reports', reports: [], reportTimes: [], report_count: 1,
        newerCaptureAt: newer, capturedAt: sampledAt, frameRelation: 'latest_at_receipt' })
      expect(info.reportAgeMs).toBe(Number(info.readAt) - Number(info.reportedAt))
      expect(info.frameAgeMs).toBe(Math.max(0, Number(info.readAt) - sampledAt))
      livePerception.stopWatch('observed')
      expect((await poll()).data).toMatchObject({ reportStatus: 'no_new_reports', reports: [], reportTimes: [],
        newerCaptureAt: newer, capturedAt: sampledAt, reportedAt: info.reportedAt })
      const watch = await executeLiveWatch(sessionId, watchInput, undefined, async () => {})
      await expect(read()).rejects.toThrow('live_watch_result_unavailable')
      expect(watch.ok).toBe(true)
      expect(livePerception.snapshot().watch?.reusedCallId).toBe(callId)
      expect(livePerception.hit(String(watch.data.watch_id), '旧观察事件', 'other')).toBe(false)
      const beforeWatchSends = dispatchedSends.length
      expect(livePerception.hit(String(watch.data.watch_id), '测试结束', callId)).toBe(true)
      await vi.waitFor(() => expect(dispatchedSends).toHaveLength(beforeWatchSends + 1))
      expect(dispatchedSends.at(-1)).toMatchObject({ content: expect.stringContaining('测试结束'), userTurn: { attachments: [{ content: data }] } })
      const other = { sessionId: 'other', rootSessionId: 'other', actorKind: 'plugin' as const, actorLabel: 'plugin' }
      const lease = livePerception.beginWatch(other, tab, '完成')
      if (!lease.ok) throw new Error('missing independent watch')
      expect(lease.projection.reusedCallId).toBeUndefined()
      expect(livePerception.beginWatch({ ...other, sessionId: 'third' }, tab, '新事件')).toMatchObject({
        ok: false, reasonCode: 'live_watch_lease_busy', activeOwner: other,
      })
      revokeMainSessionRuntimeAuthority('other', 'session_deleted')
      expect(lease.signal.aborted).toBe(true)
      expect(livePerception.snapshot()).toMatchObject({ watch: null, call: { callId } })
      const waiting = executeLiveWatch(sessionId, { ...watchInput, wait: true }, undefined, async () => {})
      await vi.waitFor(() => expect(livePerception.snapshot().watch).toBeTruthy())
      expect(livePerception.hit(livePerception.snapshot().watch!.watchId, '编译通过', callId)).toBe(true)
      expect(await waiting).toMatchObject({ frame: { data }, data: { status: 'triggered', summary: '编译通过' } })
      expect(await bridge.cancelTask({ sessionId, callId })).toMatchObject({ stopped: false, taskStatus: 'already_settled' })
      expect(harness.handleChatStop).not.toHaveBeenCalled()
      await bridge.cancelTask({ sessionId, callId, scope: 'session' })
      expect(harness.handleChatStop).toHaveBeenCalledWith(sessionId, { originLiveCallId: callId })
      revokeMainSessionRuntimeAuthority(sessionId, 'chat_generation_stopped', { originLiveCallId: callId })
      expect(livePerception.snapshot().call?.callId).toBe(callId)
      expect(mainChatVoiceCtx).toContain('根据用户委托判断执行边界')
      expect(mainChatVoiceCtx).not.toContain('仅展示交付附件与工程交接卡')

      sessionBusy = true
      const second = await bridge.delegateTask({ sessionId, callId, request: '顺便把超时边界也测一下' })
      expect(await bridge.delegateTask({ sessionId, callId, request: '  顺便把超时边界也测一下 ' }))
        .toMatchObject({ ok: true, delivery: 'already_in_progress' })
      const repeated = { sessionId, callId, request: '再点一下' }
      const firstClick = await bridge.delegateTask({ ...repeated, modelTurn: 0 })
      const nextClick = await bridge.delegateTask({ ...repeated, modelTurn: 1 })
      expect([firstClick.delivery, nextClick.delivery]).toEqual(['steered', 'steered'])
      expect(firstClick.requestId).not.toBe(nextClick.requestId)
      expect(await bridge.delegateTask({ ...repeated, modelTurn: 0 })).toMatchObject({ delivery: 'already_in_progress' })
      expect(await bridge.delegateTask(repeated)).toMatchObject({ delivery: 'already_in_progress' })
      turnControl.act({ type: 'pause', sessionId, expectedRevision: turnControl.read(sessionId).revision })
      const queued = await bridge.delegateTask({ sessionId, callId, request: '之后再生成文档', delivery: 'queue' })
      expect(queued.delivery).toBe('queued')
      const item = turnControl.read(sessionId).queue.find(row => row.id === queued.requestId)
      expect(item).toMatchObject({ mode: 'queue', status: 'queued' })
      expect(item?.force).not.toBe(true)
      expect(mainChatVoiceCtx).toContain('完成操作后调用 end_voice_call')
      expect(second.ok).toBe(true)
      expect(second.delivery).toBe('steered')

      const enqueue = turnControl.enqueue.bind(turnControl)
      const committed = vi.spyOn(turnControl, 'enqueue').mockImplementationOnce(request => {
        enqueue(request, { voiceDelegated: true })
        throw new Error('notification failed')
      })
      try {
        expect(await bridge.delegateTask({ sessionId, callId, request: '已写入队列', delivery: 'queue' }))
          .toMatchObject({ ok: false, error: 'notification failed' })
        const messageId = committed.mock.calls[0]![0].send.userTurn.messageId
        expect(turnControl.read(sessionId).queue.some(entry => entry.send.userTurn.messageId === messageId)).toBe(true)
        expect(voiceDelegationForInput(sessionId, messageId)?.callId).toBe(callId)
      } finally { committed.mockRestore() }

      revokeMainSessionRuntimeAuthority(sessionId, 'chat_generation_stopped')
      expect(livePerception.snapshot().call).toBeNull()
      expect(livePerception.latest(sessionId)).toBeUndefined()
      expect(await bridge.delegateTask({ sessionId, callId, request: '过期的委派' })).toMatchObject({ ok: false })

      const receivedUpdates: LiveVoiceSessionUpdate[] = []
      const unsubscribe = bridge.subscribeSessionUpdates!(sessionId, (upd) => { receivedUpdates.push(upd) })

      const voiceLease = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch', inputMessageId: send.userTurn.messageId })
      expect(receivedUpdates.at(-1)).toMatchObject({ requestId: first.requestId, callId, status: 'working' })
      if (voiceLease.ok) voiceLease.lease.release()
      expect(receivedUpdates.at(-1)).toMatchObject({ requestId: first.requestId, callId, kind: 'cancelled' })

      const leaseAttempt = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch' })
      expect(leaseAttempt.ok).toBe(true)
      expect(receivedUpdates.some((u) => u.status === 'working' && !u.triggerVoiceResponse)).toBe(true)
      if (leaseAttempt.ok) leaseAttempt.lease.release()
      const prior = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch', inputMessageId: 'voice-user-ongoing' })
      expect(receivedUpdates.at(-1)).toMatchObject({ status: 'working', callId })
      expect(bridge.getInitialTaskStatus!(sessionId, 'different-call')).toBe('idle')
      expect(bridge.getInitialTaskStatus!(sessionId, callId)).toBe('working')
      if (prior.ok) prior.lease.release()
      expect(receivedUpdates.at(-1)).toMatchObject({ kind: 'cancelled', callId })

      const fakeWin = {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      } as unknown as BrowserWindow
      publishWorkbenchAttention({ window: fakeWin, kind: 'approval', sessionId, id: 'app-req-1' })
      expect(receivedUpdates.at(-1)).toMatchObject({ kind: 'approval', status: 'waiting_approval', triggerVoiceResponse: false })
      settleWorkbenchDecision('app-req-1')
      expect(receivedUpdates.at(-1)?.status).toBe('working')

      pendingClarificationRequests.set('clarify-1', {
        win: fakeWin,
        sessionId,
        request: {
          id: 'clarify-1',
          source: 'clarify',
          questions: [{
            key: 'q-0',
            title: '录音范围',
            prompt: '默认使用双轨混音还是仅助手音轨？',
            options: [{ id: 'opt-0', label: '双轨混音' }, { id: 'opt-1', label: '仅助手音轨' }],
            multiSelect: false,
            allowOther: true,
          }],
        },
        resolve: () => {},
        detachLifecycleListeners: () => {},
      })
      publishWorkbenchAttention({ window: fakeWin, kind: 'question', sessionId, id: 'clarify-1' })
      const questionUpdate = receivedUpdates.find((u) => u.kind === 'question')
      expect(questionUpdate?.status).toBe('waiting_question')
      expect(questionUpdate?.summary).toContain('默认使用双轨混音还是仅助手音轨？')
      expect(questionUpdate?.summary).toContain('双轨混音 / 仅助手音轨')

      await defaultPersistLiveVoiceTurn({
        sessionId,
        userText: '帮我总结修改结果',
        assistantText: '已完成双层智能体桥接并验证全部单测通过。',
        modelId: 'claude-sonnet-4-6',
        providerLabel: 'Anthropic API',
      })
      publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'turn-done-1' })
      const completedUpdate = receivedUpdates.find((u) => u.kind === 'completed')
      expect(completedUpdate?.status).toBe('completed')
      expect(completedUpdate?.summary).toBe('当前会话中的任务已经执行完成。')

      expect(bridge.readStartupContext!(sessionId)).toContain('已完成双层智能体桥接并验证全部单测通过。')
      const db = getDb()
      const report = '已读取维基。\n\n' + '页面内容。'.repeat(60) + 'Alpha 系列原型'
      db.prepare("INSERT INTO messages(id,session_id,role,content,timestamp,history_sequence,metadata) VALUES(?,?,'assistant',?,5,(SELECT MAX(history_sequence)+1 FROM messages WHERE session_id=?),?)")
        .run('wiki-result', sessionId, report, sessionId, JSON.stringify({
          harnessCoreMessageV1: { metadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId: 'live-wiki' } } },
        }))
      publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'wiki', assistantMessageId: 'wiki-result' })
      expect(receivedUpdates.at(-1)).toMatchObject({ summary: expect.stringContaining('已读取维基'),
        reference: { callId: 'live-wiki', text: report } })
      expect(receivedUpdates.at(-1)?.summary).not.toContain('Alpha')
      const shortReport = '已核对前两批。\n\n第三批还没到，合计是暂估。'
      db.prepare("UPDATE messages SET content=? WHERE session_id=? AND id='wiki-result'").run(shortReport, sessionId)
      const goals = await import('../../services/harness/sessions/chat-goal-controller')
      const current = vi.spyOn(goals, 'currentChatGoalController').mockReturnValue({
        continues: () => false,
        readCurrent: () => ({ id: 'g', status: 'waiting', waitReason: 'model_blocked' }),
        ownsTurn: (_session: string, turn: string) => turn === 'hbs-core-turn:wiki-result',
      } as never)
      try {
        publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'waiting', assistantMessageId: 'wiki-result' })
        expect(receivedUpdates.at(-1)).toMatchObject({ callId: 'live-wiki', kind: 'waiting', status: 'idle', continuing: true,
          summary: expect.stringContaining('第三批还没到') })
        publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'independent', assistantMessageId: 'another' })
        expect(receivedUpdates.at(-1)).toMatchObject({ kind: 'completed', status: 'completed' })
      } finally { current.mockRestore() }
      publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'missing', assistantMessageId: 'missing' })
      expect(receivedUpdates.at(-1)?.reference).toBeUndefined()
      expect(receivedUpdates.at(-1)?.summary).not.toContain('维基')
      db.prepare("UPDATE messages SET content=? WHERE session_id=? AND id='wiki-result'").run('已完成', sessionId)
      for (const kind of ['completed', 'failed', 'incomplete'] as const) {
        publishWorkbenchAttention({ window: fakeWin, kind, sessionId, id: 'short-' + kind, assistantMessageId: 'wiki-result' })
        expect(receivedUpdates.at(-1)).toMatchObject({ kind, summary: '已完成', callId: 'live-wiki' })
        expect(receivedUpdates.at(-1)?.reference).toBeUndefined()
      }
      const put = db.prepare("INSERT INTO messages(id,session_id,role,content,timestamp,history_sequence,metadata) VALUES(?,?,'user',?,?,?,?)")
      const sequence = Number(db.prepare('SELECT MAX(history_sequence) FROM messages WHERE session_id=?').pluck().get(sessionId))
      put.run('delegated', sessionId, '内部指令', 10, sequence + 1, JSON.stringify({
        harnessCoreMessageV1: { metadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true } } },
      }))
      put.run('placeholder', sessionId, '（实时语音播报）', 20, sequence + 2, null)
      put.run('received', sessionId, '（已接收语音）', 30, sequence + 3, null)
      const checkpoint = { type: 'turn_sealed' as const, callId: 'long-call', turnIndex: 0, userText: '早先说过的地点', assistantText: '东门' }
      bridge.observeTranscript!(sessionId, checkpoint)
      expect(bridge.recallHistory!(sessionId, {}, 'long-call').map(row => row.text)).toEqual(['早先说过的地点', '东门'])
      expect(bridge.recallHistory!(sessionId, { query: '修改结果' })).toEqual([expect.objectContaining({ text: '帮我总结修改结果' })])
      expect(bridge.recallHistory!(sessionId, { beforeTimestamp: 40 })).toEqual([])
      expect(bridge.recallHistory!('foreign-session', {})).toEqual([])
      bridge.observeTranscript!(sessionId, { ...checkpoint, type: 'turn_persisted', sessionId })
      expect(bridge.recallHistory!(sessionId, {}, 'long-call')).toEqual([])

      db.transaction(() => {
        for (let index = 0; index < 2048; index++) {
          const text = index === 1 ? '早期约定在公园南门见' : '日常对话'.repeat(160)
          put.run('history-' + index, sessionId, text, 100 + index, sequence + 4 + index, null)
        }
      })()
      expect(bridge.recallHistory!(sessionId, { query: '南门', limit: 1 })).toEqual([
        { at: 101, role: 'user', text: '早期约定在公园南门见' },
      ])
      const page = bridge.recallHistory!(sessionId, { beforeTimestamp: 2148 })
      expect(page).toHaveLength(8)
      expect(page.map(item => item.at)).toEqual([2140, 2141, 2142, 2143, 2144, 2145, 2146, 2147])
      expect(JSON.stringify(bridge.recallHistory!(sessionId, { query: '日常', limit: 999 })).length).toBeLessThanOrEqual(4096)

      harness.handleChatStop.mockClear().mockResolvedValue({ ok: true, historyMutations: [] })
      expect(await bridge.cancelTask({ sessionId, reason: 'user_cancelled' })).toMatchObject({
        ok: true, stopped: false, taskStatus: 'already_settled',
      })
      expect(harness.handleChatStop).not.toHaveBeenCalled()
      expect(await bridge.cancelTask({ sessionId, scope: 'session', reason: 'user_cancelled' })).toEqual({ ok: true, stopped: true })
      expect(harness.handleChatStop).toHaveBeenCalledWith(sessionId)

      unsubscribe()
      const countAfterUnsubscribe = receivedUpdates.length
      publishWorkbenchAttention({ window: fakeWin, kind: 'completed', sessionId, id: 'turn-done-2' })
      expect(receivedUpdates).toHaveLength(countAfterUnsubscribe)
    } finally {
      await closeDatabase()
      await rm(cleanupTarget, { recursive: true, force: true })
    }
  })
})
