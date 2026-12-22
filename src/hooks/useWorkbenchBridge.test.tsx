// SPDX-License-Identifier: MPL-2.0
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage, ProtocolMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RendererHistoryMessage } from '@shared/chat/rendererMessagePage'
import { createTranslator } from '@shared/i18n/core'
import { clarificationResponseRequestId } from '@shared/tools/clarification'
import {
  createProviderToolCallReference,
  providerToolCallIdentityKey,
} from '@shared/providers/providerToolCallReference'

vi.mock('@/i18n/I18nProvider', () => ({
  useI18n: () => ({ t: createTranslator('zh-CN') }),
}))
vi.mock('@/app/ipcConnection', () => ({
  workbenchConnection: {
    status: 'connected',
    onMessage: null as null | ((message: ProtocolMessage) => void),
    onStatusChange: null as null | ((status: string) => void),
    onReconnectAttemptChange: null as null | ((attempt: number) => void),
    connect: vi.fn(),
    disconnect: vi.fn(),
    send: vi.fn(),
  },
}))

import { workbenchConnection } from '@/app/ipcConnection'
import { readAutoContextCompactionActivity, readManualContextCompactionActivity } from '@/features/chat/context/manualContextCompactionActivity'
import {
  applyAuthoritativeModelCatalogProjection,
  appendRuntimeCapabilityLiveSegment,
  findUniqueProviderToolCallLocation,
  isSupportedSessionHistoryCommitSource,
  mergeLiveSessionIndexMessages,
  mergeSessionHistoryCommitMessages,
  normalizeProviderClarificationRequest,
  resolveSessionHistoryCommitSession,
  resolveSessionHistoryCommitRevision,
  resolveClarificationRequestResolution,
  shouldRefreshSessionIndexMessages,
  shouldClearAssistantStreamingForSessionHistoryCommit,
  useWorkbenchBridge,
} from './useWorkbenchBridge'
import { appendTextSegment } from './streamParser'
import { initialState, recoverIncompletePersistedMessages, useWorkbenchStore, type ModelOption } from '@/store'
import {
  createEmptyPendingClarificationQueue,
  enqueuePendingClarification,
} from '@/features/chat/turn-control/pendingClarificationQueue'

function message(id: string, turnSequence?: number): ChatMessage {
  const providerToolCallRef = turnSequence === undefined
    ? undefined
    : createProviderToolCallReference({
        protocol: 'anthropic-messages',
        transcriptKey: `sha256:${'f'.repeat(64)}`,
        turnSequence,
        toolCallId: 'reused',
      })
  return {
    id,
    role: 'assistant',
    content: '',
    timestamp: turnSequence ?? 0,
    toolCalls: [{
      id: 'reused',
      name: 'file_read',
      arguments: {},
      status: 'running',
      ...(providerToolCallRef ? { providerToolCallRef } : {}),
    }],
  }
}

describe('authoritative model catalog updates', () => {
  it('clears stale model arrays when a successful update contains no models', () => {
    const staleModel: ModelOption = {
      id: 'api::stale-model',
      modelId: 'stale-model',
      name: 'Stale model',
      provider: 'Stale provider',
      channelName: 'Stale API',
      channelType: 'api',
      backendType: 'native_agent',
      available: true,
    }
    let modelCatalog = [staleModel]
    let availableModels = [staleModel]

    applyAuthoritativeModelCatalogProjection({
      setModelCatalog: (models) => {
        modelCatalog = models
      },
      setAvailableModels: (models) => {
        availableModels = models
      },
    }, {
      modelCatalog: [],
      availableModels: [],
    })

    expect(modelCatalog).toEqual([])
    expect(availableModels).toEqual([])
  })
})

describe('Workbench Provider tool-result routing', () => {
  it('keeps text-runtime-text order with one canonical lineage segment', () => {
    const lineageMessageId = 'runtime-capability-execution:source:draft-1'
    const withRuntime = appendRuntimeCapabilityLiveSegment(
      [{ type: 'text', content: 'before' }],
      lineageMessageId,
    )
    const replayed = appendRuntimeCapabilityLiveSegment(withRuntime, lineageMessageId)

    expect(appendTextSegment(replayed, 'after')).toEqual([
      { type: 'text', content: 'before' },
      { type: 'runtime-capability', itemId: lineageMessageId },
      { type: 'text', content: 'after' },
    ])
  })

  it('routes reused raw ids by turn identity and fails closed when unscoped', () => {
    const first = message('first', 1)
    const second = message('second', 2)
    const secondReference = second.toolCalls?.[0]?.providerToolCallRef

    expect(findUniqueProviderToolCallLocation([{
      sessionId: 'session-1',
      messages: [first, second],
    }], 'reused', secondReference)).toEqual({
      sessionId: 'session-1',
      message: second,
    })

    expect(findUniqueProviderToolCallLocation([{
      sessionId: 'session-1',
      messages: [message('legacy-first'), message('legacy-second')],
    }], 'reused')).toBeNull()
  })

  it('routes across sessions only by full reference and rejects cross-session ambiguity', () => {
    const first = message('first', 1)
    const second = message('second', 2)
    const secondReference = second.toolCalls?.[0]?.providerToolCallRef
    const sessions = [{
      sessionId: 'session-1',
      messages: [first],
    }, {
      sessionId: 'session-2',
      messages: [second],
    }]

    expect(findUniqueProviderToolCallLocation(
      sessions,
      'reused',
      secondReference,
    )).toEqual({ sessionId: 'session-2', message: second })
    expect(findUniqueProviderToolCallLocation(
      [{ sessionId: 'session-1', messages: [second] }, ...sessions.slice(1)],
      'reused',
      secondReference,
    )).toBeNull()
  })

  it('rejects malformed-present and conflicting references without legacy fallback', () => {
    const scoped = message('scoped', 3)
    const reference = scoped.toolCalls?.[0]?.providerToolCallRef
    const transcriptConflict = reference && createProviderToolCallReference({
      protocol: reference.protocol,
      transcriptKey: `sha256:${'e'.repeat(64)}`,
      turnSequence: reference.turnSequence,
      toolCallId: reference.toolCallId,
    })

    expect(findUniqueProviderToolCallLocation(
      [{ sessionId: 'session-1', messages: [scoped] }],
      'reused',
      { malformed: true },
    )).toBeNull()
    expect(findUniqueProviderToolCallLocation(
      [{ sessionId: 'session-1', messages: [scoped] }],
      'reused',
      transcriptConflict,
    )).toBeNull()
    expect(findUniqueProviderToolCallLocation(
      [{ sessionId: 'session-1', messages: [scoped] }],
      'reused',
      undefined,
      true,
    )).toBeNull()
  })

  it('keeps clarification decisions separate when raw ids repeat across turns', () => {
    const firstReference = createProviderToolCallReference({
      protocol: 'openai-compatible',
      transcriptKey: `sha256:${'d'.repeat(64)}`,
      turnSequence: 1,
      toolCallId: 'reused',
    })
    const secondReference = createProviderToolCallReference({
      protocol: 'openai-compatible',
      transcriptKey: firstReference.transcriptKey,
      turnSequence: 2,
      toolCallId: 'reused',
    })
    const args = {
      prompt: 'Choose a mode',
      options: [{ label: 'Safe' }, { label: 'Fast' }],
    }
    const firstRequest = normalizeProviderClarificationRequest(
      'session-1',
      'reused',
      args,
      providerToolCallIdentityKey('reused', firstReference),
    )
    const secondRequest = normalizeProviderClarificationRequest(
      'session-1',
      'reused',
      args,
      providerToolCallIdentityKey('reused', secondReference),
    )
    if (!firstRequest || !secondRequest) throw new Error('Expected valid clarification requests')

    expect(firstRequest.id).not.toBe(secondRequest.id)
    expect(clarificationResponseRequestId(firstRequest)).toBe('reused')
    expect(clarificationResponseRequestId(secondRequest)).toBe('reused')
    expect({ [firstRequest.id]: true }[secondRequest.id]).toBeUndefined()
  })

  it('namespaces legacy unscoped clarification ids by session', () => {
    const args = {
      prompt: 'Choose a mode',
      options: [{ label: 'Safe' }, { label: 'Fast' }],
    }
    const unscopedIdentity = providerToolCallIdentityKey('reused')
    const firstRequest = normalizeProviderClarificationRequest(
      'session-1',
      'reused',
      args,
      unscopedIdentity,
    )
    const secondRequest = normalizeProviderClarificationRequest(
      'session-2',
      'reused',
      args,
      unscopedIdentity,
    )
    if (!firstRequest || !secondRequest) throw new Error('Expected valid clarification requests')

    expect(firstRequest.id).not.toBe(secondRequest.id)
    expect(clarificationResponseRequestId(firstRequest)).toBe('reused')
    expect(clarificationResponseRequestId(secondRequest)).toBe('reused')
  })

  it('applies lifecycle resolution only to the exact pending clarification id', () => {
    const first = normalizeProviderClarificationRequest(
      'session-1',
      'raw-call-id',
      {
        prompt: 'Choose a mode',
        options: [{ label: 'Safe' }, { label: 'Fast' }],
      },
      providerToolCallIdentityKey('raw-call-id'),
    )
    const second = normalizeProviderClarificationRequest(
      'session-2',
      'other-call-id',
      {
        prompt: 'Choose another mode',
        options: [{ label: 'Local' }, { label: 'Remote' }],
      },
      providerToolCallIdentityKey('other-call-id'),
    )
    if (!first || !second) throw new Error('Expected valid clarification requests')
    const queue = enqueuePendingClarification(
      enqueuePendingClarification(createEmptyPendingClarificationQueue(), 'session-1', first),
      'session-2',
      second,
    )

    expect(resolveClarificationRequestResolution(
      queue,
      'session-1',
      'raw-call-id',
      'dismissed',
    )).toBeNull()
    expect(resolveClarificationRequestResolution(
      queue,
      'session-1',
      second.id,
      'dismissed',
    )).toBeNull()
    expect(resolveClarificationRequestResolution(
      queue,
      'session-2',
      second.id,
      'invalid-status',
    )).toBeNull()
    const resolution = resolveClarificationRequestResolution(
      queue,
      'session-2',
      second.id,
      'dismissed',
    )
    expect(resolution).toEqual({
      entry: expect.objectContaining({
        sessionId: 'session-2',
        request: second,
      }),
      record: {
        request: second,
        result: expect.objectContaining({
          id: second.id,
          status: 'dismissed',
        }),
      },
    })
    expect(resolution?.record).toMatchObject({
      result: {
        id: second.id,
        status: 'dismissed',
      },
    })
  })
})

describe('live session-index message refresh', () => {
  it('skips transcript reads for metadata-only index updates', () => {
    expect(shouldRefreshSessionIndexMessages({
      changedSessionIds: ['session-1'],
      messagesChanged: false,
    }, 'session-1')).toBe(false)
    expect(shouldRefreshSessionIndexMessages({
      changedSessionIds: ['other', ' session-1 '],
    }, 'session-1')).toBe(true)
    expect(shouldRefreshSessionIndexMessages({
      changedSessionIds: ['other'],
      messagesChanged: true,
    }, 'session-1')).toBe(false)
  })

  it('requires the history-commit envelope and page revisions to agree', () => {
    expect(resolveSessionHistoryCommitRevision(4, 4)).toBe(4)
    expect(resolveSessionHistoryCommitRevision(4, 5)).toBeNull()
    expect(resolveSessionHistoryCommitRevision(-1, -1)).toBeNull()
    expect(resolveSessionHistoryCommitRevision(4.5, 4.5)).toBeNull()
  })

  it('requires the canonical session from the history-commit transaction', () => {
    const canonicalSession = {
      id: 'session-1',
      title: 'Canonical title',
      createdAt: 1,
      updatedAt: 20,
      lastMessageAt: 19,
      messageCount: 2,
    }

    expect(resolveSessionHistoryCommitSession('session-1', canonicalSession))
      .toBe(canonicalSession)
    expect(resolveSessionHistoryCommitSession('session-1', undefined)).toBeNull()
    expect(resolveSessionHistoryCommitSession('session-1', {
      ...canonicalSession,
      id: 'other-session',
    })).toBeNull()
  })

  it('reuses unchanged completed history rows while adopting changed fields and removals', () => {
    const current: RendererHistoryMessage[] = [
      { id: 'old-user', role: 'user', content: 'Keep', timestamp: 1, historySequence: 1, isComplete: true },
      { id: 'reply', role: 'assistant', content: 'Done', timestamp: 2, historySequence: 2, isComplete: true,
        toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'a.ts' }, status: 'completed', result: 'Full result' }],
        segments: [{ type: 'text', content: 'Done' }, { type: 'tool', toolCallId: 'read' }], meta: { usage: { input: 10 }, oldField: true } },
    ]
    const restored = structuredClone(current)
    const page = { hasMore: false, firstHistorySequence: 1, lastHistorySequence: 2 }
    const unchanged = mergeSessionHistoryCommitMessages('chat_assistant_terminal', current, restored, page)
    expect(unchanged[0]).toBe(current[0])
    expect(unchanged[1]).toBe(current[1])
    restored[1].toolCalls![0].result = 'Changed result'
    restored[1].meta = { usage: { input: 11 } }
    const changed = mergeSessionHistoryCommitMessages('chat_assistant_terminal', current, restored, page)
    expect(changed[0]).toBe(current[0])
    expect(changed[1]).not.toBe(current[1])
    expect(changed[1]).toEqual(restored[1])
    expect(changed[1].meta).not.toHaveProperty('oldField')
    expect(mergeSessionHistoryCommitMessages('chat_assistant_terminal', current, [restored[0]], page)).toEqual([current[0]])
  })

  it('does not equate missing, undefined and null metadata fields when reusing history', () => {
    const current: RendererHistoryMessage = { id: 'reply', role: 'assistant', content: 'Done', timestamp: 1, isComplete: true, meta: { optional: undefined, items: [null] } }
    for (const meta of [{ items: [null] }, { optional: null, items: [null] }, { optional: undefined, items: [undefined] }, { optional: undefined, items: [] }]) {
      const restored = { ...current, meta }
      const [merged] = mergeLiveSessionIndexMessages([current], [restored])
      expect(merged).toBe(restored)
      expect(merged).not.toBe(current)
    }
  })

  it('merges a user-admission commit without finalizing an active assistant stream', () => {
    const activeAssistant: ChatMessage = {
      id: 'assistant-active',
      role: 'assistant',
      content: 'Still streaming',
      timestamp: 20,
      isComplete: false,
    }

    const merged = mergeLiveSessionIndexMessages([activeAssistant], [{
      id: 'user-admitted',
      role: 'user',
      content: 'New question',
      timestamp: 10,
      historySequence: 1,
      isComplete: true,
    }], {
      hasMore: false,
      firstHistorySequence: 1,
      lastHistorySequence: 1,
    })

    expect(shouldClearAssistantStreamingForSessionHistoryCommit('chat_user_admission')).toBe(false)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('runtime_capability_diagnostic')).toBe(false)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('selection_ai_admission')).toBe(false)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('selection_ai_terminal')).toBe(true)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('chat_assistant_terminal')).toBe(true)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('chat_stop')).toBe(true)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('startup_recovery')).toBe(true)
    expect(shouldClearAssistantStreamingForSessionHistoryCommit('trash_restore_recovery')).toBe(true)
    expect(isSupportedSessionHistoryCommitSource('startup_recovery')).toBe(true)
    expect(isSupportedSessionHistoryCommitSource('trash_restore_recovery')).toBe(true)
    expect(isSupportedSessionHistoryCommitSource('unknown_source')).toBe(false)
    expect(merged.find((candidate) => candidate.id === activeAssistant.id)).toMatchObject({
      content: 'Still streaming',
      isComplete: false,
    })
    expect(merged.find((candidate) => candidate.id === 'user-admitted')).toMatchObject({
      role: 'user',
      historySequence: 1,
    })
  })

  it('hydrates a canonical runtime diagnostic without finalizing the active assistant', () => {
    const activeAssistant: ChatMessage = {
      id: 'assistant-active',
      role: 'assistant',
      content: 'Still streaming',
      timestamp: 20,
      isComplete: false,
    }
    const metadata = {
      runtimeCapabilityExecution: {
        attachedToMessageId: activeAssistant.id,
        capabilityId: 'builtin:file_read',
        outputSummary: { content: 'canonical readback' },
      },
      runtimeTraceSnapshot: {
        schemaVersion: '2026-05-28.runtime-trace.v1',
        traceId: 'runtime-trace:1',
        target: 'capability-execution',
        requestId: 'runtime-trace:1',
        createdAt: '2026-08-28T00:00:00.000Z',
        capabilities: {
          allowedTools: [],
          disabledTools: [],
          opaqueCapabilities: [],
          modelProtocolCapabilities: [],
          warnings: [],
        },
        events: [],
      },
    }

    const merged = mergeLiveSessionIndexMessages([activeAssistant], [{
      id: 'runtime-capability-execution:chat-provider-runtime-capability-chunk:draft-1',
      role: 'system',
      content: 'Runtime capability 执行完成：file_read',
      timestamp: 21,
      historySequence: 2,
      isComplete: true,
      meta: metadata,
    }], {
      hasMore: false,
      firstHistorySequence: 2,
      lastHistorySequence: 2,
    })

    expect(shouldClearAssistantStreamingForSessionHistoryCommit(
      'runtime_capability_diagnostic',
    )).toBe(false)
    expect(merged.find((message) => message.id === activeAssistant.id)).toMatchObject({
      content: 'Still streaming',
      isComplete: false,
    })
    expect(merged.find((message) => message.role === 'system')?.meta).toEqual(metadata)
  })

  it('does not reinterpret an active persisted assistant row as restart interruption', () => {
    const activeMessage: ChatMessage = {
      id: 'assistant-active',
      role: 'assistant',
      content: 'Still working',
      timestamp: 10,
      isComplete: false,
      segments: [{ type: 'thinking', content: 'Inspecting the next file' }],
    }

    const merged = mergeLiveSessionIndexMessages([activeMessage], [{
      id: activeMessage.id,
      role: activeMessage.role,
      content: activeMessage.content,
      timestamp: activeMessage.timestamp,
      isComplete: false,
      segments: activeMessage.segments,
    }])

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      id: activeMessage.id,
      isComplete: false,
      content: 'Still working',
    })
  })

  it('keeps content and segments from one snapshot instead of cross-splicing them', () => {
    const current: ChatMessage = {
      id: 'assistant-terminal',
      role: 'assistant',
      content: 'current text',
      timestamp: 10,
      isComplete: false,
      segments: [{ type: 'text', content: 'current text' }],
    }

    const merged = mergeLiveSessionIndexMessages([current], [{
      id: current.id,
      role: current.role,
      content: 'restored text with more payload',
      timestamp: current.timestamp,
      isComplete: true,
      segments: [{ type: 'text', content: 'restored text with more payload' }],
    }])

    expect(merged[0]).toMatchObject({
      content: 'restored text with more payload',
      segments: [{ type: 'text', content: 'restored text with more payload' }],
      isComplete: true,
    })
  })

  it('replaces stale streamed text with an empty Core recovery terminal', () => {
    const merged = mergeSessionHistoryCommitMessages('trash_restore_recovery', [{
      id: 'assistant-interrupted',
      role: 'assistant',
      content: 'Uncommitted text from the revoked runtime',
      timestamp: 20,
      isComplete: false,
      segments: [{ type: 'text', content: 'Uncommitted text from the revoked runtime' }],
    }], [{
      id: 'assistant-interrupted',
      role: 'assistant',
      content: '',
      timestamp: 20,
      historySequence: 2,
      isComplete: true,
      segments: [],
    }], {
      hasMore: false,
      firstHistorySequence: 2,
      lastHistorySequence: 2,
    })

    expect(merged).toEqual([expect.objectContaining({
      id: 'assistant-interrupted',
      content: '',
      segments: [],
      historySequence: 2,
      isComplete: true,
    })])
  })

  it('removes a differently identified incomplete Renderer row during recovery', () => {
    const merged = mergeSessionHistoryCommitMessages('startup_recovery', [{
      id: 'renderer-only-assistant',
      role: 'assistant',
      content: 'Stale live output',
      timestamp: 30,
      isComplete: false,
    }], [{
      id: 'core-recovery-assistant',
      role: 'assistant',
      content: '',
      timestamp: 20,
      historySequence: 2,
      isComplete: true,
    }], {
      hasMore: false,
      firstHistorySequence: 2,
      lastHistorySequence: 2,
    })

    expect(merged.map((message) => message.id)).toEqual(['core-recovery-assistant'])
    expect(merged.every((message) => message.isComplete === true)).toBe(true)
  })
})

describe('cold-start assistant recovery', () => {
  it('records interruption separately without replacing assistant prose', () => {
    const message: ChatMessage = {
      id: 'assistant-interrupted',
      role: 'assistant',
      content: 'Existing answer text',
      timestamp: 20,
      isComplete: false,
      segments: [{ type: 'text', content: 'Existing answer text' }],
    }

    expect(recoverIncompletePersistedMessages([message]).messages[0]).toMatchObject({
      content: 'Existing answer text',
      segments: [{ type: 'text', content: 'Existing answer text' }],
      isComplete: true,
      meta: {
        turnInterruption: {
          status: 'interrupted',
          reason: 'host_restart',
        },
      },
    })
  })

  it('does not inject visible prose into an empty interrupted assistant turn', () => {
    const message: ChatMessage = {
      id: 'assistant-empty-interrupted',
      role: 'assistant',
      content: '',
      timestamp: 30,
      isComplete: false,
    }

    expect(recoverIncompletePersistedMessages([message]).messages[0]?.content).toBe('')
  })
})

describe('useWorkbenchBridge stream smoothing, metadata isolation & graceful tail drain', () => {
  let root: Root
  let container: HTMLDivElement
  let nowMs = 1_000
  let nextRafId = 1
  const rafQueue = new Map<number, FrameRequestCallback>()

  function BridgeProbe() {
    useWorkbenchBridge()
    return null
  }

  async function stepFrame(deltaMs = 16) {
    nowMs += deltaMs
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    await act(async () => {
      for (const [, cb] of entries) {
        cb(nowMs)
      }
    })
  }

  const emit = (type: string, payload: Record<string, unknown> = {}) => workbenchConnection.onMessage?.({
    type, sessionId: 's1', messageId: 'm1', ...payload,
  } as ProtocolMessage)
  const liveMessage = () => useWorkbenchStore.getState().messagesBySession.s1!.find(m => m.id === 'm1')!

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    nowMs = 1_000
    nextRafId = 1
    rafQueue.clear()
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.documentElement.dataset.hbsReducedMotion = 'no-preference'
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafQueue.delete(id)
    })
    vi.stubGlobal('workbench', {})
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: 's1',
      sessions: [{ id: 's1', title: 'S1', createdAt: 1, updatedAt: 1, messageCount: 0 }],
      messages: [],
      messagesBySession: { s1: [] },
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root.render(createElement(BridgeProbe))
    })
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    delete document.documentElement.dataset.hbsReducedMotion
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('replaces transient thinking titles and drops stale progress without appending message content', async () => {
    await act(async () => {
      emit('stream_start')
      emit('attempt_started', { modelTurn: 1, attempt: 1, requestId: 'r1' })
      const update = (thinkingTitle?: string, wire = 2) => emit('attempt_progress', {
        progress: { requestId: 'r1', status: 'responding', wire, turnSequence: 1, attempt: 1, thinkingTitle },
      })
      update('First')
      expect(liveMessage().meta?.providerThinkingTitle).toBe('First')
      update('Second')
      update('Late', 1)
      expect(liveMessage().meta?.providerThinkingTitle).toBe('Second')
      expect(liveMessage().thinking ?? '').toBe('')
      update()
      expect(liveMessage().meta?.providerThinkingTitle).toBeNull()
    })
  })

  it('ignores stale wires, attempts, resets and terminal callbacks on the same reply', async () => {
    const progress = (attempt: number, status: string, wire = 1, requestId = 'r' + attempt) => emit('attempt_progress', {
      progress: { requestId, status, wire, turnSequence: 1, attempt },
    })
    await act(async () => {
      emit('stream_start')
      emit('attempt_started', { modelTurn: 1, attempt: 1, requestId: 'r1' })
      progress(1, 'sent')
      progress(1, 'connected')
      expect(liveMessage().meta?.providerRecovery).toBeUndefined()
      progress(1, 'failed')
      emit('message_metadata', { meta: { providerRecovery: { status: 'waiting', attempt: 1, turnSequence: 1 } }, projectionOnly: true })
      emit('attempt_started', { modelTurn: 1, attempt: 2, requestId: 'r2' })
      emit('message_metadata', { meta: { providerRecovery: { status: 'retrying', attempt: 2, turnSequence: 1 } }, projectionOnly: true })
      progress(2, 'sent')
      progress(2, 'sent', 2)
      progress(2, 'connected', 1)
      progress(2, 'completed', 2, 'wrong-owner')
      emit('attempt_started', { modelTurn: 1, attempt: 1, requestId: 'r1' })
      emit('attempt_reset', { modelTurn: 1, attempt: 2, requestId: 'r1', reason: 'transient_retry' })
      progress(1, 'connected')
      expect(liveMessage().meta?.providerRecovery).toMatchObject({ attempt: 2, status: 'sent' })
      progress(2, 'connected', 2)
      expect(liveMessage().meta?.providerRecovery).toMatchObject({ attempt: 2, status: 'connected' })
      progress(2, 'responding', 2)
      progress(2, 'connected', 2)
      expect(liveMessage().meta?.providerRecovery).toBeNull()
      progress(2, 'sent', 3)
      progress(2, 'connected', 3)
      expect(liveMessage().meta?.providerRecovery).toBeNull()
      progress(2, 'completed', 3)
      progress(2, 'sent', 4)
      expect(liveMessage().meta?.providerRecovery).toBeNull()
    })
  })

  it('silently discards the paced second-step draft and preserves prior settlement', async () => {
    const first = '已确认的前置文本。'.repeat(20)
    const ref = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: 'sha256:' + 'f'.repeat(64),
      turnSequence: 1, toolCallId: 'read' })
    await act(async () => {
      emit('stream_start')
      emit('attempt_started', { modelTurn: 1, attempt: 1 })
      emit('response', { content: first, thinking: 'Plan', isComplete: false })
      emit('tool_call', { callId: 'read', toolName: 'read', arguments: {}, providerToolCallRef: ref })
      expect(liveMessage().content).not.toBe(first)
      emit('tool_result', { callId: 'read', success: true, resultJson: '"ok"', providerToolCallRef: ref })
      expect(liveMessage().content).toBe(first)
      emit('attempt_reset', { modelTurn: 1, attempt: 1, reason: 'transient_retry' })
      emit('attempt_started', { modelTurn: 2, attempt: 1 })
      emit('response', { content: 'unfinished '.repeat(30), thinking: 'discard', isComplete: false })
      emit('tool_call_delta', { callId: 'draft', toolName: 'write', argumentsDelta: '{' })
    })
    await stepFrame()
    await act(async () => {
      emit('attempt_reset', { modelTurn: 2, attempt: 1, reason: 'transient_retry' })
    })
    await stepFrame(32)
    const message = useWorkbenchStore.getState().messagesBySession.s1?.at(-1)
    expect(message).toMatchObject({ content: first, thinking: 'Plan', isComplete: false, toolCalls: [{ id: 'read', status: 'completed' }] })
    expect(message?.segments).toEqual([{ type: 'thinking', content: 'Plan' }, { type: 'text', content: first },
      { type: 'tool', toolCallId: 'read', providerToolCallRef: ref }])
  })

  it('settles buffered text before an error without a matching message ends the session stream', async () => {
    const fullText = 'pending text '.repeat(20)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await act(async () => {
      workbenchConnection.onMessage?.({ type: 'stream_start', sessionId: 's1', messageId: 'm1' } as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'response', sessionId: 's1', messageId: 'm1', content: fullText, isComplete: false,
      } as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'error', sessionId: 's1', code: 'overloaded', message: 'overloaded',
      } as ProtocolMessage)
    })
    expect(useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm1')?.content).toBe(fullText)
    expect(useWorkbenchStore.getState().messagesBySession.s1?.at(-1)?.meta?.turnError).toMatchObject({ code: 'overloaded' })
    expect(rafQueue.size).toBe(0)
  })

  it('keeps measuring a micro-stream after each packet has drained', async () => {
    emit('stream_start')
    const chunk = '继续生成'
    for (let i = 1; i <= 12; i++) {
      emit('stream_chunk', { content: chunk })
      await stepFrame(20)
      if (i >= 2) expect(liveMessage().content).toBe(chunk.repeat(i))
    }
  })

  it('settles a pre-activity glide synchronously for a clarification', async () => {
    const content = '需要核对目标文件。'.repeat(12)
    await act(async () => {
      emit('stream_start')
      emit('stream_chunk', { content })
      emit('tool_call_delta', { callId: 'read', toolName: 'read', argumentsDelta: '' })
      expect(liveMessage().content.length).toBeLessThan(content.length)
      emit('tool_call', { callId: 'question', toolName: 'ask_user_question', arguments: {} })
    })
    expect(liveMessage().content).toBe(content)
    expect(liveMessage().segments).toEqual([{ type: 'text', content }, { type: 'tool', toolCallId: 'read' }])
  })

  it('shows a host-claimed compact in the target timeline without creating an assistant message', async () => {
    const signal = (payload: boolean) => workbenchConnection.onMessage?.({ type: 'manual_compaction_activity', sessionId: 's1', payload })
    await act(async () => { signal(true); signal(true) })
    expect(readManualContextCompactionActivity('s1')?.sessionId).toBe('s1')
    expect(readManualContextCompactionActivity('s2')).toBeUndefined()
    await act(async () => signal(false))
    expect(readManualContextCompactionActivity('s1')).toBeUndefined()
    expect(useWorkbenchStore.getState().messagesBySession.s1 ?? []).toHaveLength(0)
  })

  it('updates message.meta on mid-stream message_metadata without force-flushing paced text, and tracks auto compaction', async () => {
    const fullText = '这是一段很长的流式回复正文用于验证中间用量元数据到达时绝不会旁路或打断平滑吐字缓冲队列。'

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'stream_start',
        sessionId: 's1',
        messageId: 'm1',
      } as unknown as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'message_metadata',
        sessionId: 's1',
        messageId: 'm1',
        projectionOnly: true,
        meta: {
          providerStats: {
            source: 'hbs-context-compaction',
            phase: 'compacting',
            status: 'running',
          },
        },
      } as unknown as ProtocolMessage)
    })
    expect(readAutoContextCompactionActivity('s1')).toBe(true)

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'response',
        sessionId: 's1',
        messageId: 'm1',
        content: fullText,
        isComplete: false,
      } as unknown as ProtocolMessage)
    })
    expect(readAutoContextCompactionActivity('s1')).toBe(false)

    const afterFirstSlice = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm1')
    expect(afterFirstSlice?.content.length).toBeGreaterThan(0)
    expect(afterFirstSlice?.content.length).toBeLessThan(fullText.length)
    const lengthBeforeMetadata = afterFirstSlice!.content.length

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'message_metadata',
        sessionId: 's1',
        messageId: 'm1',
        meta: {
          providerUsage: {
            source: 'google_generate_content',
            scope: 'request',
            rawInputTokenSemantics: 'provider_defined',
            rawOutputTokenSemantics: 'provider_defined',
            totalTokenSemantics: 'provider_reported',
            inputTokens: 128,
          },
        },
      } as unknown as ProtocolMessage)
    })

    const afterMetadata = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm1')
    expect(afterMetadata?.meta?.providerUsage).toMatchObject({ inputTokens: 128 })
    expect(afterMetadata?.content.length).toBe(lengthBeforeMetadata)

    await stepFrame(16)
    const afterNextFrame = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm1')
    expect(afterNextFrame!.content.length).toBeGreaterThan(lengthBeforeMetadata)
  })

  it.each([false, true])('drains a committed terminal tail with the window hidden=%s', async hidden => {
    const fullThinking = '先分析第一条约束条件，再检查跨模块调用路径是否完整一致。'
    const fullText = '核对完毕，这里是平滑收尾的最终结论正文内容。'

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'stream_start',
        sessionId: 's1',
        messageId: 'm-tail',
      } as unknown as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'response',
        sessionId: 's1',
        messageId: 'm-tail',
        thinking: fullThinking,
        content: fullText,
        isComplete: false,
      } as unknown as ProtocolMessage)
    })

    const initial = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tail')
    expect(initial?.thinking?.length ?? 0).toBeGreaterThan(0)
    expect(initial?.thinking?.length ?? 0).toBeLessThan(fullThinking.length)
    expect(initial?.content).toBe('')

    await stepFrame(16)
    const afterOneFrame = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tail')
    expect(afterOneFrame!.thinking!.length).toBeGreaterThan(initial!.thinking!.length)
    expect(afterOneFrame!.content).toBe('')

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'session_history_commit',
        source: 'chat_assistant_terminal',
        sessionId: 's1',
        historyRevision: 3,
        messageCount: 1,
        session: { id: 's1', title: 'S1', createdAt: 1, updatedAt: 2, messageCount: 1 },
        messagePage: {
          messages: [{
            id: 'm-tail',
            role: 'assistant',
            content: fullText,
            thinking: fullThinking,
            timestamp: 2,
            historySequence: 1,
            isComplete: true,
            segments: [
              { type: 'thinking', content: fullThinking },
              { type: 'text', content: fullText },
            ],
          }],
          hasMore: false,
          historyRevision: 3,
          firstHistorySequence: 1,
          lastHistorySequence: 1,
        },
      } as unknown as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'response',
        sessionId: 's1',
        messageId: 'm-tail',
        content: '',
        isComplete: true,
      } as unknown as ProtocolMessage)
    })

    expect(useWorkbenchStore.getState().messageHistoryBySession.s1?.historyRevision).toBe(3)
    const rightAfterTerminal = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tail')
    expect(rightAfterTerminal?.isComplete).toBe(false)
    expect(rightAfterTerminal?.content.length ?? 0).toBeLessThan(fullText.length)

    if (hidden) {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    } else {
      for (let i = 0; i < 16; i += 1) await stepFrame(16)
    }

    const settled = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tail')
    expect(settled?.thinking).toBe(fullThinking)
    expect(settled?.content).toBe(fullText)
    expect(settled?.isComplete).toBe(true)
    expect(settled?.historySequence).toBe(1)
  })

  it('settles the pre-tool glide before post-tool text and flushes on session switch', async () => {
    const preToolText = '在调用工具之前展示的说明文本。'.repeat(20)
    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'stream_start',
        sessionId: 's1',
        messageId: 'm-tool',
      } as unknown as ProtocolMessage)
      workbenchConnection.onMessage?.({
        type: 'response',
        sessionId: 's1',
        messageId: 'm-tool',
        content: preToolText,
        isComplete: false,
      } as unknown as ProtocolMessage)
    })

    expect(
      useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tool')?.content.length,
    ).toBeLessThan(preToolText.length)

    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'tool_call',
        sessionId: 's1',
        messageId: 'm-tool',
        callId: 'call-1',
        toolName: 'read_file',
        arguments: { path: 'AGENTS.md' },
      } as unknown as ProtocolMessage)
    })

    const afterToolCall = useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tool')
    expect(afterToolCall!.content.length).toBeLessThan(preToolText.length)
    expect(afterToolCall?.toolCalls?.[0]?.status).toBe('running')
    expect(afterToolCall?.segments).toEqual([
      { type: 'text', content: afterToolCall?.content },
      { type: 'tool', toolCallId: 'call-1' },
    ])

    const postToolText = '工具返回之后的第二跳长文本在切换会话时应当立即同步落定。'
    await act(async () => {
      workbenchConnection.onMessage?.({
        type: 'response',
        sessionId: 's1',
        messageId: 'm-tool',
        content: postToolText,
        isComplete: false,
      } as unknown as ProtocolMessage)
    })
    expect(
      useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tool')?.content.length,
    ).toBeLessThan(preToolText.length + postToolText.length)

    await act(async () => {
      useWorkbenchStore.setState({ currentSessionId: 's2' })
    })
    expect(
      useWorkbenchStore.getState().messagesBySession.s1?.find((m) => m.id === 'm-tool')?.content,
    ).toBe(preToolText + postToolText)
    expect(useWorkbenchStore.getState().messagesBySession.s1?.at(-1)?.segments).toEqual([
      { type: 'text', content: preToolText }, { type: 'tool', toolCallId: 'call-1' }, { type: 'text', content: postToolText },
    ])
  })

  it.each(['tool_call_delta', 'provider_activity'])('shows %s immediately while thinking and text drain before it', async type => {
    const thinking = '检查目录。'.repeat(16)
    const content = '准备读取文件。'.repeat(42)
    const activity = { id: 'activity', tool: 'web_search', protocol: 'responses', provider: 'api', declared: true, status: 'running' }
    const segment = type === 'provider_activity' ? { type, activityId: 'activity' } : { type: 'tool', toolCallId: 'read' }
    await act(async () => {
      emit('stream_start')
      emit('response', { thinking, content, isComplete: false })
      if (type === 'provider_activity') emit(type, { providerActivity: activity })
      else emit(type, { callId: 'read', toolName: 'read', argumentsDelta: '{"path":"draft"' })
    })
    expect(liveMessage().segments?.at(-1)).toEqual(segment)
    expect(liveMessage().content).toBe('')
    if (type === 'tool_call_delta') {
      expect(liveMessage().toolCalls?.[0]?.status).toBe('pending')
      await act(async () => { emit('tool_call', { callId: 'read', toolName: 'read', arguments: { path: 'final' }, argumentsJson: '{"path":"final"}' }) })
      expect(liveMessage().toolCalls?.[0]).toMatchObject({ status: 'running', arguments: { path: 'final' }, argumentsJson: '{"path":"final"}' })
    }
    const lengths: number[] = []
    for (let frame = 0; frame < 14; frame++) {
      await stepFrame()
      const msg = liveMessage()
      expect(msg.segments?.at(-1)).toEqual(segment)
      lengths.push(msg.content.length)
    }
    expect(lengths.filter(length => length > 0 && length < content.length).length).toBeGreaterThan(2)
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b))
    expect(liveMessage().segments).toEqual([{ type: 'thinking', content: thinking }, { type: 'text', content }, segment])
  })

  it.each([0, 600, 1_200])('drains a 1200-character stream_end with %i characters already received', async received => {
    const content = '文'.repeat(1_200)
    await act(async () => {
      emit('stream_start')
      if (received) emit('stream_chunk', { content: content.slice(0, received) })
      emit('stream_end', { content })
    })
    const initial = liveMessage().content.length
    expect(initial).toBeLessThan(10)
    expect(liveMessage().isComplete).toBe(false)
    await stepFrame()
    expect(liveMessage().content.length).toBeGreaterThan(initial)
    for (let i = 0; i < 8; i++) await stepFrame()
    expect(liveMessage().content.length).toBeLessThan(content.length)
    for (let i = 0; i < 8; i++) await stepFrame()
    expect(liveMessage()).toMatchObject({ content, isComplete: true, segments: [{ type: 'text', content }] })
  })
})
