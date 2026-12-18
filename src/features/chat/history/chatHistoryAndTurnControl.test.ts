// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseInstructionPredictionSignalInput } from '@shared/agents/instructionPrediction'
import { readChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import { parseComposerDraftRequest } from '@shared/chat/chatComposerDraft'
import { readChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { parseChatTurnControlRequest } from '@shared/chat/chatTurnControl'
import { parseGenUiFrameMessage } from '@shared/chat/chatUiArtifactDelivery'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { RENDERER_MESSAGE_PAGE_SIZE, type RendererMessagePage } from '@shared/chat/rendererMessagePage'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { buildConversationExportMarkdown as sharedMarkdown, buildConversationExportPlainText as sharedPlain } from '@shared/conversations/conversationExport'
import { createTranslator } from '@shared/i18n/core'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { parseRuntimeContextLedgerResponse, projectRuntimeContextLedgerResponse } from '@shared/runtime/runtimeContextLedgerCodec'
import type { ClarificationRequest } from '@shared/tools/clarification'
import type { WorkspaceFileNode } from '@shared/workspace/workspaceFiles'
import { initialState, useWorkbenchStore } from '@/store'
import { buildReplyTimeline, groupChatMessagesForDisplay } from '../activity/chatReplyTimeline'
import { findUniqueProviderToolCallLocation } from '../activity/providerToolCallIdentityIndex'
import { insertComposerReference, receiveComposerInsertions, type ComposerInsertion } from '../composer/composerInsertion'
import { editComposerLink, formatComposerParagraphs, readComposerBlockType, readComposerInlineLink, toggleComposerEmphasis } from '../composer/composerMarkdownEditing'
import { createPredictionOrigins } from '../composer/usePredictionOrigins'
import { WorkspaceMentionIndex } from '../composer/workspaceMentionIndex'
import { captureInterruptionAnchor, interruptionEntryKey } from '../turn-control/interruptionTimeline'
import { createEmptyPendingClarificationQueue, enqueuePendingClarification, pendingClarificationKey } from '../turn-control/pendingClarificationQueue'
import {
  createPendingMessageMetadataBuffer,
  PENDING_MESSAGE_METADATA_SESSION_LIMIT,
  PENDING_MESSAGE_METADATA_TARGET_LIMIT,
} from '../turn-control/pendingMessageMetadataBuffer'
import { placeInterruptionAnchors } from '../turn-control/placeInterruptionAnchors'
import { stopBoundConversation } from '../turn-control/stopBoundConversation'
import { buildConversationExportMarkdown, buildConversationExportPlainText } from './conversationExport'
import { findMessageById, findMessageIndexById, inheritMessageIdIndex } from './messageIdIndex'
import { mergeAuthoritativeReloadedMessages, mergeReloadedMessages } from './messageReloadMerge'
import { respondToSessionClarification } from './sessionConversationCommands'
import { inheritMainSessionContext } from './sideSessionInheritance'
import { createMainSessionTranscript } from './sideSessionTranscript'

describe('conversation export, message index, and reload merge', () => {
  it('shares the Main projection for reference-only exports without leaking private metadata or thinking', () => {
    const messages: ChatMessage[] = [
      {
        id: 'reference-only', role: 'user', content: '', timestamp: 1,
        meta: {
          privateNative: 'PRIVATE_NATIVE',
          [CHAT_USER_TURN_QUOTES_METADATA_KEY]: {
            schemaVersion: 1,
            quotes: [{ text: '引用原文😀\nSECOND_LINE', sourceRole: 'assistant', sourceLabel: 'Earlier answer', scope: 'selection', annotation: { note: 'User instruction about the quote' } }],
          },
        },
      },
      {
        id: 'answer', role: 'assistant', content: 'fallback', timestamp: 2,
        segments: [{ type: 'text', content: 'Visible answer' }, { type: 'thinking', content: 'PRIVATE_THINKING' }],
      },
    ]
    const options = { t: createTranslator('en-US'), exportedAt: new Date(3), includeToolActivity: false }
    expect(buildConversationExportMarkdown(messages, options)).toEqual(sharedMarkdown(messages, options))
    expect(buildConversationExportPlainText(messages, options)).toEqual(sharedPlain(messages, options))
    const result = buildConversationExportPlainText(messages, options).content
    for (const visible of ['引用原文😀', '> SECOND_LINE', 'Earlier answer', 'User annotation', 'User instruction about the quote']) expect(result).toContain(visible)
    for (const hidden of ['PRIVATE_THINKING', 'PRIVATE_NATIVE']) expect(result).not.toContain(hidden)
  })

  it('indexes message arrays lazily, preserves first occurrence, inherits across content updates, and rebuilds on ID changes', () => {
    let idReads = 0
    const large = Array.from({ length: 1482 }, (_, index) => ({
      get id() { idReads += 1; return `message-${index}` },
      index,
    }))
    expect(findMessageById(large, 'message-1481')).toBe(large[1481])
    expect(idReads).toBe(1482)
    for (let lookup = 0; lookup < 100; lookup += 1) {
      expect(findMessageIndexById(large, 'message-1481')).toBe(1481)
      expect(findMessageById(large, 'missing')).toBeUndefined()
    }
    expect(idReads).toBe(1482)

    for (const size of [2, 32, 64]) {
      const duplicates = Array.from({ length: size }, (_, index) => ({ id: index === 0 || index === size - 1 ? 'duplicate' : `message-${index}`, index }))
      expect(findMessageIndexById(duplicates, 'duplicate')).toBe(0)
      expect(findMessageById(duplicates, 'duplicate')).toBe(duplicates[0])
    }

    const original = Array.from({ length: 40 }, (_, index) => ({ id: `message-${index}`, generation: 'original' }))
    expect(findMessageIndexById(original, 'message-39')).toBe(39)
    const prepended = [{ id: 'message-older', generation: 'prepend' }, ...original]
    expect(findMessageIndexById(prepended, 'message-39')).toBe(40)
    expect(findMessageById(prepended.slice(0, 32), 'message-39')).toBeUndefined()
    const reloaded = Array.from({ length: 40 }, (_, index) => ({ id: index === 3 ? 'message-39' : `reloaded-${index}`, generation: 'reload' }))
    expect(findMessageById(reloaded, 'message-39')).toBe(reloaded[3])

    let updateReads = 0
    let mutable = Array.from({ length: 1482 }, (_, index) => ({
      get id() { updateReads += 1; return `message-${index}` },
      content: `content-${index}`,
    }))
    expect(findMessageIndexById(mutable, 'message-1481')).toBe(1481)
    expect(updateReads).toBe(1482)
    for (let update = 0; update < 100; update += 1) {
      const next = [...mutable]
      next[1481] = { id: 'message-1481', content: `updated-${update}` }
      inheritMessageIdIndex(mutable, next)
      mutable = next
      expect(findMessageIndexById(mutable, 'message-1481')).toBe(1481)
    }
    expect(updateReads).toBe(1482)

    const renamed = [...original]
    renamed[39] = { ...renamed[39]!, id: 'renamed' }
    expect(findMessageById(renamed, 'message-39')).toBeUndefined()
    expect(findMessageById(renamed, 'renamed')).toBe(renamed[39])
  })

  it('merges authoritative reloads by releasing settled tool bodies, trimming persisted steps, and dropping absorbed retry shells', () => {
    const settledCall = { id: 'c', name: 'exec_command', arguments: {}, status: 'completed' as const, result: 'x'.repeat(100_000) }
    const runningCall = { id: 'next', name: 'exec_command', arguments: {}, status: 'running' as const }
    const liveWithTools: ChatMessage = { id: 'a', role: 'assistant', content: 'in progress', timestamp: 1, isComplete: false, toolCalls: [settledCall, runningCall] }
    const receipt = { sessionId: 's', messageId: 'a', historySequence: 1, toolCallId: 'c', resultVersion: '1'.repeat(64) }
    const persisted = { ...liveWithTools, historySequence: 1, toolCalls: [{ ...settledCall, result: 'summary', resultReadback: receipt }] }
    const [mergedSingle] = mergeReloadedMessages([liveWithTools], [persisted])
    expect(mergedSingle?.toolCalls?.[0]).toMatchObject({ result: 'summary', resultReadback: receipt })
    expect(mergedSingle?.toolCalls?.[1]).toBe(runningCall)
    expect(settledCall.result).toHaveLength(100_000)

    const userRow: ChatMessage = { id: 'user-r4', role: 'user', content: 'Audit mobile sync and subagents', timestamp: 1, historySequence: 1, isComplete: true }
    const step1Text = '我会并行派发三路只读审查，同时做主会话检索，并在读回首轮结果后安排交叉核验。'
    const step2Text = '阅读进度节点已返回，但 A、B 多次等待后仍显示运行中；我会核对会话回读，不重发标记。'
    const step3LiveText = '正在汇总最终交叉核验结论。'
    const restoredStep1: ChatMessage = {
      id: 'message-step-1', role: 'assistant', content: step1Text, thinking: '先拆解三路子任务', timestamp: 2, historySequence: 2, isComplete: true,
      segments: [{ type: 'thinking', content: '先拆解三路子任务' }, { type: 'text', content: step1Text }, { type: 'tool', toolCallId: 'call-spawn-a' }],
      toolCalls: [{ id: 'call-spawn-a', name: 'spawn_agent', arguments: {}, status: 'completed', result: '{"task_id":"a"}' }],
    }
    const restoredStep2: ChatMessage = {
      id: 'message-step-2', role: 'assistant', content: step2Text, thinking: '检查子代理状态', timestamp: 3, historySequence: 3, isComplete: true,
      segments: [{ type: 'thinking', content: '检查子代理状态' }, { type: 'text', content: step2Text }, { type: 'tool', toolCallId: 'call-wait-ab' }],
      toolCalls: [{ id: 'call-wait-ab', name: 'wait_agent', arguments: {}, status: 'running' }],
    }
    const cumulativeLiveAssistant: ChatMessage = {
      id: 'assistant-final-live', role: 'assistant', content: `${step1Text}${step2Text}${step3LiveText}`,
      thinking: '先拆解三路子任务检查子代理状态核验最终证据', timestamp: 2, isComplete: false,
      segments: [
        { type: 'thinking', content: '先拆解三路子任务' }, { type: 'text', content: step1Text }, { type: 'tool', toolCallId: 'call-spawn-a' },
        { type: 'thinking', content: '检查子代理状态' }, { type: 'text', content: step2Text }, { type: 'tool', toolCallId: 'call-wait-ab' },
        { type: 'thinking', content: '核验最终证据' }, { type: 'text', content: step3LiveText }, { type: 'tool', toolCallId: 'call-grep-final' },
      ],
      toolCalls: [
        { id: 'call-spawn-a', name: 'spawn_agent', arguments: {}, status: 'completed', result: '{"task_id":"a"}' },
        { id: 'call-wait-ab', name: 'wait_agent', arguments: {}, status: 'completed', result: '{"timedOut":true}', displayJson: '{"elapsedMs":30000}' },
        { id: 'call-grep-final', name: 'grep', arguments: { pattern: 'help' }, status: 'running' },
      ],
    }

    const merged = mergeAuthoritativeReloadedMessages([userRow, cumulativeLiveAssistant], [userRow, restoredStep1, restoredStep2])
    expect(merged.map(m => m.id)).toEqual(['user-r4', 'message-step-1', 'message-step-2', 'assistant-final-live'])
    expect(merged[2]?.toolCalls?.[0]).toMatchObject({ id: 'call-wait-ab', status: 'completed', result: '{"timedOut":true}', displayJson: '{"elapsedMs":30000}' })
    const trimmedLive = merged[3]!
    expect(trimmedLive).toMatchObject({ isComplete: false, content: step3LiveText, thinking: '核验最终证据' })
    expect(trimmedLive.toolCalls?.map(c => c.id)).toEqual(['call-grep-final'])

    const sessions = [{ sessionId: 'r4', messages: merged }]
    expect(findUniqueProviderToolCallLocation(sessions, 'call-spawn-a')?.message.id).toBe('message-step-1')
    expect(findUniqueProviderToolCallLocation(sessions, 'call-wait-ab')?.message.id).toBe('message-step-2')
    expect(findUniqueProviderToolCallLocation(sessions, 'call-grep-final')?.message.id).toBe('assistant-final-live')

    const assistantGroup = groupChatMessagesForDisplay(merged).find(g => g.kind === 'reply')!
    const textParts = buildReplyTimeline(assistantGroup.members)
      .filter((entry): entry is { messageId: string; part: { type: 'text'; key: string; content: string } } => entry.part.type === 'text')
      .map(entry => entry.part.content)
    expect(textParts).toEqual([step1Text, step2Text, step3LiveText])

    const completedTrimmedLive: ChatMessage = {
      ...trimmedLive, isComplete: true,
      segments: [...(trimmedLive.segments ?? []), { type: 'runtime-capability', itemId: 'rc-step-1' }],
      meta: { runtimeCapabilityChain: { items: [{ id: 'rc-step-1', capabilityId: 'builtin.grep', capabilityName: 'grep', status: 'completed', ok: true, timestamp: 10 }] } },
    }
    const restoredFinal: ChatMessage = {
      id: 'assistant-final-live', role: 'assistant', content: `${step3LiveText}\n审查完成。`, timestamp: 4, historySequence: 4, isComplete: true,
      segments: [{ type: 'text', content: `${step3LiveText}\n审查完成。` }],
    }
    const settled = mergeAuthoritativeReloadedMessages([userRow, restoredStep1, restoredStep2, completedTrimmedLive], [userRow, restoredStep1, restoredStep2, restoredFinal])
    expect(settled.at(-1)).toMatchObject({ id: 'assistant-final-live', segments: [{ type: 'text', content: `${step3LiveText}\n审查完成。` }] })

    const sharedTool = { id: 'shared-call', providerToolCallRef: createProviderToolCallReference({ protocol: 'openai-compatible', transcriptKey: 'sha256:' + 'a'.repeat(64), turnSequence: 1, toolCallId: 'shared-call' }), name: 'read', arguments: {}, status: 'completed' as const }
    const retryingLive: ChatMessage = {
      id: 'optimistic', role: 'assistant', timestamp: 1, isComplete: false, content: 'done',
      toolCalls: [sharedTool], segments: [{ type: 'tool', toolCallId: sharedTool.id }, { type: 'text', content: 'done' }],
      meta: { providerRecovery: { status: 'retrying', attempt: 4, turnSequence: 1 } },
    }
    const steps: ChatMessage[] = [
      { id: 'step', role: 'assistant', timestamp: 2, historySequence: 70, isComplete: true, content: '', toolCalls: [sharedTool] },
      { id: 'final', role: 'assistant', timestamp: 3, historySequence: 71, isComplete: true, content: 'done' },
    ]
    expect(mergeReloadedMessages([retryingLive], steps).at(-1)).toMatchObject({ id: 'optimistic', content: '', isComplete: false })
    expect(mergeReloadedMessages([retryingLive], steps).at(-1)?.meta?.providerRecovery).toBeNull()
    const later = { status: 'waiting', attempt: 1, turnSequence: 2 }
    expect(mergeReloadedMessages([{ ...retryingLive, meta: { providerRecovery: later } }], steps).at(-1)?.meta?.providerRecovery).toEqual(later)
    expect(mergeReloadedMessages([retryingLive], steps, true)).toEqual(steps)
  })
})

describe('delegated session clarification commands and side-session inheritance', () => {
  const t = createTranslator('zh-CN')
  const initialLoad = useWorkbenchStore.getState().loadOlderMessagesForSession
  const ask = (id: string, content: string): ChatMessage => ({ id, role: 'user', content, timestamp: 1 })
  const reply = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', content, timestamp: 2, isComplete: true, ...extra })
  const respondClarificationRequest = vi.fn(async () => ({ ok: true }))

  beforeEach(() => {
    respondClarificationRequest.mockReset().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { workbench: { respondClarificationRequest } })
  })

  afterEach(() => {
    useWorkbenchStore.setState({ ...initialState, loadOlderMessagesForSession: initialLoad })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('responds to delegated child clarifications without consuming the parent or accepting orphaned/internal sessions', async () => {
    const question = (session: string): ClarificationRequest => ({
      id: 'provider-same-id', responseRequestId: 'host-' + session, source: 'clarify',
      questions: [{ key: 'q', title: 'Question', prompt: 'Choose', options: [{ id: 'a', label: 'A' }], multiSelect: false, allowOther: false }],
    })
    useWorkbenchStore.setState({
      ...initialState,
      sessions: [
        { id: 'parent', title: 'Parent', createdAt: 1, updatedAt: 1, messageCount: 0 },
        { id: 'child', title: 'Child', createdAt: 1, updatedAt: 1, messageCount: 0, sessionKind: 'agent_task', parentSessionId: 'parent' },
        { id: 'private', title: 'Private', createdAt: 1, updatedAt: 1, messageCount: 0, sessionKind: 'selection_ai' },
      ],
      currentSessionId: 'parent',
    })
    const state = useWorkbenchStore.getState()
    state.enqueuePendingUserQuestion('parent', question('parent'))
    state.enqueuePendingUserQuestion('child', question('child'))
    const key = pendingClarificationKey('child', 'provider-same-id')
    expect(await respondToSessionClarification('child', { clarificationId: key, status: 'submitted', answers: { q: { optionIds: ['a'] } } })).toBe('responded')
    expect(respondClarificationRequest).toHaveBeenCalledExactlyOnceWith({ requestId: 'host-child', status: 'submitted', answers: { q: { optionIds: ['a'] } } })
    expect(useWorkbenchStore.getState().pendingUserQuestionQueue.entries[pendingClarificationKey('parent', 'provider-same-id')]).toBeDefined()
    expect(useWorkbenchStore.getState().currentSessionId).toBe('parent')

    respondClarificationRequest.mockClear()
    state.enqueuePendingUserQuestion('private', question('private'))
    expect(await respondToSessionClarification('private', { clarificationId: pendingClarificationKey('private', 'provider-same-id'), status: 'skipped' })).toBe('superseded')
    state.enqueuePendingUserQuestion('child', question('child'))
    useWorkbenchStore.setState({ sessions: useWorkbenchStore.getState().sessions.filter(session => session.id !== 'parent') })
    expect(await respondToSessionClarification('child', { clarificationId: pendingClarificationKey('child', 'provider-same-id'), status: 'skipped' })).toBe('superseded')
    expect(respondClarificationRequest).not.toHaveBeenCalled()
  })

  it('builds transcripts without tool bodies or images and delivers them only to the target side composer', async () => {
    expect(createMainSessionTranscript(t).build({ sessionId: 'main', complete: true })).toBeNull()
    const transcript = createMainSessionTranscript(t)
    transcript.addOlderMessages([
      ask('u-1', '把 a.ts 读一下'),
      reply('a-1', '读完了。', {
        toolCalls: [{ id: 'c1', name: 'file_read', arguments: { path: 'a.ts' }, status: 'completed', result: 'SECRET_FILE_BODY_SHOULD_NOT_TRAVEL' }],
        images: [{ type: 'image', mediaType: 'image/png', data: 'AAAABBBBCCCC', detail: 'auto', name: 'shot.png' }],
      }),
    ])
    const quote = transcript.build({ sessionId: 'main', complete: true })!.quote
    expect(quote).toMatchObject({ sourceRole: 'system', scope: 'message', sourceLabel: '主会话记录 · 2 条' })
    expect(quote.text).toContain('把 a.ts 读一下')
    expect(quote.text).toContain('file_read')
    expect(quote.text).not.toContain('SECRET_FILE_BODY_SHOULD_NOT_TRAVEL')
    expect(quote.text).not.toContain('AAAABBBBCCCC')

    const main: ComposerInsertion[] = [], side: ComposerInsertion[] = []
    const releases = [receiveComposerInsertions(v => main.push(v)), receiveComposerInsertions(v => side.push(v), { scope: 'side', sessionId: 'child' })]
    try {
      useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', messages: [ask('u-1', '前因'), reply('a-1', '后果')], messageHistoryBySession: { main: { hasMore: false, loading: false, oldestMessageId: 'u-1' } } })
      expect(await inheritMainSessionContext({ parentSessionId: 'main', sideSessionId: 'child', t })).toBe(2)
      expect(main).toEqual([])
      expect(side).toHaveLength(1)
      expect(side[0]).toMatchObject({ kind: 'quote', quote: { sourceRole: 'system', sourceLabel: '主会话记录 · 2 条' } })
    } finally { releases.forEach(release => release()) }
  })

  it.each([
    { messages: [], hasMore: true, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null },
    { messages: [reply('other-history', 'CHANGED_HISTORY')], hasMore: false, historyRevision: 2, firstHistorySequence: 1, lastHistorySequence: 1 },
  ])('carries a partial transcript when an older page is unavailable for the captured revision', async (page) => {
    const loadMessagePage = vi.fn(async () => page)
    vi.stubGlobal('window', { workbench: { loadMessagePage } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', messages: [ask('u-1', '可用的历史')], messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'u-1', historyRevision: 1 } } })
    const side: ComposerInsertion[] = []
    const release = receiveComposerInsertions(value => side.push(value), { scope: 'side', sessionId: 'child-partial' })
    try {
      expect(await inheritMainSessionContext({ parentSessionId: 'main', sideSessionId: 'child-partial', t })).toBe(1)
      expect(side[0]).toMatchObject({ kind: 'quote', quote: { sourceLabel: expect.stringContaining('部分'), text: expect.stringContaining('可用的历史') } })
      expect(side[0]).not.toMatchObject({ quote: { text: expect.stringContaining('CHANGED_HISTORY') } })
      expect(loadMessagePage).toHaveBeenCalledOnce()
    } finally { release() }
  })

  it('reuses in-flight foreground page loads, walks past 60 pages without mutating UI state, and honors abort', async () => {
    let complete!: (value: RendererMessagePage) => void
    const pendingPage = new Promise<RendererMessagePage>(resolve => { complete = resolve })
    const loadMessagePage = vi.fn(() => pendingPage)
    const readToolResultText = vi.fn()
    vi.stubGlobal('window', { workbench: { loadMessagePage, readToolResultText } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', loadOlderMessagesForSession: initialLoad, messages: [reply('newer', 'LATEST')], messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'newer', historyRevision: 1 } } })
    const inFlight = initialLoad('main')
    const side: ComposerInsertion[] = []
    const release = receiveComposerInsertions(value => side.push(value), { scope: 'side', sessionId: 'child-inflight' })
    try {
      const inherited = inheritMainSessionContext({ parentSessionId: 'main', sideSessionId: 'child-inflight', t })
      await vi.waitFor(() => expect(loadMessagePage).toHaveBeenCalledOnce())
      expect(side).toHaveLength(0)
      complete({ messages: [{ ...ask('older', 'EARLIER_REQUIRED_CONTEXT'), isComplete: true }], hasMore: false, historyRevision: 1, firstHistorySequence: 1, lastHistorySequence: 1 })
      expect(await inFlight).toBe('loaded')
      expect(await inherited).toBe(2)
      expect(side[0]).toMatchObject({ kind: 'quote', quote: { sourceLabel: '主会话记录 · 2 条', text: expect.stringContaining('EARLIER_REQUIRED_CONTEXT') } })
      expect(loadMessagePage).toHaveBeenCalledWith({ sessionId: 'main', beforeMessageId: 'newer', limit: RENDERER_MESSAGE_PAGE_SIZE, deferLargeToolResults: true })
      expect(readToolResultText).not.toHaveBeenCalled()
    } finally { release() }

    const size = RENDERER_MESSAGE_PAGE_SIZE
    const allMessages = Array.from({ length: size * 62 }, (_, index) => ask(`m-${index}`, index === 0 ? 'EARLIEST' : 'body'))
    for (const preloaded of [1, 2]) {
      const loaded = allMessages.slice(-size * preloaded)
      const pagedLoader = vi.fn(async (input: { beforeMessageId: string }) => {
        const end = allMessages.findIndex(message => message.id === input.beforeMessageId)
        const start = Math.max(0, end - size)
        return { messages: allMessages.slice(start, end), hasMore: start > 0, historyRevision: 1, firstHistorySequence: start + 1, lastHistorySequence: end }
      })
      vi.stubGlobal('window', { workbench: { loadMessagePage: pagedLoader } })
      const history = { hasMore: true, loading: false, oldestMessageId: loaded[0].id, historyRevision: 1 }
      useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', loadOlderMessagesForSession: initialLoad, messages: loaded, messageHistoryBySession: { main: history } })
      const collected: ComposerInsertion[] = []
      const stop = receiveComposerInsertions(value => collected.push(value), { scope: 'side', sessionId: `child-boundary-${preloaded}` })
      try {
        expect(await inheritMainSessionContext({ parentSessionId: 'main', sideSessionId: `child-boundary-${preloaded}`, t })).toBe(allMessages.length)
        if (collected[0]?.kind !== 'quote') throw new Error('Expected inherited quote')
        expect(collected[0].quote.sourceLabel).not.toContain('部分')
        expect(collected[0].quote.text).toContain('EARLIEST')
        expect(collected[0].quote.text).toContain('m-0 至 m-3967')
        expect(pagedLoader).toHaveBeenCalledTimes(62 - preloaded)
        expect(useWorkbenchStore.getState().messages).toBe(loaded)
        expect(useWorkbenchStore.getState().messageHistoryBySession.main).toBe(history)
      } finally { stop() }
    }

    let completeCancelled!: (page: RendererMessagePage) => void
    const cancelLoader = vi.fn(() => new Promise<RendererMessagePage>(resolve => { completeCancelled = resolve }))
    vi.stubGlobal('window', { workbench: { loadMessagePage: cancelLoader } })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: 'main', messages: [ask('latest', 'body')], messageHistoryBySession: { main: { hasMore: true, loading: false, oldestMessageId: 'latest' } } })
    const controller = new AbortController()
    const cancelled = inheritMainSessionContext({ parentSessionId: 'main', sideSessionId: 'cancelled-child', t, signal: controller.signal })
    await vi.waitFor(() => expect(cancelLoader).toHaveBeenCalledOnce())
    controller.abort(new Error('Cancelled'))
    completeCancelled({ messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null })
    await expect(cancelled).rejects.toThrow('Cancelled')
  })
})

describe('turn control timelines, metadata buffer, clarification deduplication, and stop binding', () => {
  it('places interruption anchors in growing tool runs, streaming text, repeated tool IDs, and empty arrivals', () => {
    const call = (id: string): ToolCall => ({ id, name: 'read_file', arguments: { path: `${id}.txt` }, status: 'running' })
    const message = (id: string, toolCalls: ToolCall[], content = ''): ChatMessage => ({ id, role: 'assistant', timestamp: 1, content, toolCalls, isComplete: false })

    const first = message('first', [call('before')])
    const anchor = captureInterruptionAnchor([first])
    const placed = placeInterruptionAnchors(buildReplyTimeline([first, message('later', [call('after')])]), [{ id: 'question', anchor }, { id: 'approval', anchor }])
    expect(placed.entries).toHaveLength(2)
    expect(placed.after.get(interruptionEntryKey(placed.entries[0].messageId, placed.entries[0].part.key))).toEqual(['question', 'approval'])
    expect(placed.after.has(interruptionEntryKey(placed.entries[1].messageId, placed.entries[1].part.key))).toBe(false)
    const second = placed.entries[1].part
    expect(second.type === 'activity-timeline' && second.items.some(item => ('toolCall' in item && item.toolCall.id === 'after') || ('toolCalls' in item && item.toolCalls.some(itemCall => itemCall.id === 'after')))).toBe(true)

    const text1 = message('text', [], 'before')
    const one = captureInterruptionAnchor([text1])
    const text2 = { ...text1, content: 'before middle' }
    const two = captureInterruptionAnchor([text2])
    const splitText = placeInterruptionAnchors(buildReplyTimeline([{ ...text2, content: 'before middle after' }]), [{ id: 'one', anchor: one }, { id: 'two', anchor: two }])
    expect(splitText.entries.map(entry => entry.part.type === 'text' && entry.part.content)).toEqual(['before', ' middle', ' after'])
    expect(splitText.after.get(interruptionEntryKey(splitText.entries[0].messageId, splitText.entries[0].part.key))).toEqual(['one'])
    expect(splitText.after.get(interruptionEntryKey(splitText.entries[1].messageId, splitText.entries[1].part.key))).toEqual(['two'])

    const repeatedA = message('first', [call('same')]), repeatedB = message('second', [call('same')])
    const repeatedPlaced = placeInterruptionAnchors(buildReplyTimeline([repeatedA, repeatedB]), [{ id: 'second-question', anchor: captureInterruptionAnchor([repeatedB]) }])
    expect(repeatedPlaced.entries).toHaveLength(1)
    expect(repeatedPlaced.after.get(interruptionEntryKey(repeatedPlaced.entries[0].messageId, repeatedPlaced.entries[0].part.key))).toEqual(['second-question'])
    expect(captureInterruptionAnchor([])).toEqual({})
    const empty = placeInterruptionAnchors([], [{ id: 'empty', anchor: { messageId: 'new' } }])
    expect(empty.after.get(interruptionEntryKey(empty.entries[0].messageId, empty.entries[0].part.key))).toEqual(['empty'])
    const continued = placeInterruptionAnchors(buildReplyTimeline([message('new', [], 'Later output')]), [{ id: 'empty', anchor: { messageId: 'new' } }])
    expect(continued.entries.map(entry => entry.part.type === 'text' && entry.part.content)).toEqual(['', 'Later output'])
    expect(continued.after.get(interruptionEntryKey(continued.entries[0].messageId, continued.entries[0].part.key))).toEqual(['empty'])
  })

  it('bounds and refreshes pending message metadata buffers with per-session and global cleanup', () => {
    const sessions = createPendingMessageMetadataBuffer()
    for (let index = 0; index < 320; index += 1) sessions.queue(`session-${index}`, { sessionIndex: index })
    expect(sessions.sizes.sessions).toBe(PENDING_MESSAGE_METADATA_SESSION_LIMIT)
    expect(sessions.take('session-0', 'message')).toBeUndefined()
    expect(sessions.take('session-319', 'message')).toEqual({ sessionIndex: 319 })

    const targets = createPendingMessageMetadataBuffer()
    for (let index = 0; index < 320; index += 1) targets.queue(`session-${index % 5}`, { targetIndex: index }, `message-${index}`)
    expect(targets.sizes.targets).toBe(PENDING_MESSAGE_METADATA_TARGET_LIMIT)
    expect(targets.take('session-0', 'message-0')).toBeUndefined()
    expect(targets.take('session-4', 'message-319')).toEqual({ targetIndex: 319 })

    const buffer = createPendingMessageMetadataBuffer()
    for (let index = 0; index < PENDING_MESSAGE_METADATA_SESSION_LIMIT; index += 1) buffer.queue(`session-${index}`, { index })
    expect(buffer.get('session-0')).toEqual({ index: 0 })
    buffer.queue('session-new', { index: 'new' })
    expect(buffer.get('session-1')).toBeUndefined()
    expect(buffer.get('session-0')).toEqual({ index: 0 })

    const targetLru = createPendingMessageMetadataBuffer()
    for (let index = 0; index < PENDING_MESSAGE_METADATA_TARGET_LIMIT; index += 1) targetLru.queue('target-session', { index }, `message-${index}`)
    expect(targetLru.get('target-session', 'message-0')).toEqual({ index: 0 })
    targetLru.queue('target-session', { index: 'new' }, 'message-new')
    expect(targetLru.get('target-session', 'message-1')).toBeUndefined()
    expect(targetLru.take('target-session', 'message-0')).toEqual({ index: 0 })

    buffer.queue('merge-session', { first: true, shared: 'first' }, 'merge-message')
    buffer.queue('merge-session', { second: true, shared: 'second' }, 'merge-message')
    buffer.queue('merge-session', { session: true, shared: 'session' })
    expect(buffer.take('merge-session', 'merge-message', { base: true, shared: 'base' })).toEqual({ base: true, first: true, second: true, session: true, shared: 'session' })
    expect(buffer.take('merge-session', 'merge-message')).toBeUndefined()

    const scoped = createPendingMessageMetadataBuffer()
    scoped.queue('session-a', { session: 'a' })
    scoped.queue('session-a', { target: 'a-1' }, 'message-1')
    scoped.queue('session-a', { target: 'a-2' }, 'message-2')
    scoped.queue('session-b', { session: 'b' })
    scoped.queue('session-b', { target: 'b-1' }, 'message-1')
    scoped.clearSession('session-a')
    expect(scoped.take('session-a', 'message-1')).toBeUndefined()
    expect(scoped.take('session-a', 'message-2')).toBeUndefined()
    expect(scoped.take('session-b', 'message-1')).toEqual({ session: 'b', target: 'b-1' })

    scoped.clear()
    expect(scoped.sizes).toEqual({ sessions: 0, targets: 0 })
  })

  it('deduplicates repeated clarification enqueues and binds conversation stop to the captured session', async () => {
    const repeated: ClarificationRequest = {
      id: 'request-1', source: 'clarify',
      questions: [{ key: 'choice', title: 'request-1', prompt: 'Choose', options: [{ id: 'yes', label: 'Yes' }], multiSelect: false, allowOther: false }],
    }
    const once = enqueuePendingClarification(createEmptyPendingClarificationQueue(), 'session-1', repeated)
    expect(enqueuePendingClarification(once, 'session-1', repeated)).toBe(once)

    const stop = vi.fn(async () => ({ ok: true as const, value: undefined }))
    let activeSessionId = 'session-a'
    const request = stopBoundConversation({ sessionId: activeSessionId, stop, onFailure: vi.fn() })
    activeSessionId = 'session-b'
    await request
    expect(activeSessionId).toBe('session-b')
    expect(stop).toHaveBeenCalledWith({ sessionId: 'session-a' })

    const onFailure = vi.fn()
    await stopBoundConversation({ sessionId: 'session-a', stop: vi.fn(async () => ({ ok: false as const, error: { code: 'cancelled' as const, message: 'changed', retryable: false } })), onFailure })
    expect(onFailure).not.toHaveBeenCalled()
    await stopBoundConversation({ sessionId: 'session-a', stop: vi.fn(async () => ({ ok: false as const, error: { code: 'unavailable' as const, message: 'host unavailable', retryable: true } })), onFailure })
    expect(onFailure).toHaveBeenCalledWith({ code: 'unavailable', message: 'host unavailable', retryable: true })
  })
})

describe('composer pure helpers and forward-compatible codecs', () => {
  it('routes queued new-conversation insertions and handles Markdown formatting, links, prediction origins, and mention ranking', () => {
    const existing = vi.fn(), draft = vi.fn()
    const release = receiveComposerInsertions(existing, { scope: 'main', sessionId: 'existing-session' })
    const generic = receiveComposerInsertions(existing)
    try {
      expect(insertComposerReference({ kind: 'text', text: '原新对话的引用' }, { scope: 'main', sessionId: null })).toBe('queued')
      expect(existing).not.toHaveBeenCalled()
      const releaseDraft = receiveComposerInsertions(draft, { scope: 'main', sessionId: null })
      try { expect(draft).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '原新对话的引用' }) } finally { releaseDraft() }
      expect(insertComposerReference({ kind: 'text', text: '当前输入器' })).toBe('delivered')
      expect(existing).toHaveBeenCalledExactlyOnceWith({ kind: 'text', text: '当前输入器' })
    } finally { release(); generic() }

    const bold = toggleComposerEmphasis('前面 😀文字 后面', { start: 3, end: 7 }, 'bold')
    expect(bold.value).toBe('前面 **😀文字** 后面')
    const both = toggleComposerEmphasis(bold.value, bold, 'italic')
    expect(both.value).toBe('前面 ***😀文字*** 后面')
    expect(toggleComposerEmphasis(toggleComposerEmphasis(both.value, both, 'italic').value, bold, 'bold').value).toBe('前面 😀文字 后面')
    expect(toggleComposerEmphasis('\\*word*', { start: 2, end: 6 }, 'italic').value).toBe('\\**word**')
    expect(toggleComposerEmphasis('\\**word**', { start: 3, end: 7 }, 'bold').value).toBe('\\****word****')
    expect(toggleComposerEmphasis('*word\\*', { start: 0, end: 7 }, 'italic').value).toBe('**word\\**')
    expect(toggleComposerEmphasis('\\\\*word*', { start: 3, end: 7 }, 'italic').value).toBe('\\\\word')

    const para = '# First\n  - Second\n\nThird\nUnselected'
    const ordered = formatComposerParagraphs(para, { start: 2, end: para.indexOf('Unselected') }, 'ordered')
    expect(ordered).toMatchObject({ value: '1. First\n  2. Second\n\n3. Third\nUnselected', start: 3 })
    expect(readComposerBlockType(ordered.value, ordered)).toBe('ordered')
    expect(formatComposerParagraphs(ordered.value, ordered, 'text').value).toBe('First\n  Second\n\nThird\nUnselected')
    expect(readComposerBlockType('# One\n- Two', { start: 0, end: 11 })).toBe('mixed')

    const linked = 'Before [a\\]b](https://example.com/a_(b) "kept title") after'
    expect(readComposerInlineLink(linked, { start: 8, end: 9 })).toMatchObject({ label: 'a]b', url: 'https://example.com/a_(b)', title: ' "kept title"' })
    const changedLink = editComposerLink(linked, { start: 8, end: 9 }, '新的文字', 'https://example.com/a (c)')
    expect(changedLink.value).toBe('Before [新的文字](https://example.com/a%20\\(c\\) "kept title") after')
    expect(editComposerLink(changedLink.value, changedLink, '新的文字', null).value).toBe('Before 新的文字 after')
    const addedLink = editComposerLink('Go to repo', { start: 6, end: 10 }, 'repo', './readme.md')
    expect(addedLink.value).toBe('Go to [repo](./readme.md)')
    expect(addedLink.value.slice(addedLink.start, addedLink.end)).toBe('repo')
    expect(readComposerInlineLink('[outside](https://example.com) text', { start: 30, end: 34 })).toBeUndefined()

    const origins = createPredictionOrigins()
    origins.update(' 先', 'typed')
    origins.insert(' 先', 2, 2, '提交')
    origins.insert(' 先提交', 4, 4, '推送')
    origins.update(' 先别提交推送', 'typed', 3)
    origins.update(' 先别提交，等验收 ', 'paste', 10)
    const text = ' 先别提交，等验收 '
    const parsed = parseInstructionPredictionSignalInput({ sessionId: 'abc', userMessage: text, origins: origins.take(text) })
    expect(parsed.origins?.map(({ source, start, end }) => [source, parsed.userMessage.slice(start, end)]))
      .toEqual([['typed', '先别'], ['prediction', '提交'], ['paste', '，等验收']])
    expect(origins.take('新消息')).toEqual([{ source: 'unknown', start: 0, end: 3 }])

    const voiceOrigins = createPredictionOrigins()
    voiceOrigins.update('请核对', 'typed')
    voiceOrigins.insert('请核对', 3, 3, '宏文智读', 'voice')
    voiceOrigins.update('请核对鸿文智读', 'typed', 4)
    voiceOrigins.update('请核对鸿文智读。', 'paste', 8)
    expect(voiceOrigins.take('请核对鸿文智读。')).toEqual([{ start: 0, end: 4, source: 'typed' }, { start: 4, end: 7, source: 'voice' }, { start: 7, end: 8, source: 'paste' }])

    const speechOrigins = createPredictionOrigins()
    speechOrigins.update('你好', 'voice')
    speechOrigins.insert('你好', 0, 1, '大伙')
    const rawSpeech = { userMessage: '大伙好', origins: speechOrigins.take('大伙好') }
    expect(parseInstructionPredictionSignalInput(rawSpeech).origins?.map(r => r.source)).toEqual(['prediction', 'voice'])
    expect(() => parseInstructionPredictionSignalInput({ ...rawSpeech, origins: rawSpeech.origins.slice(1) })).toThrow()
    expect(() => parseInstructionPredictionSignalInput({ ...rawSpeech, sessionId: '  ' })).toThrow()

    const sortedMatches = (nodes: WorkspaceFileNode[], query: string) => {
      const needle = query.normalize('NFKC').toLowerCase()
      return nodes.flatMap(node => {
        const path = node.path.replace(/\\/gu, '/'), pathKey = path.normalize('NFKC').toLowerCase()
        const name = node.name.normalize('NFKC').toLowerCase()
        if (needle && !name.includes(needle) && !pathKey.includes(needle)) return []
        const score = !needle ? (path.includes('/') ? 2 : 0) + Number(!node.isFolder)
          : name === needle ? 0 : name.startsWith(needle) ? 1 : pathKey.startsWith(needle) ? 2 : 3
        return [{ node: { ...node, path }, score }]
      }).sort((a, b) => a.score - b.score || a.node.path.length - b.node.path.length || a.node.path.localeCompare(b.node.path))
        .slice(0, 24).map(item => item.node)
    }
    const nodes: WorkspaceFileNode[] = Array.from({ length: 553 }, (_, i) => {
      const name = ['Ｆｉｌｅ', 'file', 'File-x', 'x-file', '目录', 'é', 'e\u0301'][i % 7]!
      return { name, path: (i % 3 ? `dir${i % 11}\\` : '') + name, isFolder: i % 4 === 0 }
    })
    const index = new WorkspaceMentionIndex()
    let count = 0
    for (let start = 0; start < nodes.length; start += 53) {
      count = index.append(nodes.slice(start, start + 53))
      expect(index.matches('FiLe', count)).toEqual(sortedMatches(nodes.slice(0, count), 'FiLe'))
    }
    for (const query of ['', '目录', 'file', 'dir2/', 'é', 'never-present']) {
      expect(index.matches(query, count)).toEqual(sortedMatches(nodes, query))
      expect(index.matches(query, 53)).toEqual(sortedMatches(nodes.slice(0, 53), query))
    }
  })

  it('preserves drafts, attachments, references, turn-control requests, GenUI frames, and context ledgers with unknown fields or null optionals', () => {
    const parsedReq = parseComposerDraftRequest({
      type: 'write', key: { scope: 'main', sessionId: 's1' }, expectedRevision: 1, mutationId: 'm1', assets: [],
      document: {
        version: 1, textRevision: 3,
        body: { text: 'Long unsent user draft', quotes: [], attachments: [], expandedQuotes: {}, futureBodyField: true },
        edit: null, saved: null, queueEditId: null, futureDocumentField: 'ignored',
      },
    })
    expect(parsedReq).toMatchObject({ type: 'write', document: { version: 1, textRevision: 3, body: { text: 'Long unsent user draft', quotes: [], attachments: [], expandedQuotes: {} } } })
    expect(parsedReq && parsedReq.type === 'write' ? parsedReq.document : null).not.toHaveProperty('futureDocumentField')

    expect(readChatAttachmentSource({ workspacePath: 'F:/SampleProject', relativePath: 'README.md', startLine: null, endLine: null, document: null, extraField: 'ignored' }))
      .toEqual({ workspacePath: 'F:/SampleProject', relativePath: 'README.md' })
    expect(readChatReferenceSource({ kind: 'web', url: 'https://example.com/docs', title: null, selector: null, rect: null, capturedAt: null, extraField: 123 }))
      .toEqual({ kind: 'web', url: 'https://example.com/docs' })
    expect(parseChatTurnControlRequest({ type: 'preferences', defaultMode: null, extraField: true })).toEqual({ type: 'preferences' })

    const longDraftPrompt = 'A'.repeat(12_000)
    expect(parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'ui:draft-action', mode: 'fill_prompt', promptText: longDraftPrompt, summaryText: longDraftPrompt }))
      .toMatchObject({ type: 'ui:draft-action', mode: 'fill_prompt', promptText: longDraftPrompt, summaryText: longDraftPrompt })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(parseGenUiFrameMessage({ channel: 'hbs:gen-ui', type: 'ui:set-state', uiState: circular })).toBeNull()

    const projectedLedger = projectRuntimeContextLedgerResponse({
      version: 1, detailLevel: 'tools', generatedAt: '2026-08-30T00:00:00.000Z',
      session: { id: 's1', title: 'Session', messageCount: 2 }, workspace: { path: 'D:\\workspace' },
      route: { backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5' },
      contextPolicy: { profileId: null, profileName: null, scope: 'profile', globalTokenBudget: 8000, activeSources: [], sources: [{ id: 'documents', enabled: true, priority: 1, tokenBudget: 2000, reason: null, extraSourceField: true }], updatedAt: null },
      stats: { estimatedTotalTokens: 20, contextScopeTokens: 5, promptAppendTokens: 5, promptBlockTokens: 0, documentTokens: 0, historyTokens: 10, historyMessages: 2 },
      prompt: { profileId: null, profileName: null, libraryAccessEnabled: true, resolvedPromptModuleIds: [], resolvedPromptModules: [], unresolvedPromptModuleIds: [], disabledPromptModuleIds: [], hashes: null, blocks: [], chatDispatchSystemPromptMirror: null, providerTurnSettlementProjection: null },
      documents: { manifestPath: null, pinned: [], excluded: [] },
      plan: { includedInContextScope: false, sessionPlan: null, globalPlan: null, scope: null },
      tools: {
        requestSnapshot: null, allowedTools: ['read_file'],
        compiledSurface: { schemaVersion: 'runtime-tools.v1', source: 'runtime-context-ledger', toolsSourceEnabled: true, visible: 1, executable: 1, visibleToolNames: ['read_file'], executableToolNames: ['read_file'] },
        commandSurface: null, mcpServers: [],
        capabilitySummary: { total: 1, availability: { ready: 1, unavailable: 0 }, risk: { low: 1 } },
        capabilities: [{ id: 'read_file', name: 'Read file', kind: 'builtin.tool', risk: 'low', enabled: true, mounted: true, source: 'builtin', auditState: 'ready', reason: 'ready' }],
      },
    }, { sessionId: 's1', detailLevel: 'tools' })
    expect(projectedLedger).not.toBeNull()
    const ledger = parseRuntimeContextLedgerResponse({
      ...projectedLedger!, extraEnvelopeField: 'tolerated',
      documents: { ...projectedLedger!.documents, pinned: [{ path: 'note.md', title: 'Note', excerpt: '', source: 'file', missing: null, readError: null, extraDocField: 1 }] },
    }, { sessionId: 's1', detailLevel: 'tools' })
    expect(ledger?.documents.pinned[0]).toEqual({ path: 'note.md', title: 'Note', excerpt: '', source: 'file' })
  })
})
