// SPDX-License-Identifier: MPL-2.0
import {
  HARNESS_NESTED_TOOL_METADATA_KEY,
  serializeJson,
  type HarnessMessage,
  type HarnessSamplingCheckpoint,
  type JsonObject,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY } from '@shared/chat/chatUserTurnDraft'
import { normalizeProviderActivities, normalizeProviderActivity } from '@shared/providers/providerActivity'
import { projectWebSources } from '@shared/runtime/readback/webSources'
import { describe, expect, it, vi } from 'vitest'

import type { DbMessage } from './app-database'
import {
  projectHarnessCoreMessagesForRenderer,
  projectHarnessCoreTranscriptForRenderer,
} from './harness-core-message-renderer-projection'
import {
  createHbsHarnessCoreAssistantMetadata,
  createHbsHarnessCoreUserMetadata,
  HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY,
  HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY,
  readHbsHarnessCorePresentation,
} from './hbs-harness-core-presentation'
import {
  decodeHarnessMessageFromHbsDbMessage,
  encodeHarnessMessageToHbsDbMessage,
  HBS_HARNESS_CORE_MESSAGE_METADATA_KEY,
  projectHarnessMessagesForStorage,
  projectHarnessTranscriptToHbsDbMessages,
} from './hbs-harness-message-codec'
import {
  decodeStoredSamplingCheckpoints,
  encodeStoredSamplingCheckpoint,
  readStoredSamplingContext,
  readVerifiedStoredSamplingCheckpointPrefix,
} from './hbs-sampling-checkpoint-storage'
import { readPersistedUserTurnQuotes } from './session-history-rewind-state'
import { packSessionImages, SessionImageWriteBatch } from './session-image-storage'
import { projectRendererHistoryMessage } from '../renderer-message-page-read-model'
import { projectAnthropicWebCitations, projectResponsesWebCitations } from '../../providers/protocol/provider-web-citations'

const PIXEL =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const MESSAGE: HarnessMessage = {
  id: 'message-1',
  role: 'assistant',
  content: [
    { type: 'text', text: 'before ' },
    {
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: PIXEL },
      detail: 'original',
      name: 'map.png',
      width: 1,
      height: 1,
    },
    { type: 'text', text: 'between ' },
    {
      type: 'image',
      source: {
        type: 'url',
        url: 'https://example.test/second-map.webp',
        mediaType: 'image/webp',
      },
      detail: 'high',
      name: 'second-map.webp',
    },
    { type: 'text', text: 'after' },
  ],
  createdAt: 1_777_777_777_777,
  toolCalls: [{
    id: 'call-1',
    name: 'lookup_location',
    arguments: { floor: 2, options: { accessible: true }, labels: ['A', 'B'] },
    argumentsJson: '{"labels":["A","B"],"options":{"accessible":true},"floor":2}',
  }],
  metadata: {
    nested: { nullable: null, count: 3 },
    flags: [true, false],
    harnessCoreMessageV1: 'ordinary Core metadata remains nested',
  },
}

describe('HBS Harness Core message codec', () => {
  it('packs structured image and tool-owner fields byte-for-byte like the existing row codec', () => {
    const result: HarnessMessage = {
      id: 'result',
      role: 'tool',
      createdAt: MESSAGE.createdAt + 1,
      content: [
        ...MESSAGE.content,
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AB==' } },
        { type: 'image', source: { type: 'base64', mediaType: 'application/octet-stream', data: PIXEL } },
      ],
      toolResult: { callId: 'call-1', toolName: 'lookup_location', status: 'completed', isError: false },
    }
    const transcript = [MESSAGE, result]
    const original = JSON.stringify(transcript)
    const batch = new SessionImageWriteBatch()
    for (const row of projectHarnessTranscriptToHbsDbMessages('s', transcript)) {
      const expected = packSessionImages(row)
      const packed = projectHarnessMessagesForStorage('s', transcript, row.id, batch)
      expect(packed.row).toEqual(expected.row)
      expect(packed.blobs).toEqual(expected.blobs)
      expect(packed.blobs.size).toBe(1)
    }
    expect(JSON.stringify(transcript)).toBe(original)
  })

  it('retains validated subtask output and checks its stored contract on reload', () => {
    const finalOutput: NonNullable<HarnessMessage['finalOutput']> = {
      contract: {
        name: 'agent_task_output',
        toolMode: 'available',
        jsonSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
      },
      value: { count: 2 },
      canonicalJson: '{"count":2}',
    }
    const message: HarnessMessage = {
      id: 'result',
      role: 'assistant',
      createdAt: 1,
      content: [{ type: 'text', text: finalOutput.canonicalJson }],
      finalOutput,
    }
    const row = encodeHarnessMessageToHbsDbMessage('child', message)
    expect(decodeHarnessMessageFromHbsDbMessage(row)).toEqual(message)

    const envelope = JSON.parse(row.metadata!)
    envelope[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY].finalOutput.value = { count: 'invalid' }
    expect(() => decodeHarnessMessageFromHbsDbMessage({ ...row, metadata: JSON.stringify(envelope) })).toThrow()
    delete envelope[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY].finalOutput
    const legacy = decodeHarnessMessageFromHbsDbMessage({ ...row, metadata: JSON.stringify(envelope) })
    expect(legacy.content).toEqual(message.content)
    expect(legacy.finalOutput).toBeUndefined()
  })

  it('rebuilds plain text projections from the exact envelope and preserves deep/malformed tool arguments', () => {
    const plain: HarnessMessage = { id: 'text', role: 'user', createdAt: 1, content: [{ type: 'text', text: '行\n"🌿"\u0000' }] }
    const row = encodeHarnessMessageToHbsDbMessage('s', plain)
    for (const altered of [{ ...row, modelLabel: 'unexpected', attachments: '[]' }, { ...row, content: 'stale' }]) {
      const decoded = decodeHarnessMessageFromHbsDbMessage(altered)
      expect(decoded).toEqual(plain)
      expect(encodeHarnessMessageToHbsDbMessage('s', decoded)).toEqual(row)
    }
    const rich = { ...plain, role: 'assistant' as const, reasoning: 'retained' }
    expect(decodeHarnessMessageFromHbsDbMessage(encodeHarnessMessageToHbsDbMessage('s', rich))).toEqual(rich)

    const argumentsJson = '{"payload":' + '{"value":'.repeat(4_000) + '"leaf"' + '}'.repeat(4_000) + '}'
    const deepCall = { id: 'deep', name: 'accept_value', arguments: JSON.parse(argumentsJson), argumentsJson }
    const deepRow = encodeHarnessMessageToHbsDbMessage('deep-session', { id: 'deep-message', createdAt: 1, role: 'assistant', content: [], toolCalls: [deepCall] })
    expect(JSON.parse(deepRow.toolCalls!)[0].argumentsJson).toBe(argumentsJson)
    let value: unknown = decodeHarnessMessageFromHbsDbMessage(deepRow).toolCalls![0]!.arguments?.payload
    for (let index = 0; index < 4_000; index++) value = (value as { value: unknown }).value
    expect(value).toBe('leaf')

    const invalidCall = { id: 'malformed-call', name: 'read_file', arguments: null, argumentsJson: '{"path":' }
    const assistant: HarnessMessage = { id: 'invalid-assistant', role: 'assistant', createdAt: 1, content: [], toolCalls: [invalidCall] }
    const result: HarnessMessage = {
      id: 'invalid-result',
      role: 'tool',
      createdAt: 2,
      content: [{ type: 'text', text: 'Arguments are not valid JSON.' }],
      toolResult: { callId: invalidCall.id, toolName: invalidCall.name, status: 'failed', isError: true },
      metadata: { executed: false },
    }
    const rows = projectHarnessTranscriptToHbsDbMessages('invalid-arguments', [assistant, result])
    expect(decodeHarnessMessageFromHbsDbMessage(rows[0])).toEqual(assistant)
    expect(decodeHarnessMessageFromHbsDbMessage(rows[1])).toEqual(result)
    const visible = projectRendererHistoryMessage('invalid-arguments', projectHarnessCoreMessagesForRenderer(rows)[0])
    expect(visible.toolCalls).toEqual([expect.objectContaining({ ...invalidCall, status: 'failed', result: 'Arguments are not valid JSON.' })])
  })

  it('groups nested Host children under their parent and strips private review/transport fields', () => {
    const parent = { id: 'outer', name: 'run_code', arguments: { code: 'return 1' }, argumentsJson: '{"code":"return 1"}' }
    const child = { id: 'ptc-child', name: 'read', arguments: { path: 'a.txt' }, argumentsJson: '{"path":"a.txt"}' }
    const origin = { parentCallId: parent.id, modelTurn: 1 }
    const picture: HarnessMessage['content'][number] = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL } }
    const source: HarnessMessage[] = [
      { id: 'parent-message', role: 'assistant', createdAt: 1, content: [], toolCalls: [parent], assistantParts: [{ type: 'tool_call', callId: parent.id }] },
      { id: 'child-message', role: 'assistant', createdAt: 2, content: [], toolCalls: [child], modelVisibility: 'history_only', metadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: origin } },
      {
        id: 'child-result',
        role: 'tool',
        createdAt: 3,
        content: [{ type: 'text', text: 'retained result' }, picture],
        modelVisibility: 'history_only',
        toolResult: { callId: child.id, toolName: child.name, status: 'completed', isError: false },
        metadata: { [HARNESS_NESTED_TOOL_METADATA_KEY]: origin, hbsMcpToolResultJson: '{"private":"private-runtime-value"}' },
      },
      { id: 'parent-result', role: 'tool', createdAt: 4, content: [{ type: 'text', text: '1' }, picture], toolResult: { callId: parent.id, toolName: parent.name, status: 'completed', isError: false } },
    ]
    const rows = projectHarnessTranscriptToHbsDbMessages('s', source)
    expect(rows.map(decodeHarnessMessageFromHbsDbMessage)).toEqual(source)
    const visible = projectHarnessCoreMessagesForRenderer(rows)
    expect(visible).toHaveLength(1)
    const projected = projectRendererHistoryMessage('s', visible[0]!)
    expect(projected.toolCalls).toMatchObject([{ id: parent.id, status: 'completed' }, { id: child.id, parentCallId: parent.id, result: 'retained result', status: 'completed' }])
    expect(projected.attachments).toHaveLength(1)
    expect(projected.segments).toEqual([{ type: 'tool', toolCallId: parent.id }, { type: 'tool', toolCallId: child.id }])
    expect(JSON.stringify(projected)).not.toContain('private-runtime-value')

    const reviewed: HarnessMessage = {
      id: 'cancelled',
      role: 'assistant',
      createdAt: 3,
      content: [],
      metadata: {
        hbsApprovalReviews: [{
          sessionId: 'session-1',
          revision: 3,
          providerToolCallRef: { schemaVersion: 1, authority: 'host-provider-transcript', protocol: 'openai-compatible', transcriptKey: `sha256:${'a'.repeat(64)}`, turnSequence: 3, toolCallId: 'call-3' },
          review: { requestId: 'review-3', state: 'denied', riskLevel: 'high', rationale: 'Original reason', model: 'reviewer', durationMs: 23, attemptCount: 1, circuit: 'consecutive_denials', rawMessage: 'PRIVATE', credentials: 'PRIVATE' },
        }],
      },
    }
    const encodedReview = encodeHarnessMessageToHbsDbMessage('session-1', reviewed)
    const projectedReview = projectHarnessCoreMessagesForRenderer([encodedReview])[0]!
    expect(projectedReview.metadata).toContain('Original reason')
    expect(projectedReview.metadata).toContain('consecutive_denials')
    expect(projectedReview.metadata).not.toContain('PRIVATE')
    expect(decodeHarnessMessageFromHbsDbMessage(encodedReview)).toEqual(reviewed)
  })

  it('round-trips hosted activities, legacy unfinished searches, and scoped providerContinuation safely', () => {
    const activity = {
      id: 'request:web-1',
      nativeId: 'web-1',
      requestId: 'request',
      tool: 'web_search',
      provider: 'xai',
      protocol: 'openai-responses',
      status: 'incomplete' as const,
      declared: true,
      query: 'query',
      sources: [{ url: 'https://example.com/', title: 'Source' }],
      details: { encrypted_content: 'must-stay-main', outputIndex: 0 },
    }
    const message: HarnessMessage = {
      id: 'incomplete',
      role: 'assistant',
      createdAt: 2,
      content: [{ type: 'text', text: '开场白' }],
      assistantParts: [{ type: 'text', text: '开场白' }, { type: 'provider_activity', activityId: activity.id }],
      providerActivities: [activity],
      outcome: { status: 'incomplete', reason: 'search_incomplete', retryable: true },
      modelVisibility: 'history_only',
      modelMetadata: [{ providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 3 } } }],
      providerContinuation: {
        schemaVersion: 1,
        provider: 'xai',
        protocol: 'openai-responses',
        data: { outputItems: [{ type: 'reasoning', encrypted_content: 'opaque-native' }, { type: 'web_search_call', id: 'web-1', status: 'in_progress' }] },
      },
    }
    const row = encodeHarnessMessageToHbsDbMessage('hosted', message)
    expect(decodeHarnessMessageFromHbsDbMessage(row)).toEqual(message)
    const visible = projectRendererHistoryMessage('hosted', projectHarnessCoreMessagesForRenderer([row])[0])
    expect(visible.meta?.providerActivities).toEqual([normalizeProviderActivity(activity)])
    expect(visible.meta?.turnOutcome).toEqual(message.outcome)
    expect(visible.meta?.providerReportedUsage).toEqual({ scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 3 } })
    expect(visible.segments).toEqual([{ type: 'text', content: '开场白' }, { type: 'provider_activity', activityId: activity.id }])
    expect(JSON.stringify(visible)).not.toMatch(/must-stay-main|opaque-native|encrypted_content|providerContinuation/u)

    const legacySearch: HarnessMessage = {
      id: 'old',
      role: 'assistant',
      createdAt: 2,
      content: [{ type: 'text', text: 'I will search.' }],
      providerContinuation: {
        schemaVersion: 1,
        provider: 'xai',
        protocol: 'openai-responses',
        data: { outputItems: [{ type: 'web_search_call', id: 'old-search', status: 'in_progress', action: { type: 'search', query: 'retained query' } }] },
      },
    }
    const legacyRow = encodeHarnessMessageToHbsDbMessage('legacy', legacySearch)
    const legacyBefore = legacyRow.metadata
    const legacyVisible = projectRendererHistoryMessage('legacy', projectHarnessCoreMessagesForRenderer([legacyRow])[0])
    expect(legacyVisible.meta?.providerActivities).toEqual([expect.objectContaining({ id: 'old:legacy:old-search', status: 'incomplete', declared: false })])
    expect(legacyVisible.meta?.turnOutcome).toMatchObject({ status: 'incomplete', retryable: false })
    expect(legacyVisible.meta).not.toHaveProperty('retryCheckpointId')
    expect(legacyRow.metadata).toBe(legacyBefore)
    expect(decodeHarnessMessageFromHbsDbMessage(legacyRow)).toEqual(legacySearch)

    const ordered: HarnessMessage = {
      id: 'ordered',
      role: 'assistant',
      content: [{ type: 'text', text: 'beforeafter' }],
      createdAt: 1,
      reasoning: 'thought',
      assistantParts: [{ type: 'text', text: 'before' }, { type: 'reasoning', text: 'thought' }, { type: 'text', text: 'after' }],
      providerContinuation: {
        schemaVersion: 1,
        provider: 'native',
        protocol: 'responses',
        modelId: 'model',
        data: { outputItems: [{ type: 'reasoning', encrypted_content: 'opaque' }] },
      },
    }
    const orderedRow = encodeHarnessMessageToHbsDbMessage('s', ordered)
    expect(decodeHarnessMessageFromHbsDbMessage(orderedRow)).toEqual(ordered)
    expect(JSON.parse(orderedRow.segments!)).toEqual([
      { type: 'text', content: 'before' },
      { type: 'thinking', content: 'thought' },
      { type: 'text', content: 'after' },
    ])
    for (const invalid of [{ ...ordered.providerContinuation, schemaVersion: 2 }, { ...ordered.providerContinuation, provider: '' }]) {
      const envelope = JSON.parse(orderedRow.metadata!) as Record<string, Record<string, unknown>>
      envelope[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]!.providerContinuation = invalid
      expect(() => decodeHarnessMessageFromHbsDbMessage({ ...orderedRow, metadata: JSON.stringify(envelope) })).toThrow()
    }
    expect(() => encodeHarnessMessageToHbsDbMessage('s', { ...ordered, assistantParts: [{ type: 'text', text: 'silently-lost-thought' }] }))
      .toThrow('does not match')
  })

  it('round-trips lossless Core envelopes, withholds unsafe image bytes/URLs, and keeps route/display projections disposable', () => {
    const row = encodeHarnessMessageToHbsDbMessage('session-1', MESSAGE)
    expect(row).toMatchObject({ id: 'message-1', sessionId: 'session-1', role: 'assistant', content: 'before between after', timestamp: 1_777_777_777_777, isComplete: true })
    expect(JSON.parse(row.attachments!)).toEqual([
      { type: 'image', name: 'map.png', content: PIXEL, mimeType: 'image/png' },
      { type: 'image', name: 'second-map.webp', mimeType: 'image/webp' },
    ])
    expect(JSON.parse(row.toolCalls!)).toEqual([{
      id: 'call-1',
      name: 'lookup_location',
      arguments: { floor: 2, options: { accessible: true }, labels: ['A', 'B'] },
      argumentsJson: '{"labels":["A","B"],"options":{"accessible":true},"floor":2}',
      status: 'pending',
    }])
    expect(decodeHarnessMessageFromHbsDbMessage({ ...row, content: 'corrupt projection', attachments: '{not-json', toolCalls: '[]' })).toEqual(MESSAGE)

    const unsafeRow = encodeHarnessMessageToHbsDbMessage('session-1', {
      id: 'message-unsafe-projection',
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', mediaType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' } },
        { type: 'image', source: { type: 'url', url: 'file:///private/map.png' } },
      ],
      createdAt: 123,
    })
    expect(JSON.parse(unsafeRow.attachments!)).toEqual([
      { type: 'image', name: 'image-1', mimeType: 'image/svg+xml' },
      { type: 'image', name: 'image-2' },
    ])
    expect(unsafeRow.attachments).not.toMatch(/PHN2|file:\/\/\/|preview/u)
    expect(decodeHarnessMessageFromHbsDbMessage(unsafeRow).content).toHaveLength(2)

    const assistantMsg: HarnessMessage = {
      id: 'assistant-outcome',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      createdAt: 20,
      reasoning: 'private chain summary',
      finishReason: 'stop',
      modelMetadata: [{ usage: { inputTokens: 3 } }, { trace: 'provider-event' }],
      metadata: createHbsHarnessCoreAssistantMetadata({
        requestId: 'request-1', userMessageId: 'user-1', backendType: 'api', modelId: 'model-1', modelLabel: 'Model One', providerLabel: 'Provider',
      }),
    }
    const assistantRow = encodeHarnessMessageToHbsDbMessage('session-1', assistantMsg)
    expect(assistantRow).toMatchObject({ content: 'answer', thinking: 'private chain summary', backendType: 'api', modelId: 'model-1', modelLabel: 'Model One', providerLabel: 'Provider' })
    expect(decodeHarnessMessageFromHbsDbMessage({ ...assistantRow, thinking: 'forged', backendType: 'forged' })).toEqual(assistantMsg)

    const userMsg: HarnessMessage = {
      id: 'user-presentation',
      role: 'user',
      content: [{ type: 'text', text: 'provider-visible prompt' }],
      createdAt: 21,
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Renderer-visible prompt', requestId: 'request-2', userMessageId: 'user-2' }),
    }
    const userRow = encodeHarnessMessageToHbsDbMessage('session-1', userMsg)
    expect(userRow.content).toBe('Renderer-visible prompt')
    expect(decodeHarnessMessageFromHbsDbMessage({ ...userRow, content: 'forged display projection' })).toEqual(userMsg)
  })

  it('validates envelopes, rejects sparse arrays and contract violations, and canonicalizes negative zero', () => {
    const row = encodeHarnessMessageToHbsDbMessage('session-1', MESSAGE)
    for (const metadata of [
      undefined, null, '', '{}', '[]', '{not-json',
      JSON.stringify({ [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: null }),
      JSON.stringify({ [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: { schemaVersion: 2, content: [] } }),
      JSON.stringify({ [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: { schemaVersion: 1, content: [{ type: 'text', text: 42 }] } }),
    ]) {
      expect(() => decodeHarnessMessageFromHbsDbMessage({ ...row, metadata })).toThrow(TypeError)
    }

    expect(decodeHarnessMessageFromHbsDbMessage({
      ...row,
      metadata: JSON.stringify({
        [HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]: { schemaVersion: 1, content: [{ type: 'text', text: 'forward-compatible' }], unexpected: true },
        unrelatedProductMetadata: true,
      }),
    })).toMatchObject({ id: row.id, role: row.role, content: [{ type: 'text', text: 'forward-compatible' }] })

    const sparse = [
      { ...MESSAGE, content: new Array(1) as HarnessMessage['content'] },
      { ...MESSAGE, toolCalls: new Array(1) as NonNullable<HarnessMessage['toolCalls']> },
      { ...MESSAGE, toolCalls: [{ id: 'c', name: 'lookup', arguments: { values: new Array(1) as never }, argumentsJson: '{"values":[null]}' }] },
      { ...MESSAGE, metadata: { values: new Array(1) as never } },
    ]
    for (const invalid of sparse) {
      expect(() => encodeHarnessMessageToHbsDbMessage('session-1', invalid)).toThrow(/dense arrays/u)
    }

    const negZeroRow = encodeHarnessMessageToHbsDbMessage('session-1', {
      id: 'negative-zero',
      role: 'assistant',
      content: [],
      createdAt: -0,
      toolCalls: [{ id: 'c', name: 'measure', arguments: { offset: -0 }, argumentsJson: '{"offset":-0}' }],
      metadata: { nested: [-0] },
    })
    const decoded = decodeHarnessMessageFromHbsDbMessage(negZeroRow)
    expect(Object.is(decoded.createdAt, -0)).toBe(false)
    expect(Object.is(decoded.toolCalls?.[0]?.arguments?.offset, -0)).toBe(false)
    expect(Object.is((decoded.metadata?.nested as unknown[])[0], -0)).toBe(false)

    expect(() => encodeHarnessMessageToHbsDbMessage('session-1', {
      id: 'fractional-image-size', role: 'user',
      content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/map.png' }, width: 1.5 }],
      createdAt: 1,
    })).toThrow('width must be a safe integer')
    expect(() => encodeHarnessMessageToHbsDbMessage('session-1', {
      id: 'mismatched-tool-status', role: 'tool', content: [], createdAt: 2,
      toolResult: { callId: 'call-1', toolName: 'lookup', status: 'completed', isError: true },
    })).toThrow('isError does not match its status')
  })

  it('derives deterministic settled tool batches, attaches result images to the latest owner, and rejects pending call-id reuse', () => {
    const transcript: readonly HarnessMessage[] = Object.freeze([
      { id: 'assistant-batch-1', role: 'assistant', content: [{ type: 'text', text: 'first call' }], createdAt: 1, toolCalls: [{ id: 'reused-call', name: 'inspect_map', arguments: { batch: 1 }, argumentsJson: '{"batch":1}' }] },
      { id: 'tool-result-1', role: 'tool', content: [{ type: 'text', text: 'first result' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: PIXEL }, name: 'safe-result.png' }], createdAt: 2, toolResult: { callId: 'reused-call', toolName: 'inspect_map', status: 'completed', isError: false } },
      { id: 'assistant-batch-2', role: 'assistant', content: [{ type: 'text', text: 'second call' }], createdAt: 3, toolCalls: [{ id: 'reused-call', name: 'inspect_map', arguments: { batch: 2 }, argumentsJson: '{"batch":2}' }] },
      {
        id: 'tool-result-2', role: 'tool', createdAt: 4,
        content: [
          { type: 'text', text: 'second result' },
          { type: 'image', source: { type: 'url', url: 'https://private.example.test/map.png?secret=1', mediaType: 'image/png' }, name: 'remote-result.png' },
          { type: 'image', source: { type: 'base64', mediaType: 'image/svg+xml', data: 'PHN2Zz48c2NyaXB0Lz48L3N2Zz4=' }, name: 'unsafe-result.svg' },
        ],
        toolResult: { callId: 'reused-call', toolName: 'inspect_map', status: 'cancelled', isError: true },
      },
    ])
    const before = JSON.stringify(transcript)
    const rows = projectHarnessTranscriptToHbsDbMessages('session-read-model', transcript)
    expect(JSON.parse(rows[0]!.toolCalls!)).toEqual([expect.objectContaining({ id: 'reused-call', status: 'completed', result: 'first result' })])
    expect(JSON.parse(rows[2]!.toolCalls!)).toEqual([expect.objectContaining({ id: 'reused-call', status: 'failed', result: 'second result' })])
    expect(JSON.parse(rows[0]!.attachments!)).toEqual([{ type: 'image', name: 'safe-result.png', mimeType: 'image/png', content: PIXEL }])
    expect(JSON.parse(rows[2]!.attachments!)).toEqual([
      { type: 'image', name: 'remote-result.png', mimeType: 'image/png' },
      { type: 'image', name: 'unsafe-result.svg', mimeType: 'image/svg+xml' },
    ])
    expect(rows[2]!.attachments).not.toMatch(/private\.example\.test|PHN2|preview/u)
    expect(rows.map((row) => decodeHarnessMessageFromHbsDbMessage(row))).toEqual(transcript)
    expect(JSON.stringify(transcript)).toBe(before)
    expect(Object.isFrozen(rows) && rows.every(Object.isFrozen)).toBe(true)

    const pending = (id: string, createdAt: number): HarnessMessage => ({
      id: `assistant-${createdAt}`, role: 'assistant', content: [], createdAt,
      toolCalls: [{ id, name: 'inspect_map', arguments: {}, argumentsJson: '{}' }],
    })
    expect(() => projectHarnessTranscriptToHbsDbMessages('session-1', [pending('same-id', 1), pending('same-id', 2)]))
      .toThrow(/reuses pending call id/u)
  })
})

describe('HBS Harness Core presentation metadata and Renderer projection', () => {
  function dbMessage(input: Partial<DbMessage> & Pick<DbMessage, 'id' | 'role'>): DbMessage {
    return { sessionId: 'projection-session', content: '', timestamp: 1, isComplete: true, ...input }
  }

  it.each(['gateway/'.padEnd(1_025, 'x') + '/tail', '网关😀'.repeat(400) + '/tail'])(
    'preserves complete long model identity and labels in durable history projection',
    (modelId) => {
      const metadata = createHbsHarnessCoreAssistantMetadata({ modelId, modelLabel: modelId, providerLabel: modelId })
      expect(readHbsHarnessCorePresentation(metadata)).toMatchObject({ modelId, modelLabel: modelId, providerLabel: modelId })
      const rows = projectHarnessTranscriptToHbsDbMessages('long-model', [{ id: 'answer', role: 'assistant', createdAt: 1, content: [{ type: 'text', text: 'Answer' }], metadata }])
      expect(rows[0]).toMatchObject({ modelId, modelLabel: modelId, providerLabel: modelId })
      expect(projectRendererHistoryMessage('long-model', projectHarnessCoreMessagesForRenderer(rows)[0]).modelId).toBe(modelId)
    },
  )

  it('preserves mixed file/image order, storedFile originals, positional image sources, quotes, and rejects role-confused envelopes', () => {
    const source = { workspacePath: 'F:\\original', relativePath: 'archive.zip' }
    const storedFile = {
      id: 'f560871a813b47d786e261fa2dcb42bf',
      byteLength: 16_426,
      sha256: 'sha256:48c75025e69a4a4e0a7fbd8d496f6452455a4e932644d5715a7d912f207ff34b' as const,
    }
    const attachments = [
      { type: 'file' as const, name: 'empty.txt', mimeType: 'text/plain', content: '' },
      { type: 'file' as const, name: 'Wombo CoT Hijack.txt', mimeType: 'text/plain', content: '', storedFile },
      { type: 'image' as const, name: 'image.png', mimeType: 'image/png', content: 'AA==', annotationIds: ['ann-1', 'ann-2'] },
      { type: 'file' as const, name: 'archive.zip', mimeType: 'application/zip', content: 'UEsDBAD/', source, annotationIds: ['ann-1'] },
    ]
    const mixedRows = projectHarnessTranscriptToHbsDbMessages('mixed', [{
      id: 'mixed-user', role: 'user', createdAt: 1,
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Inspect files', userMessageId: 'mixed-user', attachments }),
      content: [{ type: 'text', text: 'Inspect files' }, { type: 'image', name: 'image.png', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }],
    }])
    expect(projectRendererHistoryMessage('mixed', projectHarnessCoreMessagesForRenderer(mixedRows)[0])).toMatchObject({
      attachments,
      content: 'Inspect files',
    })

    const quote = {
      text: `  ${'selected source lines\r\n'.repeat(350)}  `,
      sourceRole: 'user' as const,
      scope: 'selection' as const,
      annotation: { id: 'persistent-annotation', note: '  我的批注\r\n保留原始缩进  ' },
      source: { workspacePath: 'F:\\original-project', relativePath: 'src/file.ts', startLine: 42, endLine: 58 },
    }
    const quoteRows = projectHarnessTranscriptToHbsDbMessages('quote-session', [{
      id: 'quote-user', role: 'user', createdAt: 1, content: [{ type: 'text', text: 'Question with quoted content' }],
      metadata: createHbsHarnessCoreUserMetadata({ displayContent: 'Question', quotes: [quote] }),
    }])
    expect(readPersistedUserTurnQuotes(quoteRows[0].metadata)).toEqual([quote])
    expect(projectRendererHistoryMessage('quote-session', projectHarnessCoreMessagesForRenderer(quoteRows)[0]).meta?.[CHAT_USER_TURN_QUOTES_METADATA_KEY])
      .toEqual({ schemaVersion: 1, quotes: [quote] })

    const sourceA = { workspacePath: 'F:\\project-a', relativePath: 'screens/same.png' }
    const sourceB = { workspacePath: 'F:\\project-b', relativePath: 'photos/same.png' }
    const imgMeta = createHbsHarnessCoreUserMetadata({
      displayContent: 'Compare these images',
      attachments: [{ type: 'image', name: 'same.png', source: sourceA }, { type: 'image', name: 'same.png', source: sourceB }],
    })
    sourceA.relativePath = 'changed.png'
    const imgRows = projectHarnessTranscriptToHbsDbMessages('session-images', [{
      id: 'user-images', role: 'user', createdAt: 1, metadata: imgMeta,
      content: [
        { type: 'text', text: 'Compare these images' },
        { type: 'image', name: 'same.png', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } },
        { type: 'image', name: 'same.png', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } },
      ],
    }])
    expect(projectRendererHistoryMessage('session-images', projectHarnessCoreMessagesForRenderer(imgRows)[0]).attachments).toEqual([
      { type: 'image', name: 'same.png', mimeType: 'image/png', content: 'AA==', source: { workspacePath: 'F:\\project-a', relativePath: 'screens/same.png' } },
      { type: 'image', name: 'same.png', mimeType: 'image/png', content: 'AQ==', source: sourceB },
    ])

    expect(() => readHbsHarnessCorePresentation({
      [HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY]: { schemaVersion: 1, role: 'assistant', displayContent: 'forbidden' },
    })).toThrowError('Invalid HBS Harness Core assistant presentation metadata.')
    expect(() => readHbsHarnessCorePresentation({
      [HBS_HARNESS_CORE_PRESENTATION_METADATA_KEY]: { schemaVersion: 1, role: 'user', backendType: 'api' },
    })).toThrowError('Invalid HBS Harness Core user presentation metadata.')
  })

  it.each(['openai', 'openai-codex'])('corrects saved UTF-16 anchors from native %s annotations without changing search activities', provider => {
    const content = '🌍查看资料。'
    const source = { url: 'https://example.com/source', title: 'Source' }
    const outputItems = [{ type: 'message', content: [{ type: 'output_text', text: content,
      annotations: [{ type: 'url_citation', start_index: 3, end_index: 5, ...source }],
    }] }]
    const old = projectResponsesWebCitations(outputItems, content, 'utf16')
    const activity = { id: 'search', tool: 'web_search', provider, protocol: 'openai-responses', declared: true, status: 'completed' as const, sources: [source] }
    const row = encodeHarnessMessageToHbsDbMessage('citations', {
      id: 'saved', role: 'assistant', createdAt: 1, content: [{ type: 'text', text: content }],
      providerActivities: [activity],
      modelMetadata: [{ providerWebCitations: old } as unknown as JsonObject],
      providerContinuation: { schemaVersion: 1, provider, protocol: 'openai-responses', data: { outputItems } },
    })
    const visible = projectRendererHistoryMessage('citations', projectHarnessCoreMessagesForRenderer([row])[0])
    expect(visible.meta?.providerWebCitations).toMatchObject({ citations: [{ offset: '🌍查看资料'.length }] })
    expect(visible.meta?.providerActivities).toMatchObject([{ id: 'search', declared: true }])
    expect(decodeHarnessMessageFromHbsDbMessage(row).modelMetadata).toMatchObject([{ providerWebCitations: { citations: [{ offset: 5 }] } }])
  })

  it.each([false, true])('restores canonical observations with legacy duplicate overlay = %s without leaking request usage', (legacy) => {
    const content = 'A cited answer.'
    const source = { url: 'https://example.com/source', title: 'Source' }
    const activities = [{ id: 'search', tool: 'web_search', provider: 'test', protocol: 'native', declared: true, status: 'completed' as const, sources: [source] }]
    const citations = projectAnthropicWebCitations([{ type: 'text', text: content, citations: [{ type: 'web_search_result_location', url: source.url, title: source.title, cited_text: 'Saved source text' }] }], content)
    const observed = {
      providerVisitedSources: projectWebSources([source]),
      providerWebCitations: citations!,
      providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 1 } },
      providerHostedActivityCounts: { observed: 1, completed: 1, failed: 0, unfinished: 0 },
    }
    const metadata = createHbsHarnessCoreAssistantMetadata({
      providerMessageMetadata: { providerStats: { source: 'host' }, ...(legacy ? { ...observed, providerActivities: activities } : {}) },
    })
    const canonicalRows = projectHarnessTranscriptToHbsDbMessages('projection-session', [
      { id: 'native', role: 'assistant', createdAt: 1, content: [{ type: 'text', text: content }], providerActivities: activities, modelMetadata: [observed as unknown as JsonObject], metadata },
      { id: 'wrapped', role: 'assistant', createdAt: 2, content: [{ type: 'text', text: content }], providerActivities: activities, modelMetadata: [{ kind: 'hbs_provider_metadata', value: observed } as unknown as JsonObject], metadata },
      { id: 'later', role: 'assistant', createdAt: 3, content: [{ type: 'text', text: 'Another response' }], metadata },
    ])
    const before = JSON.stringify(canonicalRows)
    const projected = projectHarnessCoreTranscriptForRenderer('projection-session', canonicalRows)
    for (const row of projected.slice(0, 2)) {
      expect(JSON.parse(row.metadata!)).toMatchObject({ ...observed, providerActivities: normalizeProviderActivities(activities), providerStats: { source: 'host' } })
    }
    const later = JSON.parse(projected[2]!.metadata!)
    expect(later).not.toHaveProperty('providerReportedUsage')
    expect(later).not.toHaveProperty('providerHostedActivityCounts')
    expect(later).not.toHaveProperty('providerWebCitations')
    expect(JSON.stringify(canonicalRows)).toBe(before)
  })

  it('strips Core-only rows, fails closed on malformed reserved keys, decodes once per page row, and ignores malformed provider envelopes', () => {
    const canonical = [
      dbMessage({ id: 'assistant', role: 'assistant', metadata: JSON.stringify({ rendererVisible: true, harnessCoreMessageV1: { schemaVersion: 1, secret: 'exact-core-bytes' } }) }),
      dbMessage({ id: 'tool', role: 'tool', metadata: '{"harnessCoreMessageV1":{}}' }),
    ]
    expect(projectHarnessCoreMessagesForRenderer(canonical)).toEqual([{ ...canonical[0], metadata: '{"rendererVisible":true}' }])
    expect(canonical[0]?.metadata).toContain('exact-core-bytes')

    for (const metadata of ['{"harnessCoreMessageV1":{"secret":"must-not-cross"}', '{"\\u0068arnessCoreMessageV1":{"secret":"must-not-cross"}']) {
      expect(projectHarnessCoreMessagesForRenderer([dbMessage({ id: 'malformed', role: 'assistant', metadata })])).toEqual([expect.objectContaining({ metadata: null })])
    }

    const correlatedRows = projectHarnessTranscriptToHbsDbMessages('projection-session', [{
      id: 'assistant-correlated', role: 'assistant', content: [{ type: 'text', text: 'answer' }], createdAt: 10, reasoning: 'reasoning',
      metadata: createHbsHarnessCoreAssistantMetadata({ requestId: 'request-1', userMessageId: 'user-1', backendType: 'api', modelId: 'model-1' }),
    }]).map((row) => ({ ...row, historySequence: 1 }))
    expect(projectHarnessCoreTranscriptForRenderer('projection-session', correlatedRows)).toEqual([expect.objectContaining({
      id: 'assistant-correlated', content: 'answer', thinking: 'reasoning', backendType: 'api', modelId: 'model-1',
      metadata: JSON.stringify({ requestId: 'request-1', userMessageId: 'user-1' }),
    })])

    const pageRows = projectHarnessTranscriptToHbsDbMessages(
      'projection-session',
      Array.from({ length: 64 }, (_, index) => ({
        id: `message-${index + 1}`, role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
        content: [{ type: 'text' as const, text: `content ${index + 1}` }], createdAt: index + 1,
      })),
    ).map((row, index) => ({ ...row, historySequence: index + 1 }))
    const parse = vi.spyOn(JSON, 'parse')
    try {
      expect(projectHarnessCoreTranscriptForRenderer('projection-session', pageRows)).toHaveLength(64)
      expect(parse).toHaveBeenCalledTimes(64)
    } finally {
      parse.mockRestore()
    }

    for (const envelope of [
      { schemaVersion: 2, metadata: { providerStats: { source: 'forged-core-provider-stats' } } },
      { schemaVersion: 1, metadata: 'not-an-object' },
    ]) {
      const rows = projectHarnessTranscriptToHbsDbMessages('projection-session', [{
        id: 'assistant-malformed-provider-metadata', role: 'assistant', content: [{ type: 'text', text: 'answer' }], createdAt: 20,
        metadata: {
          ...createHbsHarnessCoreAssistantMetadata({ requestId: 'request-safe', userMessageId: 'user-safe', modelId: 'model-1' }),
          [HBS_HARNESS_CORE_PROVIDER_MESSAGE_METADATA_KEY]: envelope,
          arbitraryCoreSibling: { secret: 'must-not-cross' },
          providerStats: { source: 'arbitrary-core-sibling' },
        },
      }]).map((row) => ({ ...row, historySequence: 1 }))
      const [projected] = projectHarnessCoreTranscriptForRenderer('projection-session', rows)
      expect(projected?.metadata).toBe(JSON.stringify({ requestId: 'request-safe', userMessageId: 'user-safe' }))
      expect(JSON.stringify(projected)).not.toMatch(/must-not-cross|forged-core-provider-stats|arbitrary-core-sibling/u)
    }
  })
})

describe('compact sampling checkpoint storage', () => {
  const ids = Array.from({ length: 32 }, (_, index) => `thread-item-${index}-abcdef1234567890`)
  const sample = (count: number): HarnessSamplingCheckpoint => ({
    requestId: `request-${count}`,
    messageIds: ids.slice(0, count),
    contextCheckpointIds: ['preserved-checkpoint'],
    modelTurn: 2,
    attempt: 3,
    retryOf: 'earlier-request',
    context: [{ id: 'side-context', content: [{ type: 'text', text: 'Evidence required for retry.' }] }],
  })

  it('restores exact mixed legacy and compact checkpoints from one ordered identity read', () => {
    const checkpoints = [sample(1), sample(24), sample(12), sample(32)]
    const encoded = checkpoints.map(encodeStoredSamplingCheckpoint)
    expect(encoded.map(record => record.compact)).toEqual([false, true, true, true])
    expect(encoded[3]!.json).not.toContain(ids[31])
    const readIds = vi.fn(() => ids)
    const restored = decodeStoredSamplingCheckpoints(encoded.map(record => JSON.parse(record.json) as JsonValue), readIds)
    expect(readIds).toHaveBeenCalledOnce()
    expect(restored.map(value => JSON.parse(serializeJson(value as unknown as JsonValue)))).toEqual(checkpoints)
    expect(readVerifiedStoredSamplingCheckpointPrefix(restored[1])).toMatchObject({ count: 24, digest: expect.stringMatching(/^[a-f0-9]{64}$/u) })
    expect(readVerifiedStoredSamplingCheckpointPrefix(restored[0])).toBeUndefined()
  })

  it.each([1, 32])('checks the selected %i-ID receipt without reading transcript bodies', count => {
    const stored: JsonValue = JSON.parse(encodeStoredSamplingCheckpoint(sample(count)).json)
    const readIds = vi.fn((length: number) => ids.slice(0, length))
    const context = readStoredSamplingContext(stored, true, readIds)
    expect(context).toEqual({ requestId: `request-${count}`, context: sample(count).context, contextCheckpointIds: ['preserved-checkpoint'] })
    expect(readIds).not.toHaveBeenCalled()
    expect(readStoredSamplingContext(stored, false, readIds)).toEqual(context)
    expect(readIds).toHaveBeenCalledWith(count)
    expect(() => readStoredSamplingContext(stored, false, length => ['other', ...ids.slice(1, length)])).toThrow('diverges')
  })

  it('rejects omitted or rewritten identities even when the count and last ID still agree', () => {
    const encoded = JSON.parse(encodeStoredSamplingCheckpoint(sample(32)).json) as JsonValue
    expect(() => decodeStoredSamplingCheckpoints([encoded], () => ids.slice(1))).toThrow('missing history')
    expect(() => decodeStoredSamplingCheckpoints([encoded], () => ['rewritten-early-message', ...ids.slice(1)])).toThrow('diverges from durable history')
    expect(() => decodeStoredSamplingCheckpoints([{ ...encoded as object, messageIds: [] } as JsonValue], () => ids)).toThrow('invalid message prefix')
  })
})
