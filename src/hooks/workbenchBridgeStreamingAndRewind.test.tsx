// SPDX-License-Identifier: MPL-2.0
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHistoryRewindStatus } from '@shared/chat/chatHistoryRewind'
import type { ChatSessionHistoryCommitEvent } from '@shared/chat/chatSessionHistoryCommit'
import type { ChatMessage, ProtocolMessage, SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import type { ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { hasInFlightAssistantActivity } from '@/features/chat/activity/chatSessionActivity'
import { initialState, useWorkbenchStore, type ModelOption } from '@/store'
import { useProviderModelCatalog } from './useProviderModelCatalog'
import { useWorkbenchBridge } from './useWorkbenchBridge'

const connection = vi.hoisted(() => ({
  status: 'connected',
  onMessage: null as ((message: ProtocolMessage) => void) | null,
  onStatusChange: null as ((status: string) => void) | null,
  onReconnectAttemptChange: null as ((attempt: number) => void) | null,
  connect: vi.fn(),
  disconnect: vi.fn(),
}))
vi.mock('@/app/ipcConnection', () => ({ workbenchConnection: connection }))
vi.mock('@/app/workbenchBridge', () => ({ requestPlanList: vi.fn() }))
vi.mock('@/i18n/I18nProvider', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

describe('history rewind commits through the real Renderer bridge', () => {
  const sessionId = 'rewind-bridge-session'
  const otherSessionId = 'rewind-bridge-other'
  let root: Root | null = null
  let container: HTMLDivElement

  function session(id: string, messageCount: number): SessionInfo {
    return { id, title: id, createdAt: 1, updatedAt: 10, messageCount }
  }

  function message(index: number, id = sessionId): ChatMessage {
    return { id: `${id}-${index}`, role: index % 2 ? 'user' : 'assistant', content: `message ${index}`, timestamp: index, historySequence: index, isComplete: true }
  }

  function pending(id = sessionId, userIndex = 3): SessionHistoryRewindStatus {
    const marker = { rewindId: `rewind-${id}`, userMessageId: `${id}-${userIndex}`, prefixAnchorMessageId: userIndex > 1 ? `${id}-${userIndex - 1}` : null, archivedTurnCount: 2, createdAt: 11, status: 'pending' as const }
    return { pending: { ...marker, requestId: `request-${id}`, draft: { messageId: marker.userMessageId, content: 'Host draft', attachments: [{ type: 'file', name: 'old-file.txt', mimeType: 'text/plain' }] } }, markers: [marker] }
  }

  function event(source: ChatSessionHistoryCommitEvent['source'], revision: number, rows: ChatMessage[], rewindStatus: SessionHistoryRewindStatus, id = sessionId): ChatSessionHistoryCommitEvent {
    return {
      type: 'session_history_commit', source, sessionId: id, messageCount: rows.length, historyRevision: revision,
      session: { ...session(id, rows.length), updatedAt: revision },
      messagePage: {
        messages: rows.map((row) => ({ ...row, isComplete: true })), hasMore: false, historyRevision: revision,
        firstHistorySequence: rows[0]?.historySequence ?? null, lastHistorySequence: rows.at(-1)?.historySequence ?? null, rewindStatus,
      },
    }
  }

  function BridgeConsumer() {
    useWorkbenchBridge()
    const status = useWorkbenchStore((state) => state.messageHistoryBySession[sessionId]?.rewindStatus)
    return <output>{status?.pending?.rewindId ?? 'no pending'}</output>
  }

  async function publish(commit: ChatSessionHistoryCommitEvent) {
    await act(async () => connection.onMessage!(commit))
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const rows = [message(1), message(2), message(3), message(4)]
    vi.stubGlobal('workbench', { patchSessionState: vi.fn(), updateSessionMeta: vi.fn() })
    useWorkbenchStore.setState({
      ...initialState, currentSessionId: sessionId, sessions: [session(sessionId, 4), session(otherSessionId, 2)],
      messages: rows, messagesBySession: { [sessionId]: rows, [otherSessionId]: [message(1, otherSessionId), message(2, otherSessionId)] },
      messageHistoryBySession: { [sessionId]: { hasMore: false, loading: false, historyRevision: 10 } },
    })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root!.render(<BridgeConsumer />))
  })

  afterEach(async () => {
    await act(async () => root?.unmount()); root = null; container.remove()
    useWorkbenchStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it.each([1, 3])('removes the authoritative suffix at user %s and preserves the Host draft and marker', async (userIndex) => {
    await act(async () => useWorkbenchStore.getState().addMessageToSession(sessionId, { id: 'stale-stream', role: 'assistant', content: 'uncommitted tail', timestamp: 5, isComplete: false }))
    const rows = userIndex === 1 ? [] : [message(1), message(2)]
    const status = pending(sessionId, userIndex)
    await publish(event('chat_history_rewind', 11, rows, status))
    expect(useWorkbenchStore.getState().messages.map((row) => row.id)).toEqual(rows.map((row) => row.id))
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId].rewindStatus).toEqual(status)
    expect(container.textContent).toBe(status.pending!.rewindId)
  })

  it('invalidates undo from the Host user-admission state, never from a Renderer-only message', async () => {
    const status = pending()
    await publish(event('chat_history_rewind', 11, [message(1), message(2)], status))
    const nextUser = { ...message(7), id: 'next-user', isComplete: false }
    await act(async () => useWorkbenchStore.getState().addMessageToSession(sessionId, nextUser))
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId].rewindStatus?.pending?.rewindId).toBe(status.pending!.rewindId)

    const committed: SessionHistoryRewindStatus = { pending: null, markers: [{ ...status.markers[0]!, status: 'committed', committedMessageId: nextUser.id }] }
    await publish(event('chat_user_admission', 12, [message(1), message(2), { ...nextUser, isComplete: true }], committed))
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId].rewindStatus).toEqual(committed)
    expect(container.textContent).toBe('no pending')
    await publish(event('chat_history_rewind', 11, [message(1), message(2)], status))
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId].rewindStatus).toEqual(committed)
    expect(useWorkbenchStore.getState().messages.at(-1)?.id).toBe('next-user')
  })

  it('restores an undo commit and keeps another session’s rewind state isolated', async () => {
    await publish(event('chat_history_rewind', 11, [message(1), message(2)], pending()))
    const otherStatus = pending(otherSessionId)
    await publish(event('chat_history_rewind', 20, [], otherStatus, otherSessionId))
    await publish(event('chat_history_rewind_undo', 12, [message(1), message(2), message(3), message(4)], { pending: null, markers: [] }))
    expect(useWorkbenchStore.getState().messages).toHaveLength(4)
    expect(useWorkbenchStore.getState().messageHistoryBySession[sessionId].rewindStatus?.pending).toBeNull()
    expect(useWorkbenchStore.getState().messageHistoryBySession[otherSessionId].rewindStatus).toEqual(otherStatus)
    expect(useWorkbenchStore.getState().currentSessionId).toBe(sessionId)
  })
})

describe('tool streaming and turn recovery through the real Renderer bridge', () => {
  function BridgeConsumer() { useWorkbenchBridge(); return null }
  let root: Root
  let container: HTMLDivElement
  const sessionId = 'tool-stream-session'
  const ref = (callId: string, turnSequence = 1) => createProviderToolCallReference({ protocol: 'openai-compatible', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence, toolCallId: callId })
  const last = () => useWorkbenchStore.getState().messages.at(-1)!
  async function publish(type: ProtocolMessage['type'], payload: Record<string, unknown> = {}) {
    await act(async () => connection.onMessage!({ type, sessionId, ...payload }))
  }

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('workbench', { patchSessionState: vi.fn(), updateSessionMeta: vi.fn() })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: sessionId, sessions: [{ id: sessionId, title: 'Tools', createdAt: 1, updatedAt: 1, messageCount: 0 }], thinkingDisplayMode: 'hidden' })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(<BridgeConsumer />))
  })

  afterEach(async () => {
    await act(async () => root.unmount()); container.remove()
    useWorkbenchStore.getState().reset(); vi.unstubAllGlobals()
  })

  it('keeps a live result bound to its durable owner and rejects foreign receipts', async () => {
    await publish('stream_start', { messageId: 'reply' })
    for (const callId of ['one', 'two']) {
      const refFields = { callId, providerToolCallRef: ref(callId) }
      await publish('tool_call', { ...refFields, toolName: 'run_command', arguments: {} })
      const resultReadback = { sessionId: callId === 'one' ? sessionId : 'other', messageId: 'saved-step', historySequence: 3, toolCallId: callId, resultVersion: 'b'.repeat(64) }
      const result = JSON.stringify({ output: 'preview…', exit_code: 0 })
      await publish('tool_result', { ...refFields, result, resultReadback, success: true })
      const call = last().toolCalls!.find(item => item.id === callId)!
      expect(call.result).toBe(result)
      expect(call.resultReadback).toEqual(callId === 'one' ? resultReadback : undefined)
    }
  })

  it('merges MCP identity across unnamed fragments, running calls and final display metadata', async () => {
    const toolName = 'mcp_' + 'a'.repeat(32)
    const reference = { callId: 'call', providerToolCallRef: ref('call') }
    const mcp = { serverId: 'index', serverName: 'Codegraph', toolName: 'codegraph_explore' }
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call_delta', { ...reference, toolName, argumentsDelta: '{', displayJson: JSON.stringify({ mcp }) })
    await publish('tool_call_delta', { ...reference, argumentsDelta: '}' })
    expect(last().toolCalls?.[0]).toMatchObject({ status: 'pending', name: toolName, displayJson: JSON.stringify({ mcp }) })
    await publish('tool_call', { ...reference, toolName, arguments: {} })
    expect(last().toolCalls?.[0]).toMatchObject({ status: 'running', displayJson: JSON.stringify({ mcp }) })
    const browser = { action: 'snapshot', pages: [{ engine: 'embedded', tabId: 'tab' }] }
    await publish('tool_result', { ...reference, success: true, result: 'original', displayJson: JSON.stringify({ browser }) })
    expect(last().toolCalls?.[0]).toMatchObject({ status: 'completed', name: toolName, result: 'original' })
    expect(JSON.parse(last().toolCalls![0].displayJson!)).toEqual({ browser, mcp })
  })

  it('updates only the running call display and ignores invalid or late search progress', async () => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call', { callId: 'search', toolName: 'grep', arguments: { pattern: 'needle' }, providerToolCallRef: ref('search') })
    const progress = { kind: 'file_search', phase: 'scanning', visitedEntries: 12, scannedFiles: 10, readBytes: 1024, matchCount: 2, elapsedMs: 100 }
    await publish('tool_progress', { callId: 'search', progress, providerToolCallRef: ref('search') })
    expect(last().toolCalls).toMatchObject([{ status: 'running', displayJson: JSON.stringify({ searchProgress: progress }) }])
    expect(last().toolCalls?.[0].result).toBeUndefined()
    expect(last().segments?.filter(part => part.type === 'tool')).toHaveLength(1)
    await publish('tool_progress', { callId: 'search', progress: { ...progress, scannedFiles: -1 }, providerToolCallRef: ref('search') })
    await publish('tool_progress', { callId: 'search', progress: { ...progress, scannedFiles: 999 }, providerToolCallRef: ref('search', 2) })
    expect(last().toolCalls?.[0].displayJson).toBe(JSON.stringify({ searchProgress: progress }))
    await publish('tool_result', { callId: 'search', success: true, result: 'done', providerToolCallRef: ref('search') })
    await publish('tool_progress', { callId: 'search', progress: { ...progress, scannedFiles: 999 }, providerToolCallRef: ref('search') })
    expect(last().toolCalls).toMatchObject([{ status: 'completed', result: 'done', displayJson: JSON.stringify({ searchProgress: progress }) }])
  })

  it('binds Codex MCP progress to the live provider observation', async () => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call', {
      callId: 'mcp', toolName: 'Codex MCP (catalog/lookup)', arguments: {},
      executionProvenance: 'provider_observed', providerName: 'codex_cli',
    })
    await publish('tool_call', { callId: 'host', toolName: 'echo', arguments: {} })
    const progress = { kind: 'codex_mcp', message: 'Reading catalog' }
    await publish('tool_progress', { callId: 'mcp', sessionId: undefined, progress })
    expect(last().toolCalls?.[0].displayJson).toBeUndefined()
    await publish('tool_progress', { callId: 'mcp', progress })
    await publish('tool_progress', { callId: 'host', progress })
    const displayJson = JSON.stringify({ codexMcpProgress: progress })
    expect(last().toolCalls?.[0]).toMatchObject({ status: 'running', displayJson })
    expect(last().toolCalls?.[1].displayJson).toBeUndefined()
    await publish('tool_result', { callId: 'mcp', success: true, result: 'found' })
    await publish('tool_progress', { callId: 'mcp', progress: { ...progress, message: 'Late progress' } })
    expect(last().toolCalls?.[0]).toMatchObject({ status: 'completed', result: 'found', displayJson })
  })

  it.each(['text', 'thinking'] as const)('keeps the original background %s deadline during foreground tool activity', async (kind) => {
    const background = `background-deadline-${kind}`
    useWorkbenchStore.setState(state => ({ sessions: [...state.sessions, { ...state.sessions[0], id: background }] }))
    await publish('stream_start', { messageId: 'reply' })
    for (const callId of ['first-result', 'second-result']) await publish('tool_call', { callId, toolName: 'echo', arguments: {}, providerToolCallRef: ref(callId) })
    await publish('stream_start', { sessionId: background, messageId: 'background-reply' })
    vi.useFakeTimers()
    try {
      await publish('response', { sessionId: background, content: kind === 'text' ? 'Background progress.' : '', thinking: kind === 'thinking' ? 'Background progress.' : undefined, isComplete: false })
      for (const callId of ['first-result', 'second-result']) {
        await act(async () => { await vi.advanceTimersByTimeAsync(20) })
        await publish('tool_result', { callId, success: true, result: 'done', providerToolCallRef: ref(callId) })
      }
      const value = () => { const message = useWorkbenchStore.getState().messagesBySession[background].at(-1)!; return kind === 'text' ? message.content : message.thinking ?? '' }
      expect(value()).toBe('')
      await act(async () => { await vi.advanceTimersByTimeAsync((kind === 'text' ? 50 : 200) - 40) })
      expect(value()).toBe('Background progress.')
    } finally { vi.useRealTimers() }
  })

  it.each([true, false])('settles a tool without prematurely publishing other sessions (explicit session: %s)', async (explicitSession) => {
    const background = 'background-result-scope'
    useWorkbenchStore.setState(state => ({ sessions: [...state.sessions, { ...state.sessions[0], id: background }] }))
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call', { callId: 'scoped', toolName: 'echo', arguments: {}, providerToolCallRef: ref('scoped') })
    await publish('stream_start', { sessionId: background, messageId: 'background-reply' })
    vi.useFakeTimers()
    try {
      await publish('response', { content: 'Own text before result.', isComplete: false })
      await publish('response', { sessionId: background, content: 'Other pending text.', isComplete: false })
      await publish('tool_result', { sessionId: explicitSession ? sessionId : undefined, callId: 'scoped', success: true, result: 'Done', providerToolCallRef: ref('scoped') })
      expect(last()).toMatchObject({ content: 'Own text before result.', toolCalls: [{ id: 'scoped', status: 'completed', result: 'Done' }] })
      expect(useWorkbenchStore.getState().messagesBySession[background].at(-1)?.content).toBe('')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(useWorkbenchStore.getState().messagesBySession[background].at(-1)?.content).toBe('Other pending text.')
    } finally { vi.useRealTimers() }
  })

  it('keeps scheduled text intact when a tool result has no unambiguous owner', async () => {
    document.documentElement.dataset.hbsReducedMotion = 'reduce'
    await publish('stream_start', { messageId: 'reply' })
    vi.useFakeTimers()
    try {
      await publish('response', { content: '\n', isComplete: false })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      await publish('response', { content: 'First.', isComplete: false })
      expect(last().content).toBe('\nFirst.')
      await publish('response', { content: ' Still pending.', isComplete: false })
      await publish('tool_result', { callId: 'unknown', success: false, result: 'No owner' })
      await publish('tool_result', { callId: 'unknown', success: false, result: 'Invalid identity', providerToolCallRef: {} })
      expect(last().content).toBe('\nFirst.')
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(last().content).toBe('\nFirst. Still pending.')
    } finally { vi.useRealTimers(); delete document.documentElement.dataset.hbsReducedMotion }
  })

  it('flushes concurrent sessions atomically while a terminal event only flushes its own pending stream', async () => {
    document.documentElement.dataset.hbsReducedMotion = 'reduce'
    const targets = [sessionId, 'background-a', 'background-b']
    useWorkbenchStore.setState(state => ({ sessions: targets.map(id => ({ ...state.sessions[0], id })) }))
    for (const target of targets) await publish('stream_start', { sessionId: target, messageId: 'reply' })
    vi.useFakeTimers()
    try {
      for (const target of targets) await publish('response', { sessionId: target, content: target, isComplete: false })
      const snapshots: string[][] = []
      const stop = useWorkbenchStore.subscribe(state => snapshots.push(targets.map(id => state.messagesBySession[id].at(-1)?.content ?? '')))
      try { await act(async () => { await vi.advanceTimersByTimeAsync(50) }) } finally { stop() }
      expect(snapshots).toEqual([targets])
      for (const target of targets) await publish('response', { sessionId: target, content: '+tail', isComplete: false })
      await publish('response', { sessionId: targets[1], content: '', isComplete: true })
      expect(useWorkbenchStore.getState().messagesBySession[targets[1]].at(-1)).toMatchObject({ content: `${targets[1]}+tail`, isComplete: true })
      expect(useWorkbenchStore.getState().messagesBySession[targets[2]].at(-1)?.content).toBe(targets[2])
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(useWorkbenchStore.getState().messagesBySession[targets[2]].at(-1)?.content).toBe(`${targets[2]}+tail`)
      expect(last().content).toBe(`${sessionId}+tail`)
    } finally { vi.useRealTimers(); delete document.documentElement.dataset.hbsReducedMotion }
  })

  it('keeps hosted activity updates out of the client tool ledger and preserves text/activity arrival order', async () => {
    const activity = { id: 'request-1:search-1', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', status: 'running', declared: true }
    await publish('stream_start', { messageId: 'reply' })
    await publish('response', { content: 'Before search.', isComplete: false })
    await publish('provider_activity', { messageId: 'reply', providerActivity: activity })
    await publish('provider_activity', { messageId: 'reply', providerActivity: { ...activity, query: 'a query' } })
    await publish('response', { content: 'After search.', isComplete: false })
    await publish('provider_activity', { messageId: 'reply', providerActivity: { ...activity, status: 'incomplete', query: 'a query' } })
    await publish('message_metadata', { messageId: 'reply', meta: { turnOutcome: { status: 'incomplete', reason: 'provider_tool_incomplete', retryable: true }, retryCheckpointId: 'checkpoint-1' } })
    await publish('response', { content: '', isComplete: true })
    expect(last().content).toBe('Before search.After search.')
    expect(last().segments).toEqual([{ type: 'text', content: 'Before search.' }, { type: 'provider_activity', activityId: activity.id }, { type: 'text', content: 'After search.' }])
    expect(last().toolCalls ?? []).toEqual([])
    expect(last().meta).toMatchObject({ providerActivities: [{ id: activity.id, status: 'incomplete', query: 'a query' }], turnOutcome: { status: 'incomplete' }, retryCheckpointId: 'checkpoint-1' })
    await publish('provider_activity', { messageId: 'reply', providerActivity: activity })
    expect(last().meta?.providerActivities).toMatchObject([{ status: 'incomplete' }])
  })

  it('removes a provisional chip when a delayed tool name resolves to the authoritative clarification flow', async () => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call_delta', { callId: 'question', argumentsDelta: '{', providerToolCallRef: ref('question') })
    expect(last().toolCalls).toMatchObject([{ id: 'question', status: 'pending' }])
    await publish('tool_call', { callId: 'question', toolName: 'ask_user_question', arguments: { questions: [] }, providerToolCallRef: ref('question') })
    expect(last().toolCalls).toEqual([])
    expect(last().segments).toEqual([])
  })

  it('keeps parallel argument drafts separate, replaces them with complete calls and retains reasoning order', async () => {
    document.documentElement.dataset.hbsReducedMotion = 'reduce'
    try {
      await publish('stream_start', { messageId: 'reply' })
      await publish('response', { content: '', thinking: 'Public thinking', isComplete: false })
      await publish('response', { content: 'Before tools', isComplete: false })
      await publish('tool_call_delta', { callId: 'first', toolName: 'echo', argumentsDelta: '{"text":', providerToolCallRef: ref('first') })
      await publish('tool_call_delta', { callId: 'second', toolName: 'echo', argumentsDelta: '{"text":"two"}', providerToolCallRef: ref('second') })
      await publish('tool_call_delta', { callId: 'first', argumentsDelta: '"one"}', providerToolCallRef: ref('first') })
      expect(last().toolCalls).toMatchObject([
        { id: 'first', name: 'echo', status: 'pending', arguments: {}, argumentsJson: '{"text":"one"}' },
        { id: 'second', status: 'pending', arguments: {}, argumentsJson: '{"text":"two"}' },
      ])
      expect(last().segments?.map((part) => part.type)).toEqual(['thinking', 'text', 'tool', 'tool'])
      expect(last().thinking).toBe('Public thinking')
      for (const [callId, text] of [['first', 'one'], ['second', 'two']]) {
        await publish('tool_call', { callId, toolName: 'echo', arguments: { text }, providerToolCallRef: ref(callId) })
        await publish('tool_result', { callId, success: true, result: text, providerToolCallRef: ref(callId) })
      }
      await publish('response', { content: 'After tools', isComplete: true })
      expect(last().toolCalls).toHaveLength(2)
      expect(last().toolCalls).toMatchObject([{ arguments: { text: 'one' }, status: 'completed', result: 'one' }, { arguments: { text: 'two' }, status: 'completed', result: 'two' }])
      expect(last().segments?.map((part) => part.type)).toEqual(['thinking', 'text', 'tool', 'tool', 'text'])
      expect(last().isComplete).toBe(true)
    } finally { delete document.documentElement.dataset.hbsReducedMotion }
  })

  it.each(['stream_end', 'response', 'error'] as const)('settles interrupted drafts without claiming tool execution at %s', async (terminal) => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call_delta', { callId: 'unfinished', toolName: 'echo', argumentsDelta: '{"text":', providerToolCallRef: ref('unfinished') })
    await publish(terminal, terminal === 'response' ? { content: '', isComplete: true }
      : terminal === 'error' ? { messageId: 'reply', code: 'stream_interrupted', message: 'Stream ended early' } : {})
    expect(last().isComplete).toBe(true)
    expect(last().toolCalls).toMatchObject([{ status: 'failed', arguments: {}, result: 'chat.tools.argumentsInterrupted' }])
  })

  it('distinguishes output-token-limit truncation from generic interruption when response ends at max_tokens', async () => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call_delta', { callId: 'unfinished-edit', toolName: 'edit', argumentsDelta: '{"path":"a.md","edits":[', providerToolCallRef: ref('unfinished-edit') })
    await publish('response', { content: '', isComplete: true, finishReason: 'length' })
    expect(last().isComplete).toBe(true)
    expect(last().toolCalls).toMatchObject([{ status: 'failed', arguments: {}, result: 'chat.tools.argumentsTruncatedByMaxTokens' }])
  })

  it('keeps one settled row when the terminal history commit lands before the late stream_start and error', async () => {
    const reason = '400 Expected one of either `reasoning_effort` or custom `thinking_config`; found both.'
    const user = { id: 'ask', role: 'user' as const, content: 'search', timestamp: 1, historySequence: 1, isComplete: true }
    const failed = { id: 'reply', role: 'assistant' as const, content: '', timestamp: 2, historySequence: 2, isComplete: true, backendType: 'native_agent' as const, modelId: 'gemini-3.8-flash', meta: { turnError: { source: 'bridge', code: 'openai_compatible_http_400', message: reason, occurredAt: 2 } } }
    await publish('session_history_commit', { source: 'chat_assistant_terminal', messageCount: 2, historyRevision: 2, session: { id: sessionId, title: 'Tools', createdAt: 1, updatedAt: 2, messageCount: 2 }, messagePage: { messages: [user, failed], hasMore: false, historyRevision: 2, firstHistorySequence: 1, lastHistorySequence: 2 } })
    await publish('stream_start', { messageId: 'reply', backendType: 'native_agent', model: 'gemini-3.8-flash', provider: 'google' })
    await publish('error', { messageId: 'reply', code: 'openai_compatible_http_400', message: reason })
    const messages = useWorkbenchStore.getState().messages
    expect(messages.map((message) => [message.id, message.isComplete])).toEqual([['ask', true], ['reply', true]])
    expect(last().meta?.turnError).toMatchObject({ code: 'openai_compatible_http_400', message: reason })
    expect(hasInFlightAssistantActivity(messages)).toBe(false)
  })

  it('still opens a live row for an unseen stream_start', async () => {
    await publish('stream_start', { messageId: 'fresh' })
    expect(last()).toMatchObject({ id: 'fresh', isComplete: false })
  })

  it('shows each iteration once when the failed turn is committed before the live row settles', async () => {
    const user = { id: 'ask', role: 'user' as const, content: 'Test the terminal link', timestamp: 1, historySequence: 1, isComplete: true }
    const iteration = (id: string, historySequence: number, text: string, callId: string) => ({
      id, role: 'assistant' as const, content: text, timestamp: historySequence, historySequence, isComplete: true,
      segments: [{ type: 'text' as const, content: text }, { type: 'tool' as const, toolCallId: callId }],
      toolCalls: [{ id: callId, name: 'exec_command', arguments: {}, status: 'completed' as const, result: 'ok' }],
    })
    const failed = { id: 'reply', role: 'assistant' as const, content: '', timestamp: 4, historySequence: 4, isComplete: true, segments: [], toolCalls: [] }
    await publish('stream_start', { messageId: 'reply' })
    for (const [text, callId] of [['First look.', 'call-1'], ['Second look.', 'call-2']]) {
      await publish('response', { content: text, isComplete: false })
      await publish('tool_call', { callId, toolName: 'exec_command', arguments: {}, providerToolCallRef: ref(callId) })
      await publish('tool_result', { callId, success: true, result: 'ok', providerToolCallRef: ref(callId) })
    }
    await publish('session_history_commit', { source: 'chat_assistant_terminal', messageCount: 4, historyRevision: 4, session: { id: sessionId, title: 'Tools', createdAt: 1, updatedAt: 4, messageCount: 4 }, messagePage: { messages: [user, iteration('iteration-1', 2, 'First look.', 'call-1'), iteration('iteration-2', 3, 'Second look.', 'call-2'), failed], hasMore: false, historyRevision: 4, firstHistorySequence: 1, lastHistorySequence: 4 } })
    await publish('error', { messageId: 'reply', code: 'indeterminate_tool_outcome', message: 'A tool started but its outcome could not be confirmed.' })
    const messages = useWorkbenchStore.getState().messages
    expect(messages.map((message) => message.id)).toEqual(['ask', 'iteration-1', 'iteration-2', 'reply'])
    const rowsShowing = (text: string) => messages.filter((message) => message.content?.includes(text)
      || message.segments?.some((segment) => segment.type === 'text' && segment.content.includes(text))).map((message) => message.id)
    expect(rowsShowing('First look.')).toEqual(['iteration-1'])
    expect(rowsShowing('Second look.')).toEqual(['iteration-2'])
    expect(last()).toMatchObject({ id: 'reply', content: '', isComplete: true })
    expect(last().toolCalls ?? []).toEqual([])
    expect(last().segments ?? []).toEqual([])
    expect(last().meta?.turnError).toMatchObject({ code: 'indeterminate_tool_outcome' })
    expect(hasInFlightAssistantActivity(messages)).toBe(false)
  })

  it('settles pending tool argument drafts and clears session activity when chat_assistant_terminal commits before terminal response on max_tokens', async () => {
    const user = { id: 'ask', role: 'user' as const, content: 'Continue', timestamp: 1, historySequence: 1, isComplete: true }
    const truncated = {
      id: 'reply',
      role: 'assistant' as const,
      content: 'Updating four files in parallel.',
      timestamp: 2,
      historySequence: 2,
      isComplete: true,
      segments: [{ type: 'text' as const, content: 'Updating four files in parallel.' }],
      meta: {
        turnOutcome: {
          status: 'incomplete' as const,
          reason: 'max_tokens',
          message: 'Google Gemini stopped generation at the requested output token limit. Partial output is retained.',
          retryable: true,
        },
        retryCheckpointId: 'turn-1:request:1:1',
      },
    }

    await publish('stream_start', { messageId: 'reply' })
    await publish('response', { messageId: 'reply', content: 'Updating four files in parallel.', isComplete: false })
    await publish('tool_call_delta', { messageId: 'reply', callId: 'edit-1', toolName: 'edit', argumentsDelta: '{"file_path":"a.md"', providerToolCallRef: ref('edit-1') })
    await publish('tool_call_delta', { messageId: 'reply', callId: 'edit-2', toolName: 'edit', argumentsDelta: '{"file_path":"b.md"', providerToolCallRef: ref('edit-2') })
    expect(hasInFlightAssistantActivity(useWorkbenchStore.getState().messages)).toBe(true)

    await publish('session_history_commit', {
      source: 'chat_assistant_terminal',
      messageCount: 2,
      historyRevision: 2,
      session: { id: sessionId, title: 'Tools', createdAt: 1, updatedAt: 2, messageCount: 2 },
      messagePage: { messages: [user, truncated], hasMore: false, historyRevision: 2, firstHistorySequence: 1, lastHistorySequence: 2 },
    })
    await publish('message_metadata', {
      messageId: 'reply',
      meta: {
        turnOutcome: truncated.meta.turnOutcome,
        retryCheckpointId: 'turn-1:request:1:1',
      },
    })
    await publish('response', { messageId: 'reply', content: '', isComplete: true, finishReason: 'length' })

    const messages = useWorkbenchStore.getState().messages
    expect(last()).toMatchObject({
      id: 'reply',
      isComplete: true,
      meta: {
        turnOutcome: { status: 'incomplete', reason: 'max_tokens', retryable: true },
        retryCheckpointId: 'turn-1:request:1:1',
      },
    })
    expect(last().toolCalls).toMatchObject([
      { id: 'edit-1', status: 'failed', result: 'chat.tools.argumentsInterrupted' },
      { id: 'edit-2', status: 'failed', result: 'chat.tools.argumentsInterrupted' },
    ])
    expect(hasInFlightAssistantActivity(messages)).toBe(false)
  })

  it('settles abandoned earlier-modelTurn pending argument drafts as soon as an in-turn split-recovery modelTurn emits its next tool call', async () => {
    await publish('stream_start', { messageId: 'reply' })
    await publish('tool_call_delta', { messageId: 'reply', callId: 'bulk-1', toolName: 'edit', argumentsDelta: '{"file_path":"a.md"', providerToolCallRef: ref('bulk-1', 1) })
    expect(last().toolCalls).toMatchObject([{ id: 'bulk-1', status: 'pending' }])

    await publish('tool_call_delta', { messageId: 'reply', callId: 'split-1', toolName: 'edit', argumentsDelta: '{"file_path":"a.md"}', providerToolCallRef: ref('split-1', 2) })
    expect(last().toolCalls).toMatchObject([
      { id: 'bulk-1', status: 'failed', result: 'chat.tools.argumentsInterrupted' },
      { id: 'split-1', status: 'pending' },
    ])
  })
})

describe('shared renderer provider catalog source', () => {
  let root: Root
  let node: HTMLDivElement
  let view: ReturnType<typeof useProviderModelCatalog>
  let changed: (snapshot: ProviderModelCatalogSnapshot) => void
  const read = vi.fn()
  const test = vi.fn()
  const cleanup = vi.fn()
  const snapshot = (provider: string, id: string): ProviderModelCatalogSnapshot => ({
    provider, models: [{ id, displayName: id, supportsThinking: false, provider }], updatedAt: 10, checkedAt: 10, status: 'ready',
  })

  function Harness({ provider }: { provider: string }) {
    view = useProviderModelCatalog(provider)
    return <div>{view.catalog?.models[0]?.id ?? 'unknown'}</div>
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    read.mockReset(); test.mockReset(); cleanup.mockReset()
    useWorkbenchStore.setState({ ...initialState, selectedModel: '', availableModels: [] })
    vi.stubGlobal('workbench', {
      readProviderModelCatalog: read,
      testProviderConnection: test,
      onProviderModelCatalogChanged: (listener: typeof changed) => { changed = listener; return cleanup },
    })
    node = document.createElement('div'); document.body.append(node); root = createRoot(node)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    node.remove()
    useWorkbenchStore.getState().reset()
    vi.unstubAllGlobals()
  })

  it('keeps saved results through isolated draft previews and test actions', async () => {
    read.mockResolvedValue(snapshot('hook-preview', 'saved'))
    await act(async () => root.render(<Harness provider="hook-preview" />))
    expect(read).toHaveBeenCalledWith({ provider: 'hook-preview', force: false })
    read.mockResolvedValue({ ...snapshot('hook-preview', 'draft'), draft: true })
    test.mockResolvedValue({ success: true, message: 'connected', checkedAt: 20 })
    await act(async () => { await view.preview({ baseUrl: 'https://draft.test' }); await view.testConnection({ apiKey: 'draft-key' }) })
    expect(node.textContent).toBe('saved')
    await act(async () => changed(snapshot('hook-preview', 'background')))
    expect(node.textContent).toBe('background')
    await act(async () => changed({ ...snapshot('hook-preview', 'ignored'), draft: true }))
    expect(node.textContent).toBe('background')
  })

  it('does not overwrite a newer pushed catalog with a late cached IPC reply', async () => {
    let resolve!: (value: ProviderModelCatalogSnapshot) => void
    read.mockImplementation(() => new Promise<ProviderModelCatalogSnapshot>((done) => { resolve = done }))
    await act(async () => root.render(<Harness provider="hook-race" />))
    await act(async () => changed(snapshot('hook-race', 'latest')))
    await act(async () => resolve(snapshot('hook-race', 'old')))
    expect(node.textContent).toBe('latest')
    await act(async () => root.unmount())
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('shares the pre-refresh effective legacy selection with settings, retaining the current scoped ID', async () => {
    const modelOption = (id: string, modelId: string): ModelOption => ({
      id, modelId, name: modelId, provider: 'Legacy', channelName: 'Legacy API', channelType: 'api', backendType: 'native_agent', available: true,
    })
    useWorkbenchStore.setState({
      ...initialState,
      availableModels: [modelOption('api_legacy::old', 'old'), modelOption('api_other::new', 'new')],
      selectedModel: 'api_legacy::custom',
    })
    read.mockResolvedValue({ ...snapshot('legacy', 'old'), selectionMode: 'implicit', enabledModelIds: [] })
    await act(async () => root.render(<Harness provider="legacy" />))
    await act(async () => changed({ ...snapshot('legacy', 'new'), selectionMode: 'implicit', enabledModelIds: [] }))
    expect(view.catalog?.enabledModelIds).toEqual(['old', 'custom'])
    expect(view.catalog?.models[0].catalogDefaultEnabled).toBe(false)
    await act(async () => changed({ ...snapshot('legacy', 'new'), selectionMode: 'explicit', enabledModelIds: ['new'] }))
    expect(view.catalog?.enabledModelIds).toEqual(['new'])
    await act(async () => changed({ ...snapshot('legacy', 'new'), selectionMode: 'explicit', enabledModelIds: [] }))
    expect(view.catalog?.enabledModelIds).toEqual([])
  })
})
