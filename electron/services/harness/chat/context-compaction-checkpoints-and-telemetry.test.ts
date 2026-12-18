// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { CONTEXT_COMPACTION_SUMMARY_MARKER } from '@shared/runtime/context/contextCompactionMarker'
import {
  parseContextAttachmentEdge,
  parseContextCompactionSegment,
  type ContextCompactionMessageRef,
  type ContextCompactionSegment,
} from './context-compaction'
import {
  bindContextCompactionReplacementToActiveHistory,
  createContextCompactionReplacementCheckpointForWorkingHistory,
  createContextCompactionReplacementCheckpoint,
  createContextCompactionReplacementCheckpointForActiveWorkset,
  fingerprintContextCompactionHistory,
  isExplicitContextCompactionReplacement,
  resolveContextCompactionReplacement,
  type ContextCompactionReferencedMessage,
} from './context-compaction-replacement-checkpoint'
import {
  completeContextCompactionTelemetry,
  createContextCompactionSummaryUsageAccumulator,
  failContextCompactionTelemetry,
  projectContextCompactionSummaryUsageFromProviderMetadata,
  startContextCompactionTelemetry,
} from './context-compaction-telemetry'

const projectionKey = 'projection:direct-model:v1'

function segment(input: {
  id?: string
  sessionId?: string
  trigger?: ContextCompactionSegment['trigger']
  sourceHistoryRevision?: number
  prefixEndSequence?: number
  prefixEndMessageId?: string
  prefixCount?: number
  retainedTailMessageCount?: number
  retainedMessageRefs?: ContextCompactionMessageRef[]
  unsummarizedPrefixRefs?: ContextCompactionMessageRef[]
  exactRetainedMessageRefs?: ContextCompactionMessageRef[]
  retainedMessageContentOverrides?: Array<ContextCompactionMessageRef & { content: string }>
  parentSegmentId?: string
  summaryCoverage?: ContextCompactionSegment['summaryCoverage']
} = {}): ContextCompactionSegment {
  return {
    version: 1,
    id: input.id ?? 'checkpoint-bound',
    sessionId: input.sessionId ?? 'session-bound',
    channel: 'active_compaction',
    trigger: input.trigger ?? 'auto_budget',
    scope: 'message_range',
    createdAt: '2026-08-25T00:00:00.000Z',
    createdBy: 'agent',
    sourceRefs: [],
    ...(input.summaryCoverage ? { summaryCoverage: input.summaryCoverage } : {}),
    summary: 'Stable model-generated summary',
    tokenStats: {
      sourceTokens: 4_000,
      summaryTokens: 600,
      inputTokensBefore: 6_000,
      inputTokensAfter: 1_500,
    },
    replacementCheckpoint: createContextCompactionReplacementCheckpoint({
      sourceHistoryRevision: input.sourceHistoryRevision ?? 7,
      prefixEndSequence: input.prefixEndSequence ?? 2,
      prefixEndMessageId: input.prefixEndMessageId ?? 'message-2',
      rawHistoryPrefixMessageCount: input.prefixCount ?? 2,
      retainedTailMessageCount: input.retainedTailMessageCount ?? 1,
      projectionKey,
      retainedMessageRefs: input.retainedMessageRefs,
      unsummarizedPrefixRefs: input.unsummarizedPrefixRefs,
      exactRetainedMessageRefs: input.exactRetainedMessageRefs,
      retainedMessageContentOverrides: input.retainedMessageContentOverrides,
      parentSegmentId: input.parentSegmentId,
    }),
  }
}

function referenced(
  ref: ContextCompactionMessageRef,
  message: RuntimePromptMessage,
): ContextCompactionReferencedMessage {
  return { ref, message }
}

describe('context compaction replacement checkpoint', () => {
  it('accepts only a history replacement with a recognized shape', () => {
    const checkpointSegment = segment()

    expect(checkpointSegment.version).toBe(1)
    expect(checkpointSegment.replacementCheckpoint?.kind).toBe('history-replacement')
    expect(parseContextCompactionSegment(JSON.parse(JSON.stringify(checkpointSegment))))
      .toEqual(checkpointSegment)

    const parsedUnsupported = parseContextCompactionSegment({
      ...checkpointSegment,
      replacementCheckpoint: {
        kind: 'unrecognized',
      },
    })
    expect(parsedUnsupported?.replacementCheckpoint).toBeUndefined()
  })

  it('rejects unversioned segment and attachment records after the dev reset', () => {
    const { version: _segmentVersion, ...unversionedSegment } = segment()
    expect(parseContextCompactionSegment(unversionedSegment)).toBeNull()

    expect(parseContextAttachmentEdge({
      id: 'edge-1',
      segmentId: 'checkpoint-bound',
      sessionId: 'session-bound',
      targetKind: 'session',
      targetId: 'session-bound',
      relation: 'summarizes',
      visibility: 'default',
      priority: 'normal',
    })).toBeNull()
  })

  it('fingerprints normalized history and image identity deterministically', () => {
    const first: RuntimePromptMessage[] = [{
      role: 'user',
      content: 'first\r\nline',
      images: [{
        type: 'image',
        mediaType: 'image/png',
        data: 'YQ==',
        detail: 'auto',
      }],
    }]
    const normalized: RuntimePromptMessage[] = [{
      ...first[0]!,
      content: 'first\nline',
    }]

    expect(fingerprintContextCompactionHistory(first))
      .toBe(fingerprintContextCompactionHistory(normalized))
    expect(fingerprintContextCompactionHistory(first)).toBe(
      'sha256:d8733aa16ab901cc63170b4d3ca6f7de244b7eefe6c5b497fc3c818dfe6ffc3f',
    )
    expect(fingerprintContextCompactionHistory(first)).not.toContain('YQ==')
  })

  it('canonicalizes retained stable refs and round-trips retained content overrides', () => {
    const ref3 = { messageId: 'message-3', historySequence: 3 }
    const ref9 = { messageId: 'message-9', historySequence: 9 }
    const checkpoint = createContextCompactionReplacementCheckpoint({
      sourceHistoryRevision: 9,
      prefixEndSequence: 10,
      prefixEndMessageId: 'message-10',
      rawHistoryPrefixMessageCount: 10,
      retainedTailMessageCount: 2,
      projectionKey,
      retainedMessageRefs: [ref9, ref3],
      retainedMessageContentOverrides: [{ ...ref9, content: 'boundary prefix' }],
    })

    expect(checkpoint.retainedMessageRefs).toEqual([ref3, ref9])
    expect(checkpoint.retainedMessageContentOverrides).toEqual([
      { ...ref9, content: 'boundary prefix' },
    ])
    const parsed = parseContextCompactionSegment({
      ...segment({
        sourceHistoryRevision: 9,
        prefixEndSequence: 10,
        prefixEndMessageId: 'message-10',
        prefixCount: 10,
        retainedTailMessageCount: 2,
      }),
      replacementCheckpoint: checkpoint,
    })
    expect(parsed?.replacementCheckpoint).toEqual(checkpoint)
  })

  it('rejects duplicate refs, anchor conflicts, and invalid override authority', () => {
    const ref = { messageId: 'message-1', historySequence: 1 }
    expect(() => createContextCompactionReplacementCheckpoint({
      sourceHistoryRevision: 1,
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      rawHistoryPrefixMessageCount: 2,
      retainedTailMessageCount: 0,
      projectionKey,
      retainedMessageRefs: [ref, ref],
    })).toThrow(/retained context compaction message reference/i)

    expect(() => createContextCompactionReplacementCheckpoint({
      sourceHistoryRevision: 1,
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      rawHistoryPrefixMessageCount: 2,
      retainedTailMessageCount: 0,
      projectionKey,
      retainedMessageRefs: [{ messageId: 'wrong-anchor', historySequence: 2 }],
    })).toThrow(/prefix anchor/i)

    expect(() => createContextCompactionReplacementCheckpoint({
      sourceHistoryRevision: 1,
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      rawHistoryPrefixMessageCount: 2,
      retainedTailMessageCount: 0,
      projectionKey,
      retainedMessageRefs: [ref],
      unsummarizedPrefixRefs: [ref],
      retainedMessageContentOverrides: [{ ...ref, content: 'forbidden override' }],
    })).toThrow(/cannot have content overrides/i)
  })

  it('builds a sequence-anchored checkpoint from the active workset', () => {
    const refs = [1, 2, 3, 4, 5].map((historySequence) => ({
      messageId: `message-${historySequence}`,
      historySequence,
    }))
    const checkpoint = createContextCompactionReplacementCheckpointForActiveWorkset({
      sourceHistoryRevision: 5,
      projectionKey,
      rawHistoryMessageCount: refs.length,
      activeWorksetStartIndex: 4,
      pinnedActiveMessageIndexes: [0, 2],
      retainedActiveMessageContentOverrides: [{ messageIndex: 0, content: 'truncated user' }],
      activeMessageRefs: refs,
    })

    expect(checkpoint).toMatchObject({
      kind: 'history-replacement',
      sourceHistoryRevision: 5,
      prefixEndSequence: 4,
      prefixEndMessageId: 'message-4',
      rawHistoryPrefixMessageCount: 4,
      retainedTailMessageCount: 1,
      retainedMessageRefs: [refs[0], refs[2]],
      retainedMessageContentOverrides: [{ ...refs[0], content: 'truncated user' }],
    })
  })

  it('requires a projection key and 1:1 stable refs for every working-history checkpoint', () => {
    const messages: RuntimePromptMessage[] = [
      { role: 'user', content: 'old request' },
      { role: 'assistant', content: 'old answer' },
    ]
    const refs = [
      { messageId: 'message-1', historySequence: 1 },
      { messageId: 'message-2', historySequence: 2 },
    ]

    expect(() => createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: messages,
      sourceHistoryRevision: 2,
      projectionKey: '',
      activeWorksetStartIndex: 1,
      pinnedActiveMessageIndexes: [],
      activeMessageRefs: refs,
    })).toThrow(/identity/i)
    expect(() => createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: messages,
      sourceHistoryRevision: 2,
      projectionKey,
      activeWorksetStartIndex: 1,
      pinnedActiveMessageIndexes: [],
      activeMessageRefs: refs.slice(0, 1),
    })).toThrow(/misaligned/i)
    expect(() => createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: [],
      sourceHistoryRevision: 0,
      projectionKey,
      activeWorksetStartIndex: 0,
      pinnedActiveMessageIndexes: [],
      activeMessageRefs: [],
    })).toThrow(/stable message references/i)
  })

  it('rehydrates retained messages, one stable synopsis, and the exact suffix', () => {
    const retainedRef = { messageId: 'message-1', historySequence: 1 }
    const tailRef = { messageId: 'message-3', historySequence: 3 }
    const checkpointSegment = segment({
      retainedMessageRefs: [retainedRef],
      retainedTailMessageCount: 1,
    })
    const resolved = resolveContextCompactionReplacement({
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(retainedRef, { role: 'user', content: 'retained request' })],
      tailMessages: [referenced(tailRef, { role: 'user', content: 'current request' })],
    })

    expect(resolved?.messages).toEqual([
      { role: 'user', content: 'retained request' },
      expect.objectContaining({
        role: 'user',
        content: expect.stringContaining('Stable model-generated summary'),
      }),
      { role: 'user', content: 'current request' },
    ])
    expect(resolved?.activeMessageRefs).toEqual([retainedRef, null, tailRef])
    expect(resolved?.rawHistoryMessageCount).toBe(3)
  })

  it('reapplies only checkpoint-authorized retained user content', () => {
    const retainedRef = { messageId: 'message-1', historySequence: 1 }
    const checkpointSegment = segment({
      retainedTailMessageCount: 0,
      retainedMessageRefs: [retainedRef],
      retainedMessageContentOverrides: [{ ...retainedRef, content: 'boundary prefix' }],
    })
    const resolved = resolveContextCompactionReplacement({
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(retainedRef, {
        role: 'user',
        content: 'boundary prefix plus raw remainder',
      })],
      tailMessages: [],
    })

    expect(resolved?.messages[0]).toEqual({ role: 'user', content: 'boundary prefix' })
  })

  it('requires exact proof for model-unobserved image rows', () => {
    const imageRef = { messageId: 'message-image', historySequence: 1 }
    const imageMessage: RuntimePromptMessage = {
      role: 'assistant',
      content: 'image-bearing Provider row',
      images: [{
        type: 'image',
        mediaType: 'image/webp',
        data: 'YQ==',
        detail: 'auto',
      }],
    }
    const exactSegment = segment({
      retainedMessageRefs: [imageRef],
      exactRetainedMessageRefs: [imageRef],
      retainedTailMessageCount: 0,
      summaryCoverage: {
        sourceMessageCount: 2,
        summarizedStartIndex: 0,
        summarizedEndIndexExclusive: 2,
        summarizedMessageCount: 2,
        droppedPrefixMessageCount: 0,
        exactRetainedMessageIndexes: [0],
      },
    })
    const resolve = (candidate: ContextCompactionSegment) => resolveContextCompactionReplacement({
      segment: candidate,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(imageRef, imageMessage)],
      tailMessages: [],
    })

    expect(resolve(exactSegment)?.messages[0]).toEqual(imageMessage)
    expect(resolve({
      ...exactSegment,
      replacementCheckpoint: {
        ...exactSegment.replacementCheckpoint!,
        exactRetainedMessageRefs: undefined,
      },
    })).toBeNull()
  })

  it('requires a parent reconstruction for an unsummarized source prefix', () => {
    const prefixRef = { messageId: 'message-1', historySequence: 1 }
    const checkpointSegment = segment({
      retainedMessageRefs: [prefixRef],
      unsummarizedPrefixRefs: [prefixRef],
      retainedTailMessageCount: 0,
      parentSegmentId: 'parent-checkpoint',
      summaryCoverage: {
        sourceMessageCount: 2,
        summarizedStartIndex: 1,
        summarizedEndIndexExclusive: 2,
        summarizedMessageCount: 1,
        droppedPrefixMessageCount: 1,
      },
    })
    const base = {
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(prefixRef, { role: 'assistant', content: 'exact old answer' })],
      tailMessages: [],
    }

    expect(resolveContextCompactionReplacement({
      ...base,
      sourceWorkingHistoryPrefixRefs: [prefixRef],
    })?.messages[0]).toEqual({ role: 'assistant', content: 'exact old answer' })
    expect(resolveContextCompactionReplacement(base)).toBeNull()
  })

  it('fails closed on revision, projection, retained-ref, or suffix divergence', () => {
    const retainedRef = { messageId: 'message-1', historySequence: 1 }
    const tailRef = { messageId: 'message-3', historySequence: 3 }
    const checkpointSegment = segment({ retainedMessageRefs: [retainedRef] })
    const base = {
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(retainedRef, { role: 'user' as const, content: 'retained' })],
      tailMessages: [referenced(tailRef, { role: 'user' as const, content: 'tail' })],
    }

    expect(resolveContextCompactionReplacement({ ...base, sourceHistoryRevision: 6 })).toBeNull()
    expect(resolveContextCompactionReplacement({ ...base, projectionKey: 'wrong' })).toBeNull()
    expect(resolveContextCompactionReplacement({
      ...base,
      retainedMessages: [referenced(
        { messageId: 'wrong', historySequence: 1 },
        { role: 'user', content: 'retained' },
      )],
    })).toBeNull()
    expect(resolveContextCompactionReplacement({
      ...base,
      tailMessages: [referenced(
        { messageId: 'out-of-order', historySequence: 2 },
        { role: 'user', content: 'tail' },
      )],
    })).toBeNull()
  })

  it('advances a chain from active stable refs without full-prefix hashes or indexes', () => {
    const refs = [1, 2, 3, 4].map((historySequence) => ({
      messageId: `message-${historySequence}`,
      historySequence,
    }))
    const parentSegment = segment({
      id: 'parent',
      prefixEndSequence: 2,
      prefixEndMessageId: 'message-2',
      prefixCount: 2,
      retainedTailMessageCount: 2,
      retainedMessageRefs: [refs[0]!],
    })
    const parent = resolveContextCompactionReplacement({
      segment: parentSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(refs[0]!, { role: 'user', content: 'old request' })],
      tailMessages: [
        referenced(refs[2]!, { role: 'user', content: 'new request' }),
        referenced(refs[3]!, { role: 'assistant', content: 'new answer' }),
      ],
    })!
    const next = createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: parent.messages,
      sourceHistoryRevision: 7,
      projectionKey,
      activeWorksetStartIndex: 3,
      pinnedActiveMessageIndexes: [0],
      activeMessageRefs: parent.activeMessageRefs!,
      priorReplacement: parent,
    })

    expect(next).toMatchObject({
      kind: 'history-replacement',
      prefixEndSequence: 3,
      prefixEndMessageId: 'message-3',
      rawHistoryPrefixMessageCount: 3,
      retainedTailMessageCount: 1,
      retainedMessageRefs: [refs[0]],
    })
  })

  it('rejects a chained checkpoint that could rehydrate prior exact media by stable reference', () => {
    const imageRef = { messageId: 'message-image', historySequence: 1 }
    const tailRef = { messageId: 'message-tail', historySequence: 3 }
    const priorSegment = segment({
      id: 'prior-image-checkpoint',
      retainedMessageRefs: [imageRef],
      exactRetainedMessageRefs: [imageRef],
      summaryCoverage: {
        sourceMessageCount: 2,
        summarizedStartIndex: 0,
        summarizedEndIndexExclusive: 2,
        summarizedMessageCount: 2,
        droppedPrefixMessageCount: 0,
        exactRetainedMessageIndexes: [0],
      },
    })
    const prior = resolveContextCompactionReplacement({
      segment: priorSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(imageRef, {
        role: 'user',
        content: 'old image attachment',
        images: [{
          type: 'image',
          mediaType: 'image/png',
          data: 'YQ==',
          detail: 'auto',
        }],
      })],
      tailMessages: [referenced(tailRef, { role: 'user', content: 'new request' })],
    })!

    expect(() => createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: prior.messages,
      sourceHistoryRevision: 8,
      projectionKey,
      activeWorksetStartIndex: prior.messages.length,
      pinnedActiveMessageIndexes: [0],
      activeMessageRefs: prior.activeMessageRefs!,
      priorReplacement: prior,
    })).toThrow('Prior exact-retained media cannot cross a chained checkpoint')
  })

  it('does not replay an old synopsis or long tool output across chained checkpoints', () => {
    const refs = [1, 2, 3, 4, 5].map((historySequence) => ({
      messageId: `message-${historySequence}`,
      historySequence,
    }))
    const longToolResult = `computer screenshot output ${'x'.repeat(80_000)}`
    const canonicalMessages: RuntimePromptMessage[] = [
      { role: 'user', content: 'original request' },
      {
        role: 'assistant',
        content: 'computer tool completed',
        toolCalls: [{
          id: 'computer-call',
          name: 'computer',
          arguments: { action: 'screenshot' },
          status: 'completed',
          result: longToolResult,
        }],
      },
      { role: 'user', content: 'follow-up request' },
      { role: 'assistant', content: 'follow-up answer' },
    ]
    const firstCheckpoint = createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: canonicalMessages,
      sourceHistoryRevision: 7,
      projectionKey,
      activeWorksetStartIndex: 2,
      pinnedActiveMessageIndexes: [0],
      activeMessageRefs: refs.slice(0, 4),
    })
    const firstSegment: ContextCompactionSegment = {
      ...segment({ id: 'first-tool-checkpoint' }),
      replacementCheckpoint: firstCheckpoint,
    }
    const firstReplacement = resolveContextCompactionReplacement({
      segment: firstSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(refs[0]!, { role: 'user', content: 'original request' })],
      tailMessages: [
        referenced(refs[2]!, { role: 'user', content: 'follow-up request' }),
        referenced(refs[3]!, { role: 'assistant', content: 'follow-up answer' }),
      ],
    })!
    const workingMessages: RuntimePromptMessage[] = [
      ...firstReplacement.messages,
      { role: 'user', content: 'current request' },
    ]
    const workingRefs = [...firstReplacement.activeMessageRefs!, refs[4]!]
    const nextCheckpoint = createContextCompactionReplacementCheckpointForWorkingHistory({
      rawMessages: workingMessages,
      sourceHistoryRevision: 8,
      projectionKey,
      activeWorksetStartIndex: workingMessages.length - 1,
      pinnedActiveMessageIndexes: [2],
      activeMessageRefs: workingRefs,
      priorReplacement: firstReplacement,
    })
    const secondSegment: ContextCompactionSegment = {
      ...segment({ id: 'second-tool-checkpoint', sourceHistoryRevision: 8 }),
      summary: 'Second summary without verbatim tool output.',
      replacementCheckpoint: nextCheckpoint,
    }
    const secondReplacement = resolveContextCompactionReplacement({
      segment: secondSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 8,
      projectionKey,
      retainedMessages: [referenced(refs[2]!, { role: 'user', content: 'follow-up request' })],
      tailMessages: [referenced(refs[4]!, { role: 'user', content: 'current request' })],
    })!

    const providerPayload = JSON.stringify(secondReplacement.messages)
    expect(secondReplacement.messages).toHaveLength(3)
    expect(secondReplacement.messages.filter((message) => (
      message.content.includes(CONTEXT_COMPACTION_SUMMARY_MARKER)
    ))).toHaveLength(1)
    expect(providerPayload).not.toContain(longToolResult)
    expect(providerPayload).not.toContain(firstSegment.summary)
    expect(secondReplacement.messages.some((message) => message.toolCalls?.length)).toBe(false)
  })

  it('binds an appended current-user overlay to an already resolved history', () => {
    const retainedRef = { messageId: 'message-1', historySequence: 1 }
    const tailRef = { messageId: 'message-3', historySequence: 3 }
    const currentRef = { messageId: 'message-4', historySequence: 4 }
    const resolved = resolveContextCompactionReplacement({
      segment: segment({ retainedMessageRefs: [retainedRef] }),
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      retainedMessages: [referenced(retainedRef, { role: 'user', content: 'retained' })],
      tailMessages: [referenced(tailRef, { role: 'assistant', content: 'tail' })],
    })!
    const activeMessages = [
      ...resolved.messages,
      { role: 'user' as const, content: 'current request' },
    ]
    const rebound = bindContextCompactionReplacementToActiveHistory({
      replacement: resolved,
      activeMessages,
      activeMessageRefs: [...resolved.activeMessageRefs!, currentRef],
    })

    expect(rebound?.messages).toEqual(activeMessages)
    expect(rebound?.activeMessageRefs).toEqual([...resolved.activeMessageRefs!, currentRef])
    expect(rebound?.rawHistoryMessageCount).toBe(4)
  })

  it('keeps a persisted synopsis byte-stable while later suffix messages append', () => {
    const checkpointSegment = segment({ retainedMessageRefs: [] })
    const firstTail = referenced(
      { messageId: 'message-3', historySequence: 3 },
      { role: 'user', content: 'first tail' },
    )
    const secondTail = referenced(
      { messageId: 'message-4', historySequence: 4 },
      { role: 'assistant', content: 'later append' },
    )
    const initial = resolveContextCompactionReplacement({
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 7,
      projectionKey,
      tailMessages: [firstTail],
    })
    const appended = resolveContextCompactionReplacement({
      segment: checkpointSegment,
      sessionId: 'session-bound',
      sourceHistoryRevision: 8,
      projectionKey,
      tailMessages: [firstTail, secondTail],
    })

    expect(initial?.messages[0]).toEqual(appended?.messages[0])
  })

  it('recognizes only manual checkpoints as explicit replacements', () => {
    expect(isExplicitContextCompactionReplacement(segment({ trigger: 'manual_user' }))).toBe(true)
    expect(isExplicitContextCompactionReplacement(segment({ trigger: 'manual_agent' }))).toBe(true)
    expect(isExplicitContextCompactionReplacement(segment({ trigger: 'auto_budget' }))).toBe(false)
  })
})

describe('context compaction telemetry helper', () => {
  it.each(['manual', 'proactive', 'overflow_retry', 'auto_budget'] as const)(
    'keeps one stable and bounded attempt identity for %s',
    (trigger) => {
      const attempt = startContextCompactionTelemetry(trigger, {
        createAttemptId: () => `attempt-${trigger}`,
        startedAtMs: 1_000,
      })
      const completed = completeContextCompactionTelemetry(attempt, {
        checkpointStatus: 'persisted',
        completedAtMs: 1_125,
      })
      const failed = failContextCompactionTelemetry(attempt, {
        failureReason: 'checkpoint_persistence_failed',
        checkpointStatus: 'failed',
        completedAtMs: 1_250,
      })

      expect(completed).toMatchObject({
        attemptId: `attempt-${trigger}`,
        trigger,
        outcome: 'succeeded',
        durationMs: 125,
      })
      expect(failed).toMatchObject({
        attemptId: `attempt-${trigger}`,
        trigger,
        outcome: 'failed',
        durationMs: 250,
      })
      expect(Object.isFrozen(attempt)).toBe(true)
      expect(attempt.attemptId.length).toBeLessThanOrEqual(128)
    },
  )

  it('keeps full summary input without pairing it with partial cache reads', () => {
    const usage = projectContextCompactionSummaryUsageFromProviderMetadata({
      providerUsage: {
        source: 'google', scope: 'request', rawInputTokenSemantics: 'provider_defined',
        rawOutputTokenSemantics: 'provider_defined', totalTokenSemantics: 'provider_reported',
        inputTokens: 120, cacheMeasuredInputTokens: 45, cacheReadInputTokens: 30,
      },
    })
    expect(usage).toEqual({ inputTokens: 120 })
  })

  it('projects validated Provider metadata onto the body-free summary usage contract', () => {
    const usage = projectContextCompactionSummaryUsageFromProviderMetadata({
      providerUsage: {
        source: 'openai_compatible',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 120,
        outputTokens: 8,
        cacheReadInputTokens: 30,
        reasoningTokens: 2,
        totalTokens: 128,
        requestSequence: 3,
        providerRequestId: 'summary-request-3',
        usageEventSemantics: 'final_snapshot',
        liveContextTokens: 120,
        liveContextSemantics: 'current_request_input',
        raw: { prompt: 'PRIVATE PROMPT BODY' },
      },
    })

    expect(usage).toEqual({
      inputTokens: 120,
      outputTokens: 8,
      cacheReadInputTokens: 30,
      reasoningTokens: 2,
      totalTokens: 128,
      requestSequence: 3,
      providerRequestId: 'summary-request-3',
      usageEventSemantics: 'final_snapshot',
    })
    expect(JSON.stringify(usage)).not.toContain('PRIVATE')
    expect(projectContextCompactionSummaryUsageFromProviderMetadata({
      providerUsage: { inputTokens: 100 },
    })).toBeUndefined()
  })

  it('emits succeeded and skipped outcomes with bounded numeric projections', () => {
    const attempt = startContextCompactionTelemetry('proactive', {
      createAttemptId: () => 'attempt-1',
      startedAtMs: 2_000,
    })
    const succeeded = completeContextCompactionTelemetry(attempt, {
      checkpointStatus: 'persisted',
      segmentId: 'segment-1',
      tokenStats: {
        inputTokensBefore: 20_000.9,
        inputTokensAfter: 4_000,
        sourceTokens: 16_000,
        retainedTokens: 3_200,
        summaryTokens: 800,
      },
      firstPostInputTokens: 4_250.8,
      summaryUsage: {
        inputTokens: 1_200.7,
        outputTokens: 320,
        totalTokens: 1_520,
        requestSequence: 1,
        providerRequestId: 'summary-request-1',
        usageEventSemantics: 'final_snapshot',
      },
      completedAtMs: 2_345.9,
    })
    const skipped = completeContextCompactionTelemetry(attempt, {
      outcome: 'skipped',
      checkpointStatus: 'not_attempted',
      completedAtMs: 2_400,
    })

    expect(succeeded).toEqual({
      attemptId: 'attempt-1',
      segmentId: 'segment-1',
      trigger: 'proactive',
      outcome: 'succeeded',
      checkpointStatus: 'persisted',
      tokenStats: {
        inputTokensBefore: 20_000,
        inputTokensAfter: 4_000,
        sourceTokens: 16_000,
        retainedTokens: 3_200,
        summaryTokens: 800,
      },
      durationMs: 345,
      firstPostInputTokens: 4_250,
      summaryUsage: {
        inputTokens: 1_200,
        outputTokens: 320,
        totalTokens: 1_520,
        requestSequence: 1,
        providerRequestId: 'summary-request-1',
        usageEventSemantics: 'final_snapshot',
      },
    })
    expect(skipped).toMatchObject({
      outcome: 'skipped',
      checkpointStatus: 'not_attempted',
    })
  })

  it('allows a persisted checkpoint to refine the completion trigger without mutating the attempt', () => {
    const attempt = startContextCompactionTelemetry('auto_budget', {
      createAttemptId: () => 'attempt-overflow-refinement',
      startedAtMs: 2_000,
    })

    const completed = completeContextCompactionTelemetry(attempt, {
      trigger: 'overflow_retry',
      checkpointStatus: 'persisted',
      completedAtMs: 2_100,
    })

    expect(completed.trigger).toBe('overflow_retry')
    expect(attempt.trigger).toBe('auto_budget')
  })

  it.each([
    {
      name: 'top-level bodies',
      completion: {
        prompt: 'SYSTEM PROMPT SECRET',
        summary: 'PRIVATE GENERATED SUMMARY',
        raw: { transcript: 'RAW HISTORY' },
      },
    },
    {
      name: 'token-stat bodies',
      completion: {
        tokenStats: {
          inputTokensBefore: 10,
          prompt: 'SYSTEM PROMPT SECRET',
          summary: 'PRIVATE GENERATED SUMMARY',
          raw: 'RAW HISTORY',
        },
      },
    },
    {
      name: 'summary-usage bodies',
      completion: {
        summaryUsage: {
          inputTokens: 10,
          prompt: 'SYSTEM PROMPT SECRET',
          summary: 'PRIVATE GENERATED SUMMARY',
          raw: { transcript: 'RAW HISTORY' },
          last: { inputTokens: 999 },
          cumulative: { totalTokens: 999 },
        },
      },
    },
    {
      name: 'body-shaped identifiers',
      completion: {
        segmentId: 'SYSTEM PROMPT SECRET with spaces',
        summaryUsage: {
          inputTokens: 10,
          providerRequestId: 'PRIVATE GENERATED SUMMARY with spaces',
        },
      },
    },
  ])('drops sensitive $name rather than serializing it', ({ completion }) => {
    const attempt = startContextCompactionTelemetry('manual', {
      createAttemptId: () => 'attempt-private-field-matrix',
      startedAtMs: 100,
    })
    const telemetry = completeContextCompactionTelemetry(attempt, {
      checkpointStatus: 'not_attempted',
      completedAtMs: 110,
      ...completion,
    } as never)
    const serialized = JSON.stringify(telemetry)

    expect(serialized).not.toContain('SYSTEM PROMPT SECRET')
    expect(serialized).not.toContain('PRIVATE GENERATED SUMMARY')
    expect(serialized).not.toContain('RAW HISTORY')
    expect(telemetry).not.toHaveProperty('prompt')
    expect(telemetry).not.toHaveProperty('summary')
    expect(telemetry).not.toHaveProperty('raw')
    expect(telemetry.summaryUsage ?? {}).not.toHaveProperty('raw')
    expect(telemetry.summaryUsage ?? {}).not.toHaveProperty('last')
    expect(telemetry.summaryUsage ?? {}).not.toHaveProperty('cumulative')
  })

  it('fails closed on unsafe identifiers and failure text', () => {
    const attempt = startContextCompactionTelemetry('overflow_retry', {
      createAttemptId: () => `unsafe ${'x'.repeat(256)}`,
      startedAtMs: 1_000,
    })
    const telemetry = failContextCompactionTelemetry(attempt, {
      failureReason: 'Provider failed while summarizing PRIVATE BODY',
      checkpointStatus: 'not_attempted',
      segmentId: `segment-${'x'.repeat(300)}`,
      completedAtMs: 900,
    })

    expect(attempt.attemptId).toMatch(/^[0-9a-f-]{36}$/)
    expect(telemetry.attemptId).toBe(attempt.attemptId)
    expect(telemetry.durationMs).toBe(0)
    expect(telemetry).not.toHaveProperty('segmentId')
    expect(telemetry).not.toHaveProperty('failureReason')
    expect(JSON.stringify(telemetry)).not.toContain('PRIVATE BODY')
  })

  it('replaces duplicate snapshots for one summary request', () => {
    const usage = createContextCompactionSummaryUsageAccumulator()
    usage.capture({
      inputTokens: 100,
      outputTokens: 2,
      requestSequence: 1,
      providerRequestId: 'summary-request-1',
      usageEventSemantics: 'cumulative_snapshot',
    })
    usage.capture({
      inputTokens: 100,
      outputTokens: 20,
      requestSequence: 1,
      providerRequestId: 'summary-request-1',
      usageEventSemantics: 'final_snapshot',
    })
    usage.capture({
      inputTokens: 100,
      outputTokens: 20,
      requestSequence: 1,
      providerRequestId: 'summary-request-1',
      usageEventSemantics: 'final_snapshot',
    })

    expect(usage.snapshot()).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      requestSequence: 1,
      providerRequestId: 'summary-request-1',
      usageEventSemantics: 'cumulative_snapshot',
    })
  })

  it('sums distinct summary requests without exposing one misleading identity', () => {
    const usage = createContextCompactionSummaryUsageAccumulator()
    usage.capture({
      inputTokens: 100,
      outputTokens: 20,
      requestSequence: 1,
      providerRequestId: 'summary-request-1',
      usageEventSemantics: 'final_snapshot',
    })
    usage.capture({
      inputTokens: 80,
      outputTokens: 15,
      requestSequence: 2,
      providerRequestId: 'summary-request-2',
      usageEventSemantics: 'final_snapshot',
    })

    expect(usage.snapshot()).toEqual({
      inputTokens: 180,
      outputTokens: 35,
      usageEventSemantics: 'cumulative_snapshot',
    })
  })

  it('preserves large safe-integer summary usage without an arbitrary token cap', () => {
    const usage = createContextCompactionSummaryUsageAccumulator()
    usage.capture({ inputTokens: 1_000_000_000_000 })
    usage.capture({ inputTokens: 1_000_000_000_000 })

    expect(usage.snapshot()).toMatchObject({ inputTokens: 2_000_000_000_000 })
  })

  it('adds deltas for the same summary request', () => {
    const usage = createContextCompactionSummaryUsageAccumulator()
    usage.capture({
      inputTokens: 30,
      outputTokens: 5,
      requestSequence: 1,
      usageEventSemantics: 'delta',
    })
    usage.capture({
      inputTokens: 10,
      outputTokens: 7,
      requestSequence: 1,
      usageEventSemantics: 'delta',
    })

    expect(usage.snapshot()).toEqual({
      inputTokens: 40,
      outputTokens: 12,
      requestSequence: 1,
      usageEventSemantics: 'cumulative_snapshot',
    })
  })

  it('drops bodies while accumulating multiple summary usage events', () => {
    const usage = createContextCompactionSummaryUsageAccumulator()
    usage.capture({
      inputTokens: 10,
      requestSequence: 1,
      usageEventSemantics: 'final_snapshot',
      prompt: 'PRIVATE PROMPT BODY',
      summary: 'PRIVATE SUMMARY BODY',
      raw: { transcript: 'PRIVATE RAW BODY' },
    })

    expect(JSON.stringify(usage.snapshot())).not.toContain('PRIVATE')
  })
})
