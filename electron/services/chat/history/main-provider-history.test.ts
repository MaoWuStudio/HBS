// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ContextCompactionSegment } from '../../harness/compaction/context-compaction'
import type { DbMessage } from '../../persistence/database/app-database'
import type { ChatContextReset } from '@shared/chat/chatContextReset'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'

const mocks = vi.hoisted(() => ({
  getMessages: vi.fn(),
  getMessagesAfterHistorySequence: vi.fn(),
  getMessagesByIds: vi.fn(),
  getMessageHistoryPosition: vi.fn(),
  getSessionHistoryRevision: vi.fn(),
  loadContextCompactionSessionSegments: vi.fn(),
  loadVerifiedForMessages: vi.fn(),
  readCoreCheckpoints: vi.fn(),
  readContextReset: vi.fn<() => ChatContextReset | null>(),
  readCoreDispatchBoundary: vi.fn<() => number | undefined>(),
}))

vi.mock('../../persistence/database/app-database', () => ({
  getDb: () => ({ transaction: (read: () => unknown) => read }),
  getMessages: mocks.getMessages,
  getMessagesAfterHistorySequence: mocks.getMessagesAfterHistorySequence,
  getMessagesByIds: mocks.getMessagesByIds,
  getMessageHistoryPosition: mocks.getMessageHistoryPosition,
  getSessionHistoryRevision: mocks.getSessionHistoryRevision,
}))

vi.mock('../../persistence/database/hbs-harness-storage', () => ({
  readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase: mocks.readCoreCheckpoints,
  readHbsHarnessCoreContextResetInDatabase: mocks.readContextReset,
  readVerifiedCoreDispatchBoundaryInDatabase: mocks.readCoreDispatchBoundary,
}))

vi.mock('../../harness/compaction/context-compaction-session-store', () => ({
  loadContextCompactionSessionSegments: mocks.loadContextCompactionSessionSegments,
}))

vi.mock('../../persistence/database/main-provider-user-content-projection', () => ({
  getMainProviderUserContentProjectionStore: () => ({
    loadVerifiedForMessages: mocks.loadVerifiedForMessages,
  }),
}))

import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import {
  clearMainProviderWorkingHistoryCache,
  loadMainProviderVisibleHistoryFromDatabase,
  loadMainProviderWorkingHistoryFromDatabase,
} from './main-provider-history'
import { loadMainProviderDispatchWorkingContext } from './main-provider-working-context'

const projectionKey = 'projection:test'

function row(
  id: string,
  role: 'user' | 'assistant' | 'system',
  content: string,
  historySequence: number,
): DbMessage {
  return {
    id,
    sessionId: 'session-1',
    role,
    content,
    timestamp: historySequence,
    historySequence,
    isComplete: true,
  }
}

function checkpointSegment(input: {
  sessionId?: string
  id?: string
  createdAt?: string
  trigger?: ContextCompactionSegment['trigger']
  sourceHistoryRevision?: number
  prefixEndSequence?: number
  prefixEndMessageId?: string
  rawHistoryPrefixMessageCount?: number
  retainedTailMessageCount?: number
  retainedMessageRefs?: Array<{ messageId: string; historySequence: number }>
  unsummarizedPrefixRefs?: Array<{ messageId: string; historySequence: number }>
  parentSegmentId?: string
  summaryCoverage?: ContextCompactionSegment['summaryCoverage']
} = {}): ContextCompactionSegment {
  return {
    version: 1,
    id: input.id ?? 'checkpoint-bound',
    sessionId: input.sessionId ?? 'session-1',
    channel: 'active_compaction',
    trigger: input.trigger ?? 'auto_budget',
    scope: 'session',
    createdAt: input.createdAt ?? '2026-08-22T00:00:00.000Z',
    createdBy: 'system',
    sourceRefs: [{ kind: 'session', id: input.sessionId ?? 'session-1' }],
    ...(input.summaryCoverage ? { summaryCoverage: input.summaryCoverage } : {}),
    summary: 'Stable summary',
    replacementCheckpoint: {
      kind: 'history-replacement',
      sourceHistoryRevision: input.sourceHistoryRevision ?? 4,
      prefixEndSequence: input.prefixEndSequence ?? 2,
      prefixEndMessageId: input.prefixEndMessageId ?? 'm2',
      rawHistoryPrefixMessageCount: input.rawHistoryPrefixMessageCount ?? 2,
      retainedTailMessageCount: input.retainedTailMessageCount ?? 2,
      projectionKey,
      retainedMessageRefs: input.retainedMessageRefs
        ?? [{ messageId: 'm1', historySequence: 1 }],
      ...(input.unsummarizedPrefixRefs
        ? { unsummarizedPrefixRefs: input.unsummarizedPrefixRefs }
        : {}),
      ...(input.parentSegmentId ? { parentSegmentId: input.parentSegmentId } : {}),
    },
  }
}

describe('main Provider incremental working history', () => {
  let rows: DbMessage[]
  let revision: number

  beforeEach(() => {
    clearMainProviderWorkingHistoryCache()
    vi.clearAllMocks()
    revision = 5
    rows = [
      row('m1', 'user', 'retained user', 1),
      row('m2', 'assistant', 'summarized answer', 2),
      row('m3', 'user', 'tail user', 3),
      row('m4', 'assistant', 'tail answer', 4),
      row('m5', 'user', 'current user', 5),
    ]
    mocks.getSessionHistoryRevision.mockImplementation(() => revision)
    mocks.getMessages.mockImplementation(() => [...rows])
    mocks.getMessagesAfterHistorySequence.mockImplementation((_: string, sequence: number) => (
      rows.filter((item) => Number(item.historySequence) > sequence)
    ))
    mocks.getMessagesByIds.mockImplementation((_: string, ids: readonly string[]) => (
      rows.filter((item) => ids.includes(item.id))
    ))
    mocks.getMessageHistoryPosition.mockImplementation((_: string, messageId: string) => {
      const item = rows.find((candidate) => candidate.id === messageId)
      return item
        ? { messageId: item.id, historySequence: item.historySequence }
        : null
    })
    mocks.loadContextCompactionSessionSegments.mockReturnValue([checkpointSegment()])
    mocks.loadVerifiedForMessages.mockReturnValue(new Map())
    mocks.readCoreCheckpoints.mockReturnValue([])
    mocks.readContextReset.mockReturnValue(null)
    mocks.readCoreDispatchBoundary.mockReturnValue(undefined)
  })

  it('uses the verified checkpoint suffix only for the explicit Core preflight', () => {
    rows = rows.slice(0, -1)
    mocks.readCoreDispatchBoundary.mockReturnValue(2)
    const input = { sessionId: 'session-1', content: 'current user', userMessageId: 'm5', pendingCurrentUser: true }
    const bounded = loadMainProviderVisibleHistoryFromDatabase(input, true)
    expect(bounded.history.map(message => message.id)).toEqual(['m3', 'm4'])
    expect(bounded.fullHistoryLoaded).toBe(false)
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledExactlyOnceWith('session-1', 2, { imageRead: 'user_only' })
    expect(mocks.getMessages).not.toHaveBeenCalled()
    expect(loadMainProviderVisibleHistoryFromDatabase(input).history.map(message => message.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    mocks.readCoreDispatchBoundary.mockReturnValue(undefined)
    expect(loadMainProviderVisibleHistoryFromDatabase(input, true).fullHistoryLoaded).toBe(true)
  })

  it('verifies a retry input in the suffix without fetching archived user images', () => {
    mocks.readCoreDispatchBoundary.mockReturnValue(2)
    const input = { sessionId: 'session-1', content: 'tail user', userMessageId: 'm3',
      samplingRetry: { requestId: 'sampling', assistantMessageId: 'm4' } }
    const result = loadMainProviderVisibleHistoryFromDatabase(input, true)
    expect(result).toMatchObject({ fullHistoryLoaded: false, currentUserMessageRef: { messageId: 'm3', historySequence: 3 } })
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledExactlyOnceWith('session-1', 2, { imageRead: 'user_only' })
    expect(mocks.getMessages).not.toHaveBeenCalled()
    expect(() => loadMainProviderVisibleHistoryFromDatabase({ ...input, content: 'changed' }, true)).toThrow('does not match')
    mocks.readCoreDispatchBoundary.mockReturnValue(4)
    expect(loadMainProviderVisibleHistoryFromDatabase(input, true)).toMatchObject({ fullHistoryLoaded: false, history: [] })
    expect(mocks.getMessagesByIds).toHaveBeenCalledWith('session-1', ['m3'], { imageRead: 'user_only' })
    expect(mocks.getMessages).not.toHaveBeenCalled()
  })

  it('retains a settled user only for an explicit Main Goal continuation', () => {
    const input = { sessionId: 'session-1', content: 'tail user', userMessageId: 'm3', projectionKey,
      consumePersistedReplacement: false, allowAutomaticReplacement: false }
    expect(() => loadMainProviderWorkingHistoryFromDatabase(input)).toThrow('no longer the current user turn')
    expect(() => loadMainProviderWorkingHistoryFromDatabase({ ...input, goalContinuation: {} })).toThrow('no longer the current user turn')
    const result = loadMainProviderWorkingHistoryFromDatabase({ ...input, goalContinuation: { fromTurnId: 'settled-goal-turn' } })
    expect(result.currentUserMessageRef).toEqual({ messageId: 'm3', historySequence: 3 })
    expect(result.history.map(message => message.id)).toEqual(['m1', 'm2'])
    expect(rows.map(message => message.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    expect(() => loadMainProviderWorkingHistoryFromDatabase({ ...input, content: 'rewritten objective', goalContinuation: { fromTurnId: 'settled-goal-turn' } })).toThrow('does not match this user turn')
  })

  it('retains a settled user only for an anchored two-model orchestrator continuation', () => {
    const input = {
      sessionId: 'session-1',
      content: 'tail user',
      userMessageId: 'm3',
      projectionKey,
      consumePersistedReplacement: false,
      allowAutomaticReplacement: false,
    }
    expect(() => loadMainProviderWorkingHistoryFromDatabase({ ...input, orchestratorContinuation: {} })).toThrow('no longer the current user turn')
    const result = loadMainProviderWorkingHistoryFromDatabase({
      ...input,
      orchestratorContinuation: { fromTurnId: 'settled-planning-turn' },
    })
    expect(result.currentUserMessageRef).toEqual({ messageId: 'm3', historySequence: 3 })
    expect(result.history.map(message => message.id)).toEqual(['m1', 'm2'])
    expect(() => loadMainProviderWorkingHistoryFromDatabase({
      ...input,
      content: 'rewritten user prompt',
      orchestratorContinuation: { fromTurnId: 'settled-planning-turn' },
    })).toThrow('does not match this user turn')
  })

  it('rehydrates a checkpoint from retained IDs and its suffix without a full scan', () => {
    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.history.map((message) => message.id)).toEqual([
      'm1',
      undefined,
      'm3',
      'm4',
    ])
    expect(result.messageRefs).toEqual([
      { messageId: 'm1', historySequence: 1 },
      null,
      { messageId: 'm3', historySequence: 3 },
      { messageId: 'm4', historySequence: 4 },
    ])
    expect(result.currentUserMessageRef).toEqual({
      messageId: 'm5',
      historySequence: 5,
    })
    expect(mocks.getMessages).not.toHaveBeenCalled()
    expect(mocks.getMessagesByIds).toHaveBeenCalledWith('session-1', ['m1'], { imageRead: 'user_only' })
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledWith('session-1', 2, { imageRead: 'user_only' })
  })

  it('keeps an explicit manual checkpoint active when automatic replacement is disabled', () => {
    mocks.loadContextCompactionSessionSegments.mockReturnValue([
      checkpointSegment({ trigger: 'manual_user' }),
    ])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: false,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.replacement?.segment.trigger).toBe('manual_user')
  })

  it('uses full Host history for a forced rebuild even after manual compaction', () => {
    mocks.loadContextCompactionSessionSegments.mockReturnValue([
      checkpointSegment({ trigger: 'manual_user' }),
    ])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: false,
      consumePersistedReplacement: false,
    })

    expect(result.fullHistoryLoaded).toBe(true)
    expect(result.replacement).toBeUndefined()
    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(mocks.loadContextCompactionSessionSegments).not.toHaveBeenCalled()
    expect(mocks.getMessagesAfterHistorySequence).not.toHaveBeenCalled()
  })

  it('loads model input from the persisted reset suffix without reading earlier bodies', () => {
    mocks.readContextReset.mockReturnValue({ version: 1, requestId: 'reset-request', checkpointId: 'reset-checkpoint', boundaryMessageId: 'm2', anchorMessageId: 'm2', boundaryHistorySequence: 2, sourceMessageCount: 2, createdAt: 100 })
    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1', backendType: 'native_agent', content: 'current user', rawUserContent: 'current user', userMessageId: 'm5', projectionKey,
      allowAutomaticReplacement: false, consumePersistedReplacement: false,
    })
    expect(result.history.map((message) => message.id)).toEqual(['m3', 'm4'])
    expect(result.currentUserMessageRef).toEqual({ messageId: 'm5', historySequence: 5 })
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledWith('session-1', 2, { imageRead: 'user_only' })
    expect(mocks.getMessages).not.toHaveBeenCalled()
    expect(rows.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('preserves the complete-read fallback for a reset without a matching history anchor', () => {
    mocks.readContextReset.mockReturnValue({ version: 1, requestId: 'reset-request', checkpointId: 'reset-checkpoint', boundaryMessageId: 'earlier-rollout-anchor', anchorMessageId: 'm2', boundaryHistorySequence: 2, sourceMessageCount: 2, createdAt: 100 })
    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1', backendType: 'native_agent', content: 'current user', userMessageId: 'm5',
    })
    expect(result.history.map((message) => message.id)).toEqual(['m3', 'm4'])
    expect(mocks.getMessages).toHaveBeenCalledWith('session-1', { imageRead: 'user_only' })
    expect(mocks.getMessagesAfterHistorySequence).not.toHaveBeenCalled()
  })

  it('hydrates a persisted runtime carrier before projecting the next Provider turn', () => {
    const lineageMessageId = 'runtime-capability-execution:chat-provider-runtime-capability-chunk:draft-1'
    const providerToolCallRef = {
      schemaVersion: 1,
      authority: 'host-provider-transcript',
      protocol: 'openai-responses',
      transcriptKey: `sha256:${'a'.repeat(64)}`,
      turnSequence: 1,
      toolCallId: 'call-file-read-1',
    }
    const assistant = row('assistant-1', 'assistant', 'beforeafter', 1)
    assistant.segments = JSON.stringify([{ type: 'text', content: 'beforeafter' }])
    const carrier = row(lineageMessageId, 'system', 'Runtime capability 执行完成：file_read', 2)
    carrier.metadata = JSON.stringify({
      runtimeCapabilityExecution: {
        id: lineageMessageId,
        attachedToMessageId: assistant.id,
        orderAnchor: { segmentIndex: 0, textOffset: 6, ordinal: 0 },
        capabilityId: 'builtin:file_read',
        capabilityName: 'file_read',
        capabilityKind: 'read',
        status: 'completed',
        ok: true,
        modelVisibleResult: {
          schemaVersion: 1,
          type: 'runtime_capability_result',
          source: 'runtime_capability_execution',
          messageId: assistant.id,
          chainItemId: lineageMessageId,
          capabilityId: 'builtin:file_read',
          capabilityName: 'file_read',
          capabilityKind: 'read',
          status: 'completed',
          ok: true,
          recordedAt: 2,
          resultState: 'content',
          truncated: false,
          content: 'canonical file contents',
          contentLength: 23,
          contentKind: 'file_content',
          path: 'README.md',
        },
        providerToolCallRef,
      },
    })
    rows = [
      assistant,
      carrier,
      row('next-user', 'user', 'What did it say?', 3),
    ]
    revision = 3

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'What did it say?',
      rawUserContent: 'What did it say?',
      userMessageId: 'next-user',
    })

    expect(result.history).toHaveLength(1)
    expect(result.history[0]).toMatchObject({
      id: assistant.id,
      role: 'assistant',
      toolCalls: [{
        id: providerToolCallRef.toolCallId,
        providerToolCallRef,
      }],
      segments: [
        { type: 'text', content: 'before' },
        { type: 'tool', toolCallId: providerToolCallRef.toolCallId, providerToolCallRef },
        { type: 'text', content: 'after' },
      ],
    })
    expect(result.accountingMessages[0]?.meta?.runtimeCapabilityChain).toMatchObject({
      items: [{
        id: lineageMessageId,
        providerToolCallRef,
        modelVisibleResult: {
          messageId: assistant.id,
          chainItemId: lineageMessageId,
          content: 'canonical file contents',
        },
      }],
    })
  })

  it('does not project a rejected runtime event when no canonical carrier was promoted', () => {
    rows = [
      row('assistant-without-carrier', 'assistant', 'No accepted runtime result.', 1),
      row('next-user-after-rejection', 'user', 'Continue', 2),
    ]
    revision = 2

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'Continue',
      rawUserContent: 'Continue',
      userMessageId: 'next-user-after-rejection',
    })

    expect(result.history).toEqual([{
      id: 'assistant-without-carrier',
      role: 'assistant',
      content: 'No accepted runtime result.',
    }])
    expect(result.accountingMessages[0]?.meta?.runtimeCapabilityChain).toBeUndefined()
  })

  it('rejects a damaged checkpoint that replaces the true earliest source ref', () => {
    mocks.loadContextCompactionSessionSegments.mockReturnValue([checkpointSegment({
      id: 'damaged-source-prefix',
      prefixEndSequence: 4,
      prefixEndMessageId: 'm4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 0,
      retainedMessageRefs: [{ messageId: 'm3', historySequence: 3 }],
      unsummarizedPrefixRefs: [{ messageId: 'm3', historySequence: 3 }],
      summaryCoverage: {
        sourceMessageCount: 4,
        summarizedStartIndex: 1,
        summarizedEndIndexExclusive: 4,
        summarizedMessageCount: 3,
        droppedPrefixMessageCount: 1,
      },
    })])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(true)
    expect(result.replacement).toBeUndefined()
    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('accepts a chained source prefix only when the parent independently reconstructs it', () => {
    const parent = checkpointSegment({ id: 'parent-checkpoint' })
    const child = checkpointSegment({
      id: 'child-checkpoint',
      sourceHistoryRevision: 5,
      prefixEndSequence: 4,
      prefixEndMessageId: 'm4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 0,
      retainedMessageRefs: [
        { messageId: 'm1', historySequence: 1 },
        { messageId: 'm3', historySequence: 3 },
      ],
      unsummarizedPrefixRefs: [{ messageId: 'm1', historySequence: 1 }],
      parentSegmentId: parent.id,
      summaryCoverage: {
        sourceMessageCount: 4,
        summarizedStartIndex: 1,
        summarizedEndIndexExclusive: 4,
        summarizedMessageCount: 3,
        droppedPrefixMessageCount: 1,
      },
    })
    mocks.loadContextCompactionSessionSegments.mockReturnValue([child, parent])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.replacement?.segment.id).toBe(child.id)
  })

  it('rejects a child whose source prefix crosses the parent synopsis', () => {
    const parent = checkpointSegment({ id: 'parent-with-synopsis' })
    const child = checkpointSegment({
      id: 'child-crossing-synopsis',
      sourceHistoryRevision: 5,
      prefixEndSequence: 4,
      prefixEndMessageId: 'm4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 0,
      retainedMessageRefs: [
        { messageId: 'm1', historySequence: 1 },
        { messageId: 'm3', historySequence: 3 },
      ],
      unsummarizedPrefixRefs: [
        { messageId: 'm1', historySequence: 1 },
        { messageId: 'm3', historySequence: 3 },
      ],
      parentSegmentId: parent.id,
      summaryCoverage: {
        sourceMessageCount: 4,
        summarizedStartIndex: 2,
        summarizedEndIndexExclusive: 4,
        summarizedMessageCount: 2,
        droppedPrefixMessageCount: 2,
      },
    })
    mocks.loadContextCompactionSessionSegments.mockReturnValue([child, parent])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.replacement?.segment.id).toBe(parent.id)
  })

  it('abandons a true unsummarized-prefix dependency after parent retention pruning', () => {
    mocks.loadContextCompactionSessionSegments.mockReturnValue([checkpointSegment({
      id: 'orphaned-dependent-child',
      sourceHistoryRevision: 5,
      prefixEndSequence: 4,
      prefixEndMessageId: 'm4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 0,
      retainedMessageRefs: [
        { messageId: 'm1', historySequence: 1 },
        { messageId: 'm3', historySequence: 3 },
      ],
      unsummarizedPrefixRefs: [{ messageId: 'm1', historySequence: 1 }],
      parentSegmentId: 'pruned-parent',
      summaryCoverage: {
        sourceMessageCount: 4,
        summarizedStartIndex: 1,
        summarizedEndIndexExclusive: 4,
        summarizedMessageCount: 3,
        droppedPrefixMessageCount: 1,
      },
    })])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(true)
    expect(result.replacement).toBeUndefined()
  })

  it('fails closed to full history when checkpoint parents form a cycle', () => {
    const dependentInput = {
      sourceHistoryRevision: 5,
      prefixEndSequence: 4,
      prefixEndMessageId: 'm4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 0,
      retainedMessageRefs: [
        { messageId: 'm1', historySequence: 1 },
        { messageId: 'm3', historySequence: 3 },
      ],
      unsummarizedPrefixRefs: [{ messageId: 'm1', historySequence: 1 }],
      summaryCoverage: {
        sourceMessageCount: 4,
        summarizedStartIndex: 1,
        summarizedEndIndexExclusive: 4,
        summarizedMessageCount: 3,
        droppedPrefixMessageCount: 1,
      },
    } satisfies Parameters<typeof checkpointSegment>[0]
    mocks.loadContextCompactionSessionSegments.mockReturnValue([
      checkpointSegment({ ...dependentInput, id: 'cycle-a', parentSegmentId: 'cycle-b' }),
      checkpointSegment({ ...dependentInput, id: 'cycle-b', parentSegmentId: 'cycle-a' }),
    ])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(true)
    expect(result.replacement).toBeUndefined()
  })

  it('loads the newest complete-coverage checkpoint after retention prunes item 1 of 65', () => {
    const retained = Array.from({ length: 64 }, (_, offset) => {
      const index = offset + 2
      return checkpointSegment({
        id: `segment-${String(index).padStart(2, '0')}`,
        createdAt: new Date(Date.UTC(2026, 7, 22) + index).toISOString(),
        parentSegmentId: `segment-${String(index - 1).padStart(2, '0')}`,
      })
    })
    mocks.loadContextCompactionSessionSegments.mockReturnValue(retained)

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.replacement?.segment.id).toBe('segment-65')
  })

  it('uses the checkpoint for a continuation in its suffix and excludes later rows', () => {
    mocks.loadContextCompactionSessionSegments.mockReturnValue([
      checkpointSegment({ retainedTailMessageCount: 1 }),
    ])

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: '',
      continuation: { messageId: 'm3' },
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.history.map((message) => message.id)).toEqual(['m1', undefined, 'm3'])
    expect(result.history.some((message) => message.id === 'm4')).toBe(false)
  })

  it('falls back to full history when a continuation target is inside the summarized prefix', () => {
    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: '',
      continuation: { messageId: 'm2' },
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(true)
    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2'])
    expect(mocks.getMessages).toHaveBeenCalledTimes(1)
  })

  it('keys the cache by revision and reloads the suffix after an append-only change', () => {
    const input = {
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    } as const

    const first = loadMainProviderWorkingHistoryFromDatabase(input)
    const cached = loadMainProviderWorkingHistoryFromDatabase(input)
    expect(cached).toBe(first)
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(1)

    revision = 6
    rows = rows.map((item) => item.id === 'm4'
      ? { ...item, content: 'updated exact tail' }
      : item)
    const refreshed = loadMainProviderWorkingHistoryFromDatabase(input)
    expect(refreshed).not.toBe(first)
    expect(refreshed.history.find((message) => message.id === 'm4')?.content)
      .toBe('updated exact tail')
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a cached incarnation after deleting and recreating the same session id', () => {
    const input = {
      sessionId: 'session-1',
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    } as const

    const first = loadMainProviderWorkingHistoryFromDatabase(input)
    // Persistence revokes this generation before deleting the session. The
    // recreated row may legitimately restart at the same history revision.
    revokeMainSessionRuntimeAuthority('session-1', 'session_deleted')
    rows = rows.map((item) => item.id === 'm4'
      ? { ...item, content: 'tail from recreated session' }
      : item)

    const recreated = loadMainProviderWorkingHistoryFromDatabase(input)

    expect(recreated).not.toBe(first)
    expect(recreated.history.find((message) => message.id === 'm4')?.content)
      .toBe('tail from recreated session')
    expect(recreated.historyRevision).toBe(first.historyRevision)
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(2)
  })

  it('retries an incremental read when its revision changes mid-snapshot', () => {
    mocks.getSessionHistoryRevision
      .mockReturnValueOnce(5)
      .mockReturnValueOnce(6)
      .mockReturnValue(6)

    const result = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(result.fullHistoryLoaded).toBe(false)
    expect(result.historyRevision).toBe(6)
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(2)
  })

  it('retries a full-history read rather than pairing rows with a newer revision', () => {
    mocks.getSessionHistoryRevision
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(2)
      .mockReturnValue(2)

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.historyRevision).toBe(2)
    expect(mocks.getMessages).toHaveBeenCalledTimes(2)
  })

  it('bounds cached working histories across sessions with least-recently-used eviction', () => {
    mocks.loadContextCompactionSessionSegments.mockImplementation((sessionId: string) => [
      checkpointSegment({ sessionId }),
    ])
    const inputForSession = (sessionId: string) => ({
      sessionId,
      backendType: 'native_agent',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    } as const)

    const first = loadMainProviderWorkingHistoryFromDatabase(inputForSession('session-1'))
    for (let index = 2; index <= 9; index += 1) {
      loadMainProviderWorkingHistoryFromDatabase(inputForSession(`session-${index}`))
    }
    const newest = loadMainProviderWorkingHistoryFromDatabase(inputForSession('session-9'))
    const newestCached = loadMainProviderWorkingHistoryFromDatabase(inputForSession('session-9'))
    const reloadedFirst = loadMainProviderWorkingHistoryFromDatabase(inputForSession('session-1'))

    expect(newestCached).toBe(newest)
    expect(reloadedFirst).not.toBe(first)
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(10)
  })

  it('keeps Core tool-result rows out of the legacy Provider projection', () => {
    rows = [
      ...rows.slice(0, 4),
      {
        id: 'tool-result-1',
        sessionId: 'session-1',
        role: 'tool',
        content: 'Main-only tool result',
        timestamp: 5,
        historySequence: 5,
        isComplete: true,
      },
      { ...rows[4]!, timestamp: 6, historySequence: 6 },
    ]

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.history.map((message) => message.id))
      .toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(mocks.loadVerifiedForMessages.mock.calls.flat(2))
      .not.toContainEqual(expect.objectContaining({ id: 'tool-result-1' }))
  })

  it('rejects a forged external-agent userMessageId instead of guessing by matching content', () => {
    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'forged-current-user-id',
    })).toThrow(/durable current user message.*missing or ambiguous/i)
  })

  it('keeps an equal-content durable predecessor when the admitted current user is pending', () => {
    rows = [
      row('m1', 'user', 'older user', 1),
      row('m2', 'assistant', 'older answer', 2),
      row('m3', 'user', 'repeat request', 3),
    ]
    revision = 3

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'repeat request',
      rawUserContent: 'repeat request',
      userMessageId: 'pending-user',
      pendingCurrentUser: true,
    })

    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2', 'm3'])
    expect(result.messageRefs).toEqual([
      { messageId: 'm1', historySequence: 1 },
      { messageId: 'm2', historySequence: 2 },
      { messageId: 'm3', historySequence: 3 },
    ])
    expect(result.currentUserMessageRef).toBeUndefined()
  })

  it('does not reuse a durable current-user ref for the pending working-history view', () => {
    const durable = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      projectionKey,
      allowAutomaticReplacement: true,
    })
    expect(durable.currentUserMessageRef).toEqual({ messageId: 'm5', historySequence: 5 })

    rows = rows.filter((candidate) => candidate.id !== 'm5')
    const pending = loadMainProviderWorkingHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
      pendingCurrentUser: true,
      projectionKey,
      allowAutomaticReplacement: true,
    })

    expect(pending).not.toBe(durable)
    expect(pending.currentUserMessageRef).toBeUndefined()
    expect(mocks.getMessagesAfterHistorySequence).toHaveBeenCalledTimes(2)
  })

  it('rejects an expired external-agent userMessageId when a newer durable user turn exists', () => {
    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'tail user',
      rawUserContent: 'tail user',
      userMessageId: 'm3',
    })).toThrow(/durable current user message.*no longer the current user turn/i)
  })

  it('rejects an external-agent userMessageId bound to the wrong role or content', () => {
    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'tail answer',
      rawUserContent: 'tail answer',
      userMessageId: 'm4',
    })).toThrow(/durable current user message.*does not match this user turn/i)

    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'forged replacement content',
      rawUserContent: 'forged replacement content',
      userMessageId: 'm5',
    })).toThrow(/durable current user message.*does not match this user turn/i)
  })

  it('rejects an incomplete durable current user before external-agent dispatch', () => {
    rows[4] = { ...rows[4]!, isComplete: false }

    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })).toThrow(/durable current user message.*does not match this user turn/i)
  })

  it('ignores renderer modelContent without a verified Main projection', () => {
    rows[0] = {
      ...rows[0]!,
      content: 'raw user text',
      metadata: JSON.stringify({
        modelContent: 'renderer bytes are not Provider authority',
        rendererNote: 'kept as ordinary metadata',
      }),
    }

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.history[0]?.content).toBe('raw user text')
    expect(result.accountingMessages[0]?.meta).toEqual({
      rendererNote: 'kept as ordinary metadata',
    })
  })

  it('replays byte-exact Provider content only from a verified Main projection', () => {
    rows[0] = {
      ...rows[0]!,
      metadata: JSON.stringify({ modelContent: 'legacy renderer content must lose to sidecar' }),
    }
    mocks.loadVerifiedForMessages.mockReturnValue(new Map([['m1', {
      schemaVersion: 1,
      projectionKey: 'main-provider-user-content-v1:sha256',
      sessionId: 'session-1',
      messageId: 'm1',
      historySequence: 1,
      persistedContentHash: `sha256:${'a'.repeat(64)}`,
      summarySafeContent: 'retained user',
      summarySafeContentHash: `sha256:${'b'.repeat(64)}`,
      providerContent: 'retained user\n<runtime_context_hydration>host exact</runtime_context_hydration>',
      providerContentHash: `sha256:${'c'.repeat(64)}`,
      createdAt: 1,
      updatedAt: 1,
    }]]))

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.history[0]?.content).toContain('host exact')
    expect(result.history[0]?.content).not.toContain('legacy renderer content')
    expect(result.accountingMessages[0]?.meta?.modelContent).toBeUndefined()
  })

  it('restores validated history images and returns the current user images separately', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const attachment = JSON.stringify([{
      type: 'image',
      name: 'pixel.png',
      mimeType: 'image/png',
      content: png,
    }])
    rows[0] = { ...rows[0]!, content: '', attachments: attachment }
    rows[4] = { ...rows[4]!, content: '', attachments: attachment }

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: '',
      rawUserContent: '',
      userMessageId: 'm5',
    })

    expect(result.history[0]).toMatchObject({
      id: 'm1',
      role: 'user',
      content: '',
      images: [expect.objectContaining({
        type: 'image',
        mediaType: 'image/png',
        data: png,
        width: 1,
        height: 1,
      })],
    })
    expect(result.currentUserImages).toEqual([
      expect.objectContaining({ mediaType: 'image/png', data: png }),
    ])
  })

  it('keeps healthy historical images beyond the upload batch limit when a sibling is damaged', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const images = Array.from({ length: 9 }, (_, index) => ({
      type: 'image', name: `pixel-${index}.png`, mimeType: 'image/png', content: png,
    }))
    const attachments = JSON.stringify([images[0], { type: 'image', content: 'broken' }, ...images.slice(1)])
    rows[0] = { ...rows[0]!, attachments }
    rows[2] = { ...rows[2]!, attachments: 'private-attachment-fixture' }
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = loadMainProviderVisibleHistoryFromDatabase({ sessionId: 'session-1', content: 'new user' })
      expect(result.history[0]?.images?.map(image => image.name)).toEqual(images.map(image => image.name))
      expect(result.history[2]?.content).toBe(rows[2]!.content)
      expect(rows[0]?.attachments).toBe(attachments)
      expect(warning.mock.calls).toEqual([
        ['[ChatHistory] A retained image is unavailable:', 'm1', 'provider_prompt_image_base64_invalid'],
        ['[ChatHistory] Retained attachments are unavailable:', 'm3', 'retained_attachment_list_invalid'],
      ])
    } finally { warning.mockRestore() }
  })

  it('rejects a delayed external-agent dispatch after the durable user already has an answer', () => {
    rows.push(row('m6', 'assistant', 'already answered', 6))
    revision = 6

    expect(() => loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })).toThrow(/durable current user message.*no longer the current user turn/i)
  })

  it('allows recovery while only an incomplete assistant row follows the durable user', () => {
    rows.push({ ...row('m6', 'assistant', 'partial answer', 6), isComplete: false })
    revision = 6

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      backendType: 'claude_code',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.currentUserMessageRef).toEqual({ messageId: 'm5', historySequence: 5 })
    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('cuts history at the current durable user when only a UI system row follows it', () => {
    rows.push(row('m6', 'system', 'queued workflow status', 6))
    revision = 6

    const result = loadMainProviderVisibleHistoryFromDatabase({
      sessionId: 'session-1',
      content: 'current user',
      rawUserContent: 'current user',
      userMessageId: 'm5',
    })

    expect(result.history.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(result.currentUserMessageRef).toEqual({ messageId: 'm5', historySequence: 5 })
  })

  it('assembles a pending admitted user, clones images, preserves durable-user contract, and rejects diverged pending identity', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const pendingImage: RuntimePromptImage = { type: 'image', mediaType: 'image/png', data: png, detail: 'auto', name: 'pending.png' }
    const pending = loadMainProviderDispatchWorkingContext({
      params: { sessionId: 'session-1', content: 'current user', rawUserContent: 'current user', userMessageId: 'pending-user' } as DispatchChatParams,
      projectionKey,
      allowAutomaticReplacement: true,
      consumePersistedReplacement: true,
      pendingCurrentUser: { messageId: 'pending-user', images: [pendingImage] },
    })
    expect(pending.providerHistory.currentUserMessageRef).toBeUndefined()
    expect(pending.currentUserImages).toEqual([pendingImage])
    expect(pending.currentUserImages[0]).not.toBe(pendingImage)

    rows[4] = { ...rows[4]!, content: 'current user', attachments: JSON.stringify([{ type: 'image', name: 'durable.png', mimeType: 'image/png', content: png }]) }
    const durable = loadMainProviderDispatchWorkingContext({
      params: { sessionId: 'session-1', content: 'current user', rawUserContent: 'current user', userMessageId: 'm5' } as DispatchChatParams,
      allowAutomaticReplacement: true,
      consumePersistedReplacement: true,
    })
    expect(durable.providerHistory.currentUserMessageRef).toEqual({ messageId: 'm5', historySequence: 5 })
    expect(durable.currentUserImages).toEqual([expect.objectContaining({ mediaType: 'image/png', data: png })])

    expect(() => loadMainProviderDispatchWorkingContext({
      params: { sessionId: 'session-1', content: 'current user', rawUserContent: 'current user', userMessageId: 'request-user' } as DispatchChatParams,
      allowAutomaticReplacement: true,
      consumePersistedReplacement: true,
      pendingCurrentUser: { messageId: 'different-user', images: [] },
    })).toThrow(/pending current user.*does not match request user/i)
  })
})
