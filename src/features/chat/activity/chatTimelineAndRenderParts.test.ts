// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { DELIVER_ARTIFACT_TOOL_NAME } from '@shared/chat/chatArtifactDelivery'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { collectTurnArtifactDeliveries } from '../attachments/artifactDeliveryPresentation'
import { buildChatRenderParts, classifyCompactionPresentation } from './chatRenderParts'
import {
  buildReplyTimeline,
  collectActivitySources,
  createArtifactPlacementProjector,
  createReplyMemberProjector,
  createReplyTimelineProjector,
  groupChatMessagesForDisplay,
  placeArtifactDeliveries,
  splitCompactionFolds,
  type ReplyTimelineEntry,
} from './chatReplyTimeline'
import { readProviderIncompletePresentation } from './providerActivityPresentation'
import { findUniqueProviderToolCallLocation } from './providerToolCallIdentityIndex'

describe('chat render parts and provider incomplete presentation', () => {
  it('renders persistence vs request incomplete results without duplicating bridge errors or contaminating later turns', () => {
    const failed: ChatMessage = {
      id: 'failed-finalization', role: 'assistant', content: 'Retained answer', timestamp: 1, isComplete: true,
      meta: { turnError: { source: 'bridge', code: 'terminal_assistant_metadata_failed', message: 'metadata unavailable', occurredAt: 1 } },
    }
    const parts = buildChatRenderParts(failed)
    expect(parts.filter((part) => part.type === 'provider-incomplete')).toEqual([expect.objectContaining({ incomplete: expect.objectContaining({ kind: 'persistence' }) })])
    expect(parts.some((part) => part.type === 'turn-error')).toBe(false)
    expect(parts.some((part) => part.type === 'text' && part.content === 'Retained answer')).toBe(true)
    expect(buildChatRenderParts({ ...failed, id: 'next-answer', meta: {} }).some((part) => part.type === 'provider-incomplete' || part.type === 'turn-error')).toBe(false)

    const incompleteWithRetryError: ChatMessage = {
      id: 'incomplete-answer', role: 'assistant', content: '', timestamp: 1, isComplete: true,
      meta: {
        turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_429] Resource exhausted', retryable: true },
        retryCheckpointId: 'cp-1',
        turnError: { source: 'bridge', code: 'chat_session_dispatch_in_progress', message: 'A provider dispatch is already active for this session.', occurredAt: 2 },
        continuation: { status: 'failed', completedAt: 2, errorCode: 'chat_session_dispatch_in_progress', errorMessage: 'A provider dispatch is already active for this session.' },
      },
    }
    const retryParts = buildChatRenderParts(incompleteWithRetryError)
    expect(retryParts.filter((part) => part.type === 'provider-incomplete')).toEqual([
      expect.objectContaining({ incomplete: expect.objectContaining({ kind: 'request', retryError: 'A provider dispatch is already active for this session.' }) }),
    ])
    expect(retryParts.some((part) => part.type === 'turn-error')).toBe(false)

    const unavailableParts = buildChatRenderParts({
      ...incompleteWithRetryError,
      id: 'incomplete-answer-unavailable',
      meta: {
        ...incompleteWithRetryError.meta,
        continuation: { status: 'failed', completedAt: 3, errorCode: 'chat_continuation_unavailable', errorMessage: 'This response is no longer the current interrupted turn.' },
      },
    })
    expect(unavailableParts.filter((part) => part.type === 'provider-incomplete')).toEqual([
      expect.objectContaining({ incomplete: expect.objectContaining({ continuationUnavailable: true, retryError: 'This response is no longer the current interrupted turn.' }) }),
    ])
    expect(unavailableParts.some((part) => part.type === 'turn-error')).toBe(false)
  })

  it('classifies local persistence, disconnected requests, partial search, and non-assistant turns accurately', () => {
    const message = (meta: ChatMessage['meta'] = {}): ChatMessage => ({
      id: 'answer', role: 'assistant', content: 'Available answer', timestamp: 1, isComplete: true, meta,
    })
    const interrupted = { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true }

    expect(readProviderIncompletePresentation(message({
      turnError: { source: 'bridge', code: 'terminal_assistant_metadata_failed', message: 'metadata resolver failed', occurredAt: 1 },
      retryCheckpointId: 'checkpoint',
    }))).toEqual({ messageId: 'answer', kind: 'persistence', reason: 'terminal_assistant_metadata_failed', message: 'metadata resolver failed' })

    const old = message({ turnOutcome: { ...interrupted, message: 'terminal assistant metadata exceeds 65536 durable characters.' }, retryCheckpointId: 'old-checkpoint' })
    const before = JSON.stringify(old)
    expect(readProviderIncompletePresentation(old)).toMatchObject({ kind: 'persistence' })
    expect(readProviderIncompletePresentation(old)).not.toHaveProperty('retryCheckpointId')
    expect(JSON.stringify(old)).toBe(before)
    expect(readProviderIncompletePresentation(message())).toBeUndefined()

    expect(readProviderIncompletePresentation(message({ turnOutcome: interrupted, retryCheckpointId: 'checkpoint' })))
      .toMatchObject({ kind: 'request', retryCheckpointId: 'checkpoint' })
    expect(readProviderIncompletePresentation(message({ turnOutcome: { ...interrupted, retryable: false }, retryCheckpointId: 'stale' })))
      .not.toHaveProperty('retryCheckpointId')

    const partial = message({ providerActivities: [{ schemaVersion: 1, id: 'search', tool: 'web_search', provider: 'test', protocol: 'native', declared: true, status: 'incomplete' }] })
    expect(readProviderIncompletePresentation(partial)).toBeUndefined()
    expect(readProviderIncompletePresentation({
      ...partial,
      meta: { ...partial.meta, turnOutcome: { status: 'incomplete', reason: 'provider_activity_incomplete', retryable: true } },
    })).toMatchObject({ kind: 'search' })

    expect(readProviderIncompletePresentation(message({
      turnOutcome: { ...interrupted, message: 'Provider said: terminal assistant metadata exceeds 65536 durable characters.' },
    }))).toMatchObject({ kind: 'request' })
    expect(readProviderIncompletePresentation({ ...message({ turnOutcome: interrupted }), role: 'user' })).toBeUndefined()
  })

  it('enforces scoped Provider tool identity and rejects ambiguous, malformed, or conflicting references', () => {
    const reference = (turnSequence: number) => createProviderToolCallReference({
      protocol: 'anthropic-messages',
      transcriptKey: `sha256:${'e'.repeat(64)}`,
      turnSequence,
      toolCallId: 'reused',
    })
    const first = reference(1)
    const second = reference(2)
    const makeCall = (name: string, providerToolCallRef?: typeof first) => ({
      id: 'reused', name, arguments: {}, status: 'completed' as const, ...(providerToolCallRef ? { providerToolCallRef } : {}),
    })
    const scopedMessage: ChatMessage = {
      id: 'assistant-scoped', role: 'assistant', content: 'Between.', timestamp: 1, isComplete: true,
      toolCalls: [makeCall('file_read', first), makeCall('file_write', second)],
      segments: [
        { type: 'tool', toolCallId: 'reused', providerToolCallRef: first },
        { type: 'text', content: 'Between.' },
        { type: 'tool', toolCallId: 'reused', providerToolCallRef: second },
      ],
    }
    const scopedToolCalls = buildChatRenderParts(scopedMessage).flatMap((part) => (part.type === 'tool-call' ? [part.toolCall] : []))
    expect(scopedToolCalls.map((toolCall) => toolCall.providerToolCallRef)).toEqual([first, second])

    const ambiguousMessage: ChatMessage = {
      id: 'assistant-ambiguous', role: 'assistant', content: 'Fallback.', timestamp: 2, isComplete: true,
      toolCalls: [makeCall('file_read'), makeCall('file_write')],
      segments: [{ type: 'tool', toolCallId: 'reused' }],
    }
    expect(buildChatRenderParts(ambiguousMessage).some((part) => part.type === 'tool-call' || part.type === 'tool-group')).toBe(false)
    expect(buildChatRenderParts({ ...ambiguousMessage, id: 'assistant-ambiguous-legacy', segments: undefined }).some((part) => part.type === 'tool-call' || part.type === 'tool-group')).toBe(false)

    const validRef = createProviderToolCallReference({ protocol: 'anthropic-messages', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 1, toolCallId: 'call-1' })
    const validCall = { id: 'call-1', name: 'file_read', arguments: {}, status: 'completed' as const, providerToolCallRef: validRef }
    expect(buildChatRenderParts({
      id: 'malformed-call', role: 'assistant', content: '', timestamp: 1,
      toolCalls: [{ ...validCall, providerToolCallRef: { malformed: true } as never }],
    }).some((part) => part.type === 'tool-call' || part.type === 'tool-group')).toBe(false)
    expect(buildChatRenderParts({
      id: 'malformed-segment', role: 'assistant', content: '', timestamp: 2,
      toolCalls: [validCall], segments: [{ type: 'tool', toolCallId: 'call-1', providerToolCallRef: undefined }],
    }).some((part) => part.type === 'tool-call' || part.type === 'tool-group')).toBe(false)

    const conflicts = [
      createProviderToolCallReference({ protocol: 'openai-compatible', transcriptKey: validRef.transcriptKey, turnSequence: validRef.turnSequence, toolCallId: validRef.toolCallId }),
      createProviderToolCallReference({ protocol: validRef.protocol, transcriptKey: `sha256:${'c'.repeat(64)}`, turnSequence: validRef.turnSequence, toolCallId: validRef.toolCallId }),
    ]
    for (const providerToolCallRef of conflicts) {
      expect(buildChatRenderParts({
        id: `conflict-${providerToolCallRef.protocol}-${providerToolCallRef.transcriptKey}`,
        role: 'assistant', content: '', timestamp: 3,
        toolCalls: [validCall], segments: [{ type: 'tool', toolCallId: 'call-1', providerToolCallRef }],
      }).some((part) => part.type === 'tool-call' || part.type === 'tool-group')).toBe(false)
    }
  })

  it('orders automatic and manual compaction folds, deduplicates by segment id, and classifies presentation', () => {
    expect(buildChatRenderParts({
      id: 'assistant-auto-compaction', role: 'assistant', content: 'Continued after compaction.', timestamp: 1, isComplete: true,
      meta: { contextCompactionFold: { segmentId: 'segment-auto', trigger: 'proactive', summary: 'Earlier context was summarized.', sourceTokens: 8_000, summaryTokens: 900 } },
    }).map((part) => part.type)).toEqual(['context-compaction-fold', 'text'])

    const manualParts = buildChatRenderParts({
      id: 'assistant-manual-compaction', role: 'assistant', content: 'Completed before the user ran /compact.', timestamp: 2, isComplete: true,
      meta: { contextCompactionFold: { segmentId: 'segment-manual', trigger: 'manual', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000, durationMs: 1_200 } },
    })
    expect(manualParts.map((part) => part.type)).toEqual(['text', 'context-compaction-fold'])
    expect(manualParts[1]).toMatchObject({ type: 'context-compaction-fold', fold: { segmentId: 'segment-manual', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000, durationMs: 1_200 } })

    const mixedParts = buildChatRenderParts({
      id: 'assistant-mixed-compaction', role: 'assistant', content: 'Continued after automatic compaction.', timestamp: 3, isComplete: true,
      segments: [
        { type: 'context-compaction', fold: { segmentId: 'segment-auto', trigger: 'proactive', summary: 'Segment-anchored automatic compaction.' } },
        { type: 'text', content: 'Continued after automatic compaction.' },
      ],
      meta: {
        contextCompactionFolds: [
          { segmentId: 'segment-auto', trigger: 'proactive', summary: 'Duplicate metadata snapshot.' },
          { segmentId: 'segment-manual', trigger: 'manual', sourceTokens: 5_000, replacementTokens: 1_000, savedTokens: 4_000 },
        ],
      },
    })
    expect(mixedParts.map((part) => part.type)).toEqual(['context-compaction-fold', 'text', 'context-compaction-fold'])
    expect(mixedParts.filter((part) => part.type === 'context-compaction-fold')).toMatchObject([
      { fold: { segmentId: 'segment-auto' } },
      { fold: { segmentId: 'segment-manual', trigger: 'manual' } },
    ])

    const fold = (trigger?: string) => ({ id: 'c0', summary: 'summary', ...(trigger ? { trigger } : {}) }) as Parameters<typeof classifyCompactionPresentation>[0]
    for (const trigger of ['manual_agent', 'auto_budget', 'overflow_retry', 'phase_boundary']) {
      expect(classifyCompactionPresentation(fold(trigger))).toBe('activity')
    }
    for (const trigger of ['manual_user', 'manual', undefined, 'session_archive', 'something_new']) {
      expect(classifyCompactionPresentation(fold(trigger))).toBe('standalone')
    }
    const segMessage = (trigger: string): ChatMessage => ({
      id: `assistant-${trigger}`, role: 'assistant', content: 'Body.', timestamp: 1, isComplete: true,
      segments: [{ type: 'context-compaction', fold: { id: 'c0', summary: 'summary', trigger } }, { type: 'text', content: 'Body.' }],
    })
    expect(buildChatRenderParts(segMessage('auto_budget')).map((part) => part.type)).toEqual(['context-compaction', 'text'])
    expect(buildChatRenderParts(segMessage('manual_user')).map((part) => part.type)).toEqual(['context-compaction-fold', 'text'])
  })

  it('renders a tool result optimization fold only when typed truncation evidence is present', () => {
    const message: ChatMessage = {
      id: 'assistant-optimized-tools', role: 'assistant', content: 'Continued after the tool call.', timestamp: 3, isComplete: true,
      meta: {
        providerToolResultOptimization: {
          version: 1, source: 'direct_api_tool_result_projection', callCount: 1,
          beforeBytes: 4_000, afterBytes: 800, beforeEstimatedTokens: 1_000, afterEstimatedTokens: 200,
          calls: [{ callId: 'call-1', toolName: 'read_file', modelTurn: 1, beforeBytes: 4_000, afterBytes: 800, beforeEstimatedTokens: 1_000, afterEstimatedTokens: 200 }],
        },
      },
    }
    expect(buildChatRenderParts(message).map((part) => part.type)).toEqual(['text', 'tool-result-optimization-fold'])
    expect(buildChatRenderParts({ ...message, id: 'assistant-without-optimization', meta: {} }).map((part) => part.type)).toEqual(['text'])
  })
})

describe('reply timeline, grouping, sources, and artifact placement', () => {
  const user = (id: string): ChatMessage => ({ id, role: 'user', content: `Question ${id}`, timestamp: 1 })
  const assistant = (id: string, overrides: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', content: '', timestamp: 2, isComplete: true, ...overrides })
  const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ id, name, arguments: args, status: 'completed', result: 'ok' })

  it('reuses settled projections across streaming text frames, detects middle edits, and respects grouping boundaries', () => {
    const project = createReplyTimelineProjector(), membersFor = createReplyMemberProjector(), place = createArtifactPlacementProjector()
    const history = Array.from({ length: 120 }, (_, i) => assistant(String(i), { toolCalls: [call('read-' + i, 'read_file', { path: String(i) })] }))
    const deliveries = [{ messageId: '99', toolCallId: 'read-99', artifacts: [] }]
    const grouped = (tail: string) => {
      const block = groupChatMessagesForDisplay([...history, assistant('tail', { content: tail, isComplete: false })])[0]!
      if (block.kind !== 'reply') throw new Error('expected a reply')
      return block.members
    }
    const before = grouped('a'), after = grouped('ab')
    const oldEntries = project(before), owners = membersFor(before).toolMembers
    const oldPlacement = place(oldEntries, deliveries)
    const newEntries = project(after)
    expect(newEntries).toEqual(buildReplyTimeline(after))
    expect(newEntries[0]).toBe(oldEntries[0])
    expect(membersFor(after).toolMembers).toBe(owners)
    expect(place(newEntries, deliveries)).toBe(oldPlacement)
    history[42] = assistant('42', { content: 'rewritten' })
    const edited = grouped('abc')
    expect(project(edited)).toEqual(buildReplyTimeline(edited))
    expect(membersFor(edited).toolMembers).not.toBe(owners)

    const blocks = groupChatMessagesForDisplay(
      [user('u0'), assistant('a0'), assistant('a1'), user('u1'), assistant('a2'), assistant('a3'), assistant('a4'), { ...user('sys'), role: 'system' }, assistant('a5')],
      (message) => message.id === 'a3',
    )
    expect(blocks.map((block) => block.kind === 'reply' ? block.members.map((member) => member.id) : `${block.kind}:${block.message.id}`)).toEqual([
      'user:u0', ['a0', 'a1'], 'user:u1', ['a2', 'a3'], ['a4'], 'system:sys', ['a5'],
    ])
  })

  it('merges cross-message activity runs, updates continued provider activities in place, and replaces superseded retries', () => {
    const activity = { id: 'request-1:search-1', tool: 'web_search', provider: 'anthropic', protocol: 'anthropic-messages', status: 'waiting_for_continuation', declared: true, query: 'same query' }
    const first = assistant('a0', { content: 'Before.', segments: [{ type: 'text', content: 'Before.' }, { type: 'provider_activity', activityId: activity.id }], meta: { providerActivities: [activity] } })
    const completed = { ...activity, status: 'completed', sources: [{ url: 'https://example.com/a', title: 'Consulted page' }] }
    const second = assistant('a1', { content: 'After.', segments: [{ type: 'provider_activity', activityId: activity.id }, { type: 'text', content: 'After.' }], meta: { providerActivities: [completed] } })
    const third = assistant('a2', { segments: [{ type: 'provider_activity', activityId: 'search-2' }, { type: 'provider_activity', activityId: 'search-3' }], meta: { providerActivities: [{ ...completed, id: 'search-2' }, { ...completed, id: 'search-3' }] } })
    const timeline = buildReplyTimeline([first, second, third])
    const project = createReplyTimelineProjector()
    for (const sequence of [[first, second], [first, second, third]]) {
      const block = groupChatMessagesForDisplay(sequence)[0]!
      if (block.kind !== 'reply') throw new Error('expected a reply')
      expect(project(block.members)).toEqual(buildReplyTimeline(sequence))
    }
    expect(timeline.map((entry) => [entry.messageId, entry.part.type])).toEqual([['a0', 'text'], ['a0', 'activity-timeline'], ['a1', 'text'], ['a2', 'activity-timeline']])
    const providerItems = timeline.flatMap((entry) => entry.part.type === 'activity-timeline' ? entry.part.items : []).filter((item) => item.type === 'provider_activity')
    expect(providerItems.map((item) => [item.activity.id, item.activity.status])).toEqual([[activity.id, 'completed'], ['search-2', 'completed'], ['search-3', 'completed']])
    expect(collectActivitySources(timeline).get(timeline[1].part.key)).toMatchObject([{ title: 'Consulted page', url: 'https://example.com/a' }])
    expect(first.meta?.providerActivities).toEqual([activity])

    const crossA = assistant('a0', { toolCalls: [call('s1', 'web_search', { query: 'GPT-6 Astra' })], segments: [{ type: 'thinking', content: 'Plan the search' }, { type: 'tool', toolCallId: 's1' }] })
    const crossB = assistant('a1', {
      content: 'Found it',
      toolCalls: [call('f1', 'web_fetch', { url: 'https://openai.com/a' }), call('f2', 'web_fetch', { url: 'https://example.com/b' })],
      segments: [{ type: 'thinking', content: 'Read the results' }, { type: 'text', content: 'Found it' }, { type: 'tool', toolCallId: 'f1' }, { type: 'tool', toolCallId: 'f2' }],
    })
    const crossTimeline = buildReplyTimeline([crossA, crossB])
    expect(crossTimeline.map((entry) => [entry.messageId, entry.part.type])).toEqual([['a0', 'activity-timeline'], ['a1', 'text'], ['a1', 'activity-timeline']])
    const [merged, prose, fetches] = crossTimeline
    if (merged.part.type !== 'activity-timeline' || fetches.part.type !== 'activity-timeline' || prose.part.type !== 'text') throw new Error('unexpected timeline shape')
    expect(merged.part.key).toBe('a0:activity-timeline-segment-thinking-0')
    expect(merged.part.items.map((item) => item.key)).toEqual(['a0:segment-thinking-0', 'a0:segment-1-tool-s1', 'a1:segment-thinking-0'])
    expect(prose.part.content).toBe('Found it')
    expect(fetches.part.items[0].type === 'tool-group' && fetches.part.items[0].toolCalls.map((toolCall) => toolCall.id)).toEqual(['f1', 'f2'])

    const partial = assistant('a0', { isComplete: false, segments: [{ type: 'thinking', content: 'Planning' }] })
    const beforeStream = buildReplyTimeline([partial])
    const continued = assistant('a1', { isComplete: false, toolCalls: [{ ...call('r1', 'read_file', { path: 'src/a.ts' }), status: 'running', result: undefined }], segments: [{ type: 'tool', toolCallId: 'r1' }], meta: { turnError: { source: 'bridge', code: 'x', message: 'boom', occurredAt: 1 } } })
    const afterStream = buildReplyTimeline([{ ...partial, isComplete: true }, continued])
    expect(afterStream[0].part.key).toBe(beforeStream[0].part.key)
    expect(afterStream.map((entry) => entry.part.type)).toEqual(['activity-timeline', 'turn-error'])

    const committedStep = assistant('a0', { toolCalls: [call('r0', 'read_file', { path: 'src/a.ts' })], segments: [{ type: 'tool', toolCallId: 'r0' }] })
    const failedFirst = assistant('a1', {
      content: 'Uncommitted draft.', segments: [{ type: 'text', content: 'Uncommitted draft.' }],
      meta: {
        contextCompactionFold: { id: 'compact-1', summary: 'Compacted earlier turns' },
        turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_403] denied', retryable: true },
      },
    })
    const failedSecond = assistant('a2', {
      meta: {
        retryOf: 'req-1',
        turnOutcome: { status: 'incomplete', reason: 'provider_activity_interrupted', message: '[google_http_403] denied again', retryable: true },
        retryCheckpointId: 'req-2',
      },
    })
    expect(buildReplyTimeline([committedStep, failedFirst, failedSecond]).map((entry) => [entry.messageId, entry.part.type])).toEqual([
      ['a0', 'activity-timeline'], ['a1', 'context-compaction-fold'], ['a2', 'provider-incomplete'],
    ])
    const succeeded = assistant('a3', { content: 'Final normal response.', segments: [{ type: 'text', content: 'Final normal response.' }], meta: { retryOf: 'req-2' } })
    expect(buildReplyTimeline([committedStep, failedFirst, failedSecond, succeeded]).map((entry) => [entry.messageId, entry.part.type])).toEqual([
      ['a0', 'activity-timeline'], ['a1', 'context-compaction-fold'], ['a3', 'text'],
    ])
  })

  it('splits compaction folds, attributes web sources, and anchors artifact deliveries without carding failures or duplicates', () => {
    const fold = (key: string): ReplyTimelineEntry => ({ messageId: 'a0', part: { type: 'context-compaction-fold', key, fold: { id: key, summary: 'kept' } } })
    const text = (key: string): ReplyTimelineEntry => ({ messageId: 'a0', part: { type: 'text', key, content: 'body' } })
    const split = splitCompactionFolds([fold('c0'), fold('c1'), text('t0'), fold('c2'), text('t1'), fold('c3')])
    expect(split.leading.map((entry) => entry.part.key)).toEqual(['c0', 'c1'])
    expect(split.inline.map((entry) => entry.part.key)).toEqual(['t0', 'c2', 't1'])
    expect(split.trailing.map((entry) => entry.part.key)).toEqual(['c3'])
    expect(splitCompactionFolds([fold('only')])).toEqual({ leading: [fold('only')], inline: [], trailing: [] })

    const searched = (url: string): string => JSON.stringify({ ok: true, toolName: 'web_search', data: { results: [{ url, title: 'Doc' }] } })
    const run = (key: string, name: string, result?: string): ReplyTimelineEntry => ({
      messageId: 'a0', part: { type: 'activity-timeline', key, items: [{ type: 'tool-call', key: `${key}-call`, toolCall: { ...call(`${key}-id`, name, {}), ...(result ? { result } : {}) } }] },
    })
    const sources = collectActivitySources([run('r0', 'web_search', searched('https://docs.example.com/page')), text('t0'), run('r1', 'read_file'), run('r2', 'web_search', searched('https://other.example.com/x')), text('t1')])
    expect([...sources.keys()]).toEqual(['r0', 'r2'])
    expect(sources.get('r0')?.map((source) => source.domain)).toEqual(['docs.example.com'])
    expect(sources.get('r2')?.map((source) => source.domain)).toEqual(['other.example.com'])
    expect(collectActivitySources([run('r0', 'read_file'), text('t0')]).size).toBe(0)

    const deliverCall = (id: string, path: string, name: string): ToolCall => ({
      id, name: DELIVER_ARTIFACT_TOOL_NAME, arguments: { path }, status: 'completed',
      result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: { id: path, kind: 'md', path, name } }),
    })
    const first = assistant('a0', { toolCalls: [call('r0', 'read_file', { path: 'src/a.ts' }), deliverCall('d0', 'F:/project/one.md', 'one.md')] })
    const second = assistant('a1', { content: 'Body.', segments: [{ type: 'text', content: 'Body.' }], toolCalls: [] })
    const third = assistant('a2', { toolCalls: [deliverCall('d1', 'F:/project/two.md', 'two.md')] })
    const deliveries = collectTurnArtifactDeliveries([first, second, third])
    expect(deliveries.map((entry) => [entry.messageId, entry.toolCallId])).toEqual([['a0', 'd0'], ['a2', 'd1']])
    const deliveryTimeline = buildReplyTimeline([first, second, third])
    const placed = placeArtifactDeliveries(deliveryTimeline, deliveries)
    expect(placed.unplaced).toEqual([])
    const keys = [...placed.byEntryKey.keys()]
    expect(deliveryTimeline.findIndex((entry) => entry.part.key === keys[0])).toBeLessThan(deliveryTimeline.findIndex((entry) => entry.part.type === 'text'))
    expect(deliveryTimeline.findIndex((entry) => entry.part.key === keys[1])).toBeGreaterThan(deliveryTimeline.findIndex((entry) => entry.part.type === 'text'))

    const orphan = { messageId: 'a0', toolCallId: 'missing', artifacts: collectTurnArtifactDeliveries([first])[0].artifacts }
    expect(placeArtifactDeliveries(buildReplyTimeline([first]), [orphan])).toEqual({ byEntryKey: new Map(), unplaced: [orphan] })

    expect(collectTurnArtifactDeliveries([assistant('a0', { toolCalls: [{ ...deliverCall('d0', 'F:/project/one.md', 'one.md'), status: 'failed' }] })])).toEqual([])
    expect(collectTurnArtifactDeliveries([assistant('a0', { toolCalls: [deliverCall('d0', 'F:/project/one.md', 'one.md'), deliverCall('d0', 'F:/project/one.md', 'one.md')] })])).toHaveLength(1)
  })
})

describe('provider tool-call identity index', () => {
  const textMessage = (id: string): ChatMessage => ({ id, role: 'assistant', content: '', timestamp: 1 })
  function toolMessage(id: string, turnSequence: number): ChatMessage {
    const providerToolCallRef = createProviderToolCallReference({
      protocol: 'openai-compatible',
      transcriptKey: `sha256:${'a'.repeat(64)}`,
      turnSequence,
      toolCallId: 'shared-call',
    })
    return {
      ...textMessage(id),
      toolCalls: [{ id: 'shared-call', name: 'read_file', arguments: {}, status: 'completed', providerToolCallRef }],
    }
  }

  it('locates a unique scoped call in a large transcript and fails closed on duplicates', () => {
    const target = toolMessage('target', 9)
    const messages = [...Array.from({ length: 40 }, (_, index) => textMessage(`filler-${index}`)), target]
    const ref = target.toolCalls?.[0]?.providerToolCallRef
    expect(findUniqueProviderToolCallLocation([{ sessionId: 'session-1', messages }], 'shared-call', ref)).toEqual({ sessionId: 'session-1', message: target })
    expect(findUniqueProviderToolCallLocation([{ sessionId: 'session-1', messages }], 'shared-call', ref)).toEqual({ sessionId: 'session-1', message: target })

    const duplicate = toolMessage('duplicate', 9)
    expect(findUniqueProviderToolCallLocation([{ sessionId: 'session-1', messages: [...messages, duplicate] }], 'shared-call', ref)).toBeNull()
  })
})
