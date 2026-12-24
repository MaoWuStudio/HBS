// SPDX-License-Identifier: MPL-2.0
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
  type HarnessEvent,
  type HarnessInputTokenEstimation,
  type HarnessSessionSnapshot,
  type HarnessTurnInput,
} from '@hongbaoshu/harness-core'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { mergeProviderMessageMetadata } from '@shared/providers/messageMetadataMerge'
import { projectAnthropicWebCitations } from '../../providers/protocol/provider-web-citations'
import type { JsonObject } from '@hongbaoshu/harness-core'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import { readToolCallApprovalReview } from '@shared/runtime/readback/toolCallDisplay'
import { readTurnApprovalReviews, reportApprovalReview, reportApprovalReviewCircuit, withApprovalReviewDisplay } from '../../tools/permissions/approval-review-display'
import { projectHbsHostToolOutcomeToHarnessToolResult } from './hbs-harness-tool-resolver'
import * as journal from '../runtime-events/diagnostic-journal'
import { diagnosticKey, projectDiagnostic } from '../runtime-events/diagnostic-events'
import { projectHarnessTranscriptToHbsDbMessages } from '../../persistence/database/hbs-harness-message-codec'
import { projectHarnessCoreMessagesForRenderer } from '../../persistence/database/harness-core-message-renderer-projection'
import { RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE } from '@shared/runtime/context/runtimePromptImage'
import type { ChatMessage } from '../../ai/types'

import {
  createHbsHarnessCorePlanningInputTokenEstimator,
  createHarnessCoreToolCallReferenceScope,
  HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
  HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR,
  isHarnessCoreHostToolDispatchEligible,
  isHarnessCoreModelOnlyDispatchEligible,
  resolveHbsHarnessCoreImageTokenUpperBound,
  resolveHbsHarnessCoreInputTokenEstimator,
  streamBoundHarnessCoreTurn,
} from './provider-manager-harness-model-adapter'

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const ONE_PIXEL_PNG_SHA256 = `sha256:${createHash('sha256')
  .update(Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
  .digest('hex')}`

function promptImage(
  detail: NonNullable<ChatMessage['images']>[number]['detail'] = 'auto',
): NonNullable<ChatMessage['images']>[number] {
  return {
    type: 'image',
    mediaType: 'image/png',
    data: ONE_PIXEL_PNG_BASE64,
    detail,
    sha256: ONE_PIXEL_PNG_SHA256,
    width: 1,
    height: 1,
  }
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

it('projects Host children with their parent identity and without Provider replay references or private metadata', async () => {
  let requests = 0
  const runtime = createHarnessCore({ model: { async *stream() {
    if (++requests === 1) { yield { type: 'tool_call', call: { id: 'program', name: 'run_tool_script', arguments: {}, argumentsJson: '{}' } }; yield { type: 'done', finishReason: 'tool_calls' } }
    else { yield { type: 'text_delta', delta: 'Done.' }; yield { type: 'done' } }
  } }, tools: [
    { name: 'run_tool_script', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: async context => {
      await context.invokeTool!({ id: 'host-child', name: 'leaf', arguments: {}, argumentsJson: '{}' })
      return { status: 'completed', content: [{ type: 'text', text: '1 record' }] }
    } },
    { name: 'leaf', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [{ type: 'text', text: 'visible' }], metadata: { hbsMcpToolResultJson: 'private-envelope', hbsProgramData: { data: 'program-only' } } }) },
  ] })
  const chunks = await collect(streamBoundHarnessCoreTurn({ binding: { runtime, turnInput: { sessionId: 'child-scope', turnId: 'child-turn', message: [{ type: 'text', text: 'Go.' }] } },
    toolCallReferenceScope: createHarnessCoreToolCallReferenceScope({ protocol: 'openai-compatible', sessionId: 'child-scope', turnId: 'child-turn' }),
  }))
  const children = chunks.filter(chunk => (chunk.type === 'tool_call' || chunk.type === 'tool_result') && chunk.callId === 'host-child')
  expect(children).toHaveLength(2)
  expect(children).toMatchObject([{ type: 'tool_call', parentCallId: 'program' }, { type: 'tool_result', parentCallId: 'program' }])
  expect(children.every(chunk => !('providerToolCallRef' in chunk))).toBe(true)
  expect(children.find(chunk => chunk.type === 'tool_result')).toMatchObject({
    success: true, result: 'visible',
  })
  const parentCall = chunks.filter(chunk => chunk.type === 'tool_call').find(chunk => chunk.callId === 'program')
  const parentResult = chunks.filter(chunk => chunk.type === 'tool_result').find(chunk => chunk.callId === 'program')
  expect(parentResult).toMatchObject({
    success: true, result: '1 record', providerToolCallRef: parentCall?.providerToolCallRef,
  })
  expect(parentCall?.providerToolCallRef).toBeDefined()
  expect(JSON.stringify(children)).not.toContain('private-envelope')
  expect(JSON.stringify(children)).not.toContain('program-only')
})

it('projects exact sampling credential identity to live chunks and persisted renderer history without truncation', async () => {
  const selection = { provider: 'openai-codex', credentialId: `account-${'b'.repeat(600)}`, reason: 'failover' }
  const runtime = createHarnessCore({ model: { async *stream() {
    yield { type: 'metadata', metadata: { providerCredentialRouting: { ...selection, ownerIdentity: 'main-only-owner', credentialFingerprint: 'main-only-fingerprint' } } }
    yield { type: 'text_delta', delta: 'continued' }
    yield { type: 'done' }
  } } })
  const chunks = await collect(streamBoundHarnessCoreTurn({ binding: { runtime, turnInput: {
    sessionId: 'credential-projection', message: [{ type: 'text', text: 'continue' }],
  } } }))
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'metadata', meta: { providerCredentialRouting: selection } }))
  const session = (await runtime.getSession('credential-projection'))!
  const canonical = projectHarnessTranscriptToHbsDbMessages(session.id, session.messages)
  const before = canonical.map(message => message.metadata)
  const assistant = projectHarnessCoreMessagesForRenderer(canonical).find(message => message.role === 'assistant')!
  expect(JSON.parse(assistant.metadata!)).toMatchObject({ providerCredentialRouting: selection })
  expect(assistant.metadata).not.toContain('main-only')
  expect(canonical.map(message => message.metadata)).toEqual(before)
})

it.each([undefined, 'actually-selected-account'])('projects unavailable routing without inventing a credential: %s', async (credentialId) => {
  const selection = { provider: 'openai-codex', reason: 'unavailable', ...(credentialId === undefined ? {} : { credentialId }) }
  const stats = { source: 'provider_credential_routing', provider: 'openai-codex', phase: 'request', status: 'waiting', reasonCode: 'unavailable' }
  const runtime = createHarnessCore({ model: { async *stream() {
    yield { type: 'metadata', metadata: { providerCredentialRouting: selection, providerStats: stats } }
    yield { type: 'error', code: 'provider_credentials_unavailable', message: 'Waiting for credentials', retryable: true }
  } } })
  const chunks = await collect(streamBoundHarnessCoreTurn({ binding: { runtime, turnInput: {
    sessionId: 'waiting-credential-projection', message: [{ type: 'text', text: 'continue when available' }],
  } } }))
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'metadata', meta: { providerCredentialRouting: selection, providerStats: stats } }))
  const session = (await runtime.getSession('waiting-credential-projection'))!
  const assistant = projectHarnessCoreMessagesForRenderer(projectHarnessTranscriptToHbsDbMessages(session.id, session.messages)).find(message => message.role === 'assistant')!
  const metadata = JSON.parse(assistant.metadata!)
  expect(metadata).toMatchObject({ providerCredentialRouting: selection, providerStats: stats })
  if (credentialId === undefined) expect(metadata.providerCredentialRouting).not.toHaveProperty('credentialId')
})

it('binds cancelled review records to the exact persisted action even when the Provider reuses call IDs', async () => {
  const sessionId = 'review-replay', turnId = 'review-turn'
  let modelTurn = 0
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const runtime = createHarnessCore({
    model: { async *stream() {
      modelTurn += 1
      yield { type: 'tool_call', call: { id: 'reused-call', name: 'test_action', arguments: { index: modelTurn }, argumentsJson: JSON.stringify({ index: modelTurn }) } }
      yield { type: 'done' }
    } },
    tools: [{ name: 'test_action', inputSchema: { type: 'object', properties: { index: { type: 'number' } } }, execute: async context => {
      const invocationId = `invocation-${context.modelTurn}`
      return projectHbsHostToolOutcomeToHarnessToolResult(await withApprovalReviewDisplay({ ...context, invocationId }, async () => {
        reportApprovalReview(invocationId, { requestId: `apr-${context.modelTurn}`, state: 'denied', riskLevel: 'high', rationale: `Original reason ${context.modelTurn}`, model: 'reviewer-model', durationMs: 10, attemptCount: 1 })
        if (context.modelTurn === 3) {
          reportApprovalReviewCircuit('consecutive_denials')
          runtime.cancelTurn(sessionId)
          await pending
        }
        return { status: 'failed' as const, retryable: false, content: [{ type: 'text' as const, text: 'Action did not execute.' }], displayJson: undefined }
      }))
    } }],
  })
  try {
    const chunks = await collect(streamBoundHarnessCoreTurn({
      binding: { runtime, turnInput: {
        sessionId, turnId, message: [{ type: 'text', text: 'Exercise review projection' }],
        resolveTerminalAssistantMetadata: () => ({ hbsApprovalReviews: JSON.parse(JSON.stringify(readTurnApprovalReviews(sessionId, turnId, true))) }),
      } },
      toolCallReferenceScope: createHarnessCoreToolCallReferenceScope({ protocol: 'openai-compatible', sessionId, turnId }),
    }))
    expect(modelTurn).toBe(3)
    const toolResults = chunks.filter(chunk => chunk.type === 'tool_result')
    expect(toolResults.map(chunk => readToolCallApprovalReview(chunk.displayJson)?.requestId)).toEqual(['apr-1', 'apr-2', 'apr-3'])
    expect(readToolCallApprovalReview(toolResults[2]?.displayJson)).toMatchObject({
      state: 'denied', circuit: 'consecutive_denials', rationale: 'Original reason 3',
    })
    const session = await runtime.getSession(sessionId)
    expect(session?.turns[0].status).toBe('cancelled')
    const canonicalRows = projectHarnessTranscriptToHbsDbMessages(sessionId, session!.messages)
    const before = canonicalRows.map(row => row.metadata)
    const visible = projectHarnessCoreMessagesForRenderer(canonicalRows)
    const calls = visible.flatMap(row => row.toolCalls ? JSON.parse(row.toolCalls) as { id: string; displayJson?: string }[] : [])
    expect(calls.map(call => call.id)).toEqual(['reused-call', 'reused-call', 'reused-call'])
    expect(calls.map(call => readToolCallApprovalReview(call.displayJson)?.rationale)).toEqual(['Original reason 1', 'Original reason 2', 'Original reason 3'])
    expect(canonicalRows.map(row => row.metadata)).toEqual(before)
    expect(readToolCallApprovalReview(calls[2].displayJson)?.circuit).toBe('consecutive_denials')
    const terminal = session!.messages.at(-1)!.metadata?.hbsApprovalReviews as unknown as { assistantMessageId?: string }[]
    expect(new Set(terminal.map(event => event.assistantMessageId)).size).toBe(3)
    expect(terminal.every(event => typeof event.assistantMessageId === 'string')).toBe(true)
  } finally { release() }
})

describe('hosted search settlement consumers', () => {
  it('emits a local finalization error without a retryable search outcome after successful model output', async () => {
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'text_delta', delta: 'Generated answer' }
      yield { type: 'done' }
    } } })
    const chunks = await collect(streamBoundHarnessCoreTurn({ binding: { runtime: core, turnInput: {
      sessionId: 'local-finalization', message: [{ type: 'text', text: 'Search' }],
      hostedTools: [{ capability: 'web.search', profileId: 'test:search' }],
      resolveTerminalAssistantMetadata: () => { throw new Error('local metadata failure') },
    } } }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'error', code: 'terminal_assistant_metadata_failed' }))
    expect(chunks.some((chunk) => chunk.type === 'metadata' && chunk.meta?.turnOutcome)).toBe(false)
    expect((await core.getSession('local-finalization'))?.messages.at(-1)?.content).toEqual([{ type: 'text', text: 'Generated answer' }])
  })

  it('keeps an incomplete outcome when the terminal callback must be reconstructed after its first failure', async () => {
    const outcome = { status: 'incomplete' as const, reason: 'provider_hosted_activity_incomplete', retryable: true }
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'done', nextAction: 'incomplete', outcome }
    } } })
    const onTurnCompleted = vi.fn().mockRejectedValueOnce(new Error('projection failed')).mockResolvedValue(undefined)
    await expect(collect(streamBoundHarnessCoreTurn({
      binding: { runtime: core, turnInput: { sessionId: 'incomplete-recovery', turnId: 'incomplete-turn', message: [{ type: 'text', text: 'Search' }] } },
      onTurnCompleted,
    }))).rejects.toThrow('projection failed')
    expect(onTurnCompleted).toHaveBeenCalledTimes(2)
    for (const [event] of onTurnCompleted.mock.calls) expect(event).toMatchObject({ type: 'turn_completed', outcome })
    expect((await core.getSession('incomplete-recovery'))?.turns[0].outcome).toEqual(outcome)
  })

  it('keeps the original Gemini prompt separate from the multi-segment bill through Core', async () => {
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'usage', final: true, usage: { inputTokensScope: 'billing', inputTokens: 34768, requestInputTokens: 1000, outputTokens: 37000 } }
      yield { type: 'done' }
    } } })
    const chunks = await collect(streamBoundHarnessCoreTurn({
      binding: { runtime: core, turnInput: { sessionId: 'multi-hop', message: [{ type: 'text', text: 'Write' }] } },
      rawProviderUsageBinding: { source: 'generateContent', provider: 'google' },
    }))
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'metadata', meta: expect.objectContaining({
      providerUsage: expect.objectContaining({ inputTokens: 34768, liveContextTokens: 1000 }),
    }) }))
  })

  it('keeps billed tokens without treating remote execution totals as a live prompt anchor or double-counting a late correction', async () => {
    const core = createHarnessCore({ model: { async *stream() {
      yield { type: 'usage', usage: { inputTokens: 6376, outputTokens: 575, totalTokens: 6951 } }
      yield { type: 'provider_activity', activity: { id: 'search', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', status: 'completed', declared: false } }
      yield { type: 'done' }
    } } })
    const chunks = await collect(streamBoundHarnessCoreTurn({
      binding: { runtime: core, turnInput: { sessionId: 'remote-usage', message: [{ type: 'text', text: 'Search' }] } },
      rawProviderUsageBinding: { source: 'xai-responses', provider: 'xai' },
    }))
    let metadata: Record<string, unknown> | undefined
    for (const chunk of chunks) if (chunk.type === 'metadata') metadata = mergeProviderMessageMetadata(metadata, chunk.meta)
    expect(metadata?.providerUsage).toMatchObject({ inputTokens: 6376, outputTokens: 575, totalTokens: 6951 })
    expect(metadata?.providerUsage).not.toHaveProperty('liveContextTokens')
  })
})

it('projects native Provider citations from a real Core turn into the typed live message metadata', async () => {
  const content = 'A cited answer.'
  const citations = projectAnthropicWebCitations([{ type: 'text', text: content, citations: [{ type: 'web_search_result_location', url: 'https://source.example/?q=1#part', title: 'Source', cited_text: 'Actual source text' }] }], content)
  const runtime = createHarnessCore({
    storage: createInMemoryHarnessStorage(),
    model: { async *stream() {
      yield { type: 'text_delta' as const, delta: content }
      yield { type: 'metadata' as const, metadata: { providerWebCitations: citations as unknown as JsonObject } }
      yield { type: 'done' as const, finishReason: 'stop' as const }
    } },
  })
  const output = await collect(streamBoundHarnessCoreTurn({ binding: { runtime, turnInput: { sessionId: 'native-cited-session', turnId: 'native-cited-turn', message: [{ type: 'text', text: 'Read the source' }] } } }))
  expect(output).toContainEqual({ type: 'metadata', content: '', meta: { providerWebCitations: citations } })
})

it('projects argument progress with stable tool identity and keeps native continuation Main-only', async () => {
  const execute = vi.fn(async () => ({ status: 'completed' as const, content: [] }))
  let modelTurn = 0
  const runtime = createHarnessCore({
    tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute }],
    model: { async *stream() {
      if (modelTurn++ === 0) {
        yield { type: 'tool_call_delta', callId: 'c', name: 'lookup', argumentsDelta: '{' }
        expect(execute).not.toHaveBeenCalled()
        yield { type: 'tool_call_delta', callId: 'c', argumentsDelta: '}' }
        yield { type: 'tool_call', call: { id: 'c', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'provider_continuation', continuation: {
          schemaVersion: 1, provider: 'native', protocol: 'messages', data: { signature: 'secret-native-state' },
        } }
      }
      yield { type: 'done' }
    } },
  })
  const output = await collect(streamBoundHarnessCoreTurn({
    binding: { runtime, turnInput: turnInput('progress') },
    toolCallReferenceScope: createHarnessCoreToolCallReferenceScope({
      protocol: 'anthropic-messages', sessionId: 'progress', turnId: 'turn-1',
    }),
  }))
  const toolEvents = output.filter((chunk) => chunk.type === 'tool_call_delta' || chunk.type === 'tool_call')
  expect(toolEvents).toMatchObject([
    { type: 'tool_call_delta', callId: 'c', toolName: 'lookup', argumentsDelta: '{' },
    { type: 'tool_call_delta', callId: 'c', argumentsDelta: '}' },
    { type: 'tool_call', callId: 'c', arguments: {} },
  ])
  expect(new Set(toolEvents.map((chunk) => providerToolCallIdentityKey(chunk.callId, chunk.providerToolCallRef))).size).toBe(1)
  expect(JSON.stringify(output)).not.toContain('secret-native-state')
  expect(execute).toHaveBeenCalledTimes(1)
})

function completedSession(
  id = 'session-1',
  turnId = 'turn-1',
): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id,
    revision: 1,
    createdAt: 1,
    updatedAt: 4,
    messages: [],
    turns: [{
      id: turnId,
      status: 'completed',
      startedAt: 1,
      completedAt: 4,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      outputMessageIds: ['assistant-1'],
    }],
    contextCheckpoints: [],
  }
}

function turnInput(
  sessionId = 'session-1',
  turnId = 'turn-1',
): HarnessTurnInput {
  return {
    sessionId,
    turnId,
    inputMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    message: [{ type: 'text', text: 'hello' }],
  }
}

function eventStream(events: readonly HarnessEvent[]) {
  return async function* (): AsyncGenerator<HarnessEvent> {
    for (const event of events) yield event
  }
}

function modelOnlyInput(
  overrides: Partial<Parameters<typeof isHarnessCoreModelOnlyDispatchEligible>[0]> = {},
): Parameters<typeof isHarnessCoreModelOnlyDispatchEligible>[0] {
  return {
    executionRouteKind: 'direct_model',
    providerHistoryOwnership: 'host_full',
    transcriptHistoryProvenance: 'host_history',
    hasRawHarnessModel: true,
    providerName: 'anthropic-messages',
    messages: [{ role: 'user', content: 'question' }],
    allowedTools: [],
    capabilityEntryCount: 0,
    mcpServerAssetCount: 0,
    continuation: false,
    hasCanonicalUserTurnIdentity: true,
    hasPersistedContextReplacement: false,
    requiresStructuredTools: false,
    hasDirectToolPromptProjection: false,
    hasLegacyRuntimeTaskNotificationPrompt: false,
    contextWindowStatus: 'known',
    ...overrides,
  }
}

describe('HBS raw HarnessModel boundary adapter', () => {
  it('preserves cold-request cache writes and counts retry attempts separately from tool-loop model turns', async () => {
    const session = completedSession('cache-observation-session')
    const common = { sessionId: session.id, turnId: 'turn-1', timestamp: 1 }
    const events = [
      { ...common, sequence: 1, type: 'model_started', requestId: 'sample-1', attempt: 1, modelTurn: 1, requestKind: 'session_start', afterCompaction: false },
      { ...common, sequence: 2, type: 'usage', requestId: 'sample-1', usage: { inputTokens: 20, cachedInputTokens: 0, cacheWriteInputTokens: 20 } },
      { ...common, timestamp: 86400001, sequence: 3, type: 'model_started', requestId: 'sample-2', attempt: 2, modelTurn: 1, requestKind: 'retry', afterCompaction: false },
      { ...common, sequence: 4, type: 'usage', requestId: 'sample-2', usage: { inputTokens: 25, cachedInputTokens: 10, cacheWriteInputTokens: 15 } },
      { ...common, timestamp: 86400002, sequence: 5, type: 'model_started', requestId: 'sample-3', attempt: 1, modelTurn: 2, requestKind: 'continuation', afterCompaction: true },
      { ...common, sequence: 6, type: 'usage', requestId: 'sample-3', usage: { inputTokens: 30, cachedInputTokens: 20, cacheWriteInputTokens: 5 } },
      { ...common, sequence: 7, type: 'turn_completed', finishReason: 'stop', session },
    ] as HarnessEvent[]
    const chunks = await collect(streamBoundHarnessCoreTurn({
      binding: { runtime: { runTurn: eventStream(events), getSession: async () => session }, turnInput: turnInput(session.id) },
      rawProviderUsageBinding: { source: 'anthropic-messages', provider: 'anthropic', model: 'claude-test' },
    }))
    let metadata: Record<string, unknown> | undefined
    for (const chunk of chunks) {
      if (chunk.type === 'metadata') metadata = mergeProviderMessageMetadata(metadata, chunk.meta)
    }
    const persisted = normalizeProviderMessageMetadata(JSON.parse(JSON.stringify(metadata)))
    expect(persisted?.providerUsage).toMatchObject({
      scope: 'turn', inputTokens: 75, cacheReadInputTokens: 30, cacheWriteInputTokens: 40,
      requests: [
        { requestSequence: 1, startedAt: 1, providerRequestId: 'sample-1', requestKind: 'session_start', afterCompaction: false, inputTokens: 20, cacheReadInputTokens: 0, cacheWriteInputTokens: 20 },
        { requestSequence: 2, startedAt: 86400001, providerRequestId: 'sample-2', requestKind: 'retry', afterCompaction: false, inputTokens: 25, cacheReadInputTokens: 10, cacheWriteInputTokens: 15 },
        { requestSequence: 3, startedAt: 86400002, providerRequestId: 'sample-3', requestKind: 'continuation', afterCompaction: true, inputTokens: 30, cacheReadInputTokens: 20, cacheWriteInputTokens: 5 },
      ],
    })
    expect(persisted?.providerStats?.cacheWriteInputTokens).toBe(40)
    expect(persisted?.providerUsage?.requests?.at(-1)?.cacheWriteInputTokens).toBe(5)
  })

  it('projects raw Core deltas, usage, metadata, and one terminal event', async () => {
    const session = completedSession()
    const onTurnCompleted = vi.fn()
    const events = [
      {
        sequence: 1,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 1,
        type: 'model_started',
        attempt: 1,
        modelTurn: 1,
      },
      {
        sequence: 2,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 2,
        type: 'text_delta',
        delta: 'answer',
      },
      {
        sequence: 3,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 2,
        type: 'reasoning_delta',
        delta: 'reason',
      },
      {
        sequence: 4,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 3,
        type: 'usage',
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          cachedInputTokens: 4,
          totalTokens: 12,
        },
      },
      {
        sequence: 5,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 3,
        type: 'model_metadata',
        metadata: {
          kind: 'hbs_provider_metadata',
          value: { diagnostic: 'raw-model' },
        },
      },
      {
        sequence: 6,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 4,
        type: 'turn_completed',
        finishReason: 'stop',
        session,
      },
    ] as HarnessEvent[]

    const output = await collect(streamBoundHarnessCoreTurn({
      binding: {
        runtime: {
          runTurn: eventStream(events),
          getSession: async () => session,
        },
        turnInput: turnInput(),
      },
      rawProviderUsageBinding: {
        source: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-test',
      },
      onTurnCompleted,
    }))

    expect(output).toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1 },
      { type: 'text', content: 'answer' },
      { type: 'thinking', content: 'reason' },
      expect.objectContaining({
        type: 'metadata',
        meta: expect.objectContaining({
          providerUsage: expect.objectContaining({
            inputTokens: 10,
            outputTokens: 2,
            cacheReadInputTokens: 4,
            requestSequence: 1,
          }),
        }),
      }),
      { type: 'metadata', content: '', meta: { diagnostic: 'raw-model' } },
      { type: 'done', content: '', finishReason: 'stop' },
    ])
    expect(onTurnCompleted).toHaveBeenCalledOnce()
  })

  it.each(['usage', 'model_metadata', 'final_output', 'assistant_message'] as const)('clears retry on the first %s before another visible delta', async type => {
    const session = completedSession('recover-first-packet')
    const base = { sessionId: session.id, turnId: 'turn-1', timestamp: 1, sequence: 1 }
    const restored = type === 'usage' ? { type, usage: { inputTokens: 1 } }
      : type === 'model_metadata' ? { type, metadata: { kind: 'hbs_provider_metadata', value: { handshake: true } } }
      : type === 'final_output' ? { type, output: { canonicalJson: '{}' } }
      : { type, message: { content: [{ type: 'text', text: 'hello' }] } }
    const events = [
      { ...base, type: 'retry_scheduled', attempt: 2, delayMs: 10 },
      { ...base, type: 'model_metadata', metadata: { kind: 'hbs_provider_error', value: {} } },
      { ...base, type: 'model_started', attempt: 2, modelTurn: 1 },
      { ...base, ...restored },
      { ...base, type: 'turn_completed', session, finishReason: 'stop' },
    ] as HarnessEvent[]
    let seen = 0
    const output = []
    for await (const chunk of streamBoundHarnessCoreTurn({ binding: {
      runtime: { async *runTurn() { for (const event of events) { seen++; yield event } }, getSession: async () => session },
      turnInput: turnInput(session.id),
    } })) {
      if (chunk.type === 'metadata' && chunk.meta?.providerRecovery === null) output.push(seen)
    }
    expect(output).toEqual([4])
  })

  it('projects a scheduled Core retry through normalized Provider metadata', async () => {
    const session = completedSession('retry-session')
    const events = [{
      sequence: 1,
      sessionId: session.id,
      turnId: 'turn-1',
      timestamp: 1,
      type: 'model_started',
      attempt: 1,
      modelTurn: 1,
    }, {
      sequence: 2,
      sessionId: session.id,
      turnId: 'turn-1',
      timestamp: 2,
      type: 'retry_scheduled',
      attempt: 2,
      delayMs: 7,
      code: 'overloaded',
    }, {
      sequence: 3,
      sessionId: session.id,
      turnId: 'turn-1',
      timestamp: 9,
      type: 'model_started',
      attempt: 2,
      modelTurn: 1,
    }, {
      sequence: 4,
      sessionId: session.id,
      turnId: 'turn-1',
      timestamp: 10,
      type: 'text_delta',
      delta: 'recovered',
    }, {
      sequence: 5,
      sessionId: session.id,
      turnId: 'turn-1',
      timestamp: 11,
      type: 'turn_completed',
      finishReason: 'stop',
      session,
    }] as HarnessEvent[]

    const output = await collect(streamBoundHarnessCoreTurn({
      binding: {
        runtime: {
          runTurn: eventStream(events),
          getSession: async () => session,
        },
        turnInput: turnInput(session.id),
      },
    }))

    expect(output).toEqual([{ type: 'attempt_started', content: '', modelTurn: 1, attempt: 1 }, {
      type: 'metadata',
      content: '',
      meta: {
        providerStats: {
          source: 'harness_core',
          summary: 'Model attempt 2 scheduled after 7 ms.',
          phase: 'model_retry',
          runtimeStatus: 'retry_scheduled',
          status: 'overloaded',
          durationMs: 7,
        },
        providerRecovery: { status: 'waiting', attempt: 2, turnSequence: 1, retryAt: 9, code: 'overloaded' },
      },
    }, { type: 'attempt_started', content: '', modelTurn: 1, attempt: 2 }, { type: 'metadata', content: '', meta: { providerRecovery: { status: 'retrying', attempt: 2, turnSequence: 1 } } },
    { type: 'metadata', content: '', meta: { providerRecovery: null } }, { type: 'text', content: 'recovered' }, {
      type: 'done',
      content: '',
      finishReason: 'stop',
    }])
    const retryChunk = output[1]
    expect(retryChunk?.type).toBe('metadata')
    if (retryChunk?.type !== 'metadata') throw new Error('Expected retry metadata.')
    expect(normalizeProviderMessageMetadata(retryChunk.meta)).toEqual(retryChunk.meta)
  })

  it('scopes identical tool call ids to their exact Core model turn', async () => {
    const session = completedSession('scoped-session')
    const call = {
      id: 'reused-call',
      name: 'lookup',
      arguments: { value: 1 },
      argumentsJson: '{"value":1}',
    }
    const events = [
      {
        sequence: 1,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 1,
        type: 'model_started',
        attempt: 1,
        modelTurn: 1,
      },
      {
        sequence: 2,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 2,
        type: 'tool_call',
        call,
      },
      {
        sequence: 3,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 2,
        type: 'tool_result',
        call,
        result: {
          status: 'completed',
          content: [{ type: 'text', text: 'first' }],
          metadata: { reasonCode: 'host_execution_recorded' },
        },
      },
      {
        sequence: 4,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 3,
        type: 'model_started',
        attempt: 1,
        modelTurn: 2,
      },
      {
        sequence: 5,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 3,
        type: 'tool_call',
        call,
      },
      {
        sequence: 6,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 3,
        type: 'tool_result',
        call,
        result: {
          status: 'completed',
          content: [{ type: 'text', text: 'second' }],
        },
      },
      {
        sequence: 7,
        sessionId: session.id,
        turnId: 'turn-1',
        timestamp: 4,
        type: 'turn_completed',
        finishReason: 'stop',
        session,
      },
    ] as HarnessEvent[]

    const output = await collect(streamBoundHarnessCoreTurn({
      binding: {
        runtime: {
          runTurn: eventStream(events),
          getSession: async () => session,
        },
        turnInput: turnInput(session.id),
      },
      toolCallReferenceScope: createHarnessCoreToolCallReferenceScope({
        protocol: 'anthropic-messages',
        ownerIdentity: 'owner-1',
        sessionId: session.id,
        turnId: 'turn-1',
      }),
    }))
    const toolChunks = output.filter((chunk) => (
      chunk.type === 'tool_call' || chunk.type === 'tool_result'
    ))
    expect(toolChunks.map((chunk) => chunk.providerToolCallRef?.turnSequence))
      .toEqual([1, 1, 2, 2])
    const keys = toolChunks.map((chunk) => providerToolCallIdentityKey(
      chunk.callId,
      chunk.providerToolCallRef,
    ))
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).toBe(keys[3])
    expect(keys[0]).not.toBe(keys[2])
    expect(output.filter((chunk) => chunk.type === 'tool_result').map((chunk) => chunk.result))
      .toEqual(['first', 'second'])
    expect(JSON.stringify(output)).not.toContain('host_execution_recorded')
    expect(output.some((chunk) => chunk.type === 'runtime_capability_execution')).toBe(false)
  })

  it('notifies the Host of cancellation after Core preserves partial output despite terminal metadata failure', async () => {
    const metadataError = new Error('terminal metadata unavailable')
    const runtime = createHarnessCore({
      storage: createInMemoryHarnessStorage(),
      tools: [],
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'partial answer' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const onTurnCancelled = vi.fn()
    const onTurnFailed = vi.fn()
    const onTurnCompleted = vi.fn()
    const stream = streamBoundHarnessCoreTurn({
      binding: {
        runtime,
        turnInput: {
          ...turnInput(),
          assistantMetadata: { source: 'host-baseline' },
          resolveTerminalAssistantMetadata() { throw metadataError },
        },
      },
      onTurnCancelled,
      onTurnFailed,
      onTurnCompleted,
    })

    await expect(stream.next()).resolves.toMatchObject({ value: { type: 'attempt_started' } })
    await expect(stream.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'text', content: 'partial answer' },
    })
    await expect(stream.return(undefined)).rejects.toThrow(metadataError)

    const session = await runtime.getSession('session-1')
    expect(session).toMatchObject({
      turns: [{
        status: 'cancelled',
        assistantMessageId: 'assistant-1',
        outputMessageIds: ['assistant-1'],
      }],
      messages: [
        { role: 'user' },
        {
          id: 'assistant-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'partial answer' }],
          metadata: { source: 'host-baseline', incomplete: true },
        },
      ],
    })
    expect(onTurnCancelled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'turn_cancelled', session,
    }))
    expect(onTurnFailed).not.toHaveBeenCalled()
    expect(onTurnCompleted).not.toHaveBeenCalled()
  })

  it('reconciles a durable terminal when the Core event stream closes early', async () => {
    const terminalSession: HarnessSessionSnapshot = {
      ...completedSession('reconciled-session'),
      turns: [{
        id: 'turn-1',
        status: 'cancelled',
        startedAt: 1,
        completedAt: 3,
        inputMessageId: 'user-1',
        assistantMessageId: 'assistant-1',
        outputMessageIds: [],
      }],
    }
    const onTurnCancelled = vi.fn()
    const events = [{
      sequence: 1,
      sessionId: terminalSession.id,
      turnId: 'turn-1',
      timestamp: 1,
      type: 'turn_started',
      inputMessage: {
        id: 'user-1',
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
        createdAt: 1,
      },
    }] as HarnessEvent[]

    await collect(streamBoundHarnessCoreTurn({
      binding: {
        runtime: {
          runTurn: eventStream(events),
          getSession: async () => terminalSession,
        },
        turnInput: turnInput(terminalSession.id),
      },
      onTurnCancelled,
    }))

    expect(onTurnCancelled).toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_cancelled',
      sessionId: terminalSession.id,
      turnId: 'turn-1',
      session: expect.objectContaining({ revision: 1 }),
    }))
  })

  it('charges each image with the fixed HBS upper bound', () => {
    const accounting = {
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
      imageTokenEstimate: 1,
    }
    const estimate = (imageCount: number) => (
      HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR.estimateInputTokens({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'map' },
            ...Array.from({ length: imageCount }, () => ({
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                mediaType: 'image/png' as const,
                data: ONE_PIXEL_PNG_BASE64,
              },
            })),
          ],
        }],
        context: [],
        tools: [],
        accounting,
      })
    )

    const marginalImageTokens = estimate(2) - estimate(1)
    expect(marginalImageTokens).toBeGreaterThanOrEqual(
      HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    )
    expect(marginalImageTokens).toBeLessThan(
      HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND + 100,
    )
  })

  it('uses Provider/model image policies only for Core planning', () => {
    const accounting = {
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
      imageTokenEstimate: 99_999,
    }
    const input = (
      images: HarnessInputTokenEstimation['messages'][number]['content'],
    ): HarnessInputTokenEstimation => ({
      messages: [{ role: 'user', content: images }],
      context: [],
      tools: [],
      accounting,
    })
    const imageAllowance = (
      provider: string,
      model: string,
      estimation: HarnessInputTokenEstimation,
    ) => {
      const estimator = createHbsHarnessCorePlanningInputTokenEstimator({ provider, model })
      const baseline = estimator.estimateInputTokens({ ...estimation, messages: estimation.messages.map(message => ({
        ...message, content: message.content.filter(part => part.type !== 'image'),
      })) })
      return estimator.estimateInputTokens(estimation) - baseline
    }
    const oneImage = input([{
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
    }])

    expect(imageAllowance('xai', 'grok-4', oneImage)).toBe(765)
    expect(imageAllowance('custom', 'future-vision-model', oneImage))
      .toBe(RUNTIME_PROMPT_RESIZED_IMAGE_TOKEN_ESTIMATE)

    const gptImages = input([{
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
      detail: 'low',
    }, {
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 },
      detail: 'high',
      width: 64,
      height: 32,
    }])
    expect(imageAllowance('openai', 'gpt-6', gptImages)).toBe(2 + 3)
    expect(imageAllowance('openai', 'gpt-5.6', gptImages)).toBe(2 + 3)
    const unresolved = input([{
      type: 'image', detail: 'original',
      source: { type: 'base64', mediaType: 'image/png', get data(): string { throw new Error('lazy bytes read') } },
    }, {
      type: 'image', detail: 'high',
      source: { type: 'url', url: 'https://images.example.test/photo.png' },
    }])
    expect(imageAllowance('openai-codex', 'gpt-6.3-astra', unresolved)).toBe(36_000 + 3_000)
  })

  it('reports missing dimensions only for size-sensitive estimates, once per planner without reading lazy bytes', () => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const estimator = createHbsHarnessCorePlanningInputTokenEstimator({
        provider: 'openai', model: 'gpt-6.3-astra', sessionId: 'private-session',
      })
      const input = (content: HarnessInputTokenEstimation['messages'][number]['content']): HarnessInputTokenEstimation => ({
        messages: [{ role: 'user', content }], context: [], tools: [],
        accounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 10_000 },
      })
      const image = { type: 'image', detail: 'original', name: 'private-file',
        source: { type: 'url', url: 'https://private.invalid/image' } } as const
      const lazy = { ...image, source: { type: 'base64', mediaType: 'image/png',
        get data(): string { throw new Error('unexpected hydration') } } } as const
      const baseline = estimator.estimateInputTokens(input([]))
      expect(estimator.estimateInputTokens(input([{ ...lazy, width: 1600, height: 896 }])) - baseline).toBe(1680)
      estimator.estimateInputTokens(input([{ ...image, source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 } }]))
      createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'google', model: 'gemini-4-neon', sessionId: 's' })
        .estimateInputTokens(input([image]))
      expect(log).not.toHaveBeenCalled()
      for (let pass = 0; pass < 2; pass++) expect(estimator.estimateInputTokens(input([image, lazy])) - baseline).toBe(72_000)
      expect(log).toHaveBeenCalledTimes(1)
      expect(projectDiagnostic({ ...log.mock.calls[0]![0], time: 1 })).toMatchObject({
        kind: 'image_estimate_fallback', session: diagnosticKey('private-session'),
        missingImageDimensions: 2, estimatedImageTokens: 72_000,
      })
      expect(JSON.stringify(log.mock.calls)).not.toContain('private')
    } finally { log.mockRestore() }
  })

  it('does not count Base64 payload length as planning text', () => {
    const estimator = createHbsHarnessCorePlanningInputTokenEstimator({
      provider: 'xai',
      model: 'grok-4',
    })
    const estimate = (data: string) => estimator.estimateInputTokens({
      messages: [{
        role: 'user',
        content: [{
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data },
        }],
      }],
      context: [],
      tools: [],
      accounting: {
        approximateCharactersPerToken: 4,
        messageOverheadTokens: 4,
        imageTokenEstimate: 99_999,
      },
    })

    expect(estimate(ONE_PIXEL_PNG_BASE64.repeat(100)))
      .toBe(estimate(ONE_PIXEL_PNG_BASE64))
  })

  it('keeps Gemini compaction planning monotonic across the CLI large-text shortcut', () => {
    const plan = createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'custom', model: 'google/gemini-4-hydrogen' })
    const accounting = { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 0 }
    const text = '汉'.repeat(100_000)
    expect(plan.estimateTextTokens(text, accounting)).toBe(150_000)
    expect(plan.estimateTextTokens(text + '汉', accounting)).toBe(150_001)
  })

  it('uses the existing UTF-8 upper bound for every named raw transport', () => {
    const input: HarnessInputTokenEstimation = {
      systemPrompt: 'Follow the tool contract.',
      messages: [{ role: 'user', content: [{ type: 'text', text: '查找科室' }] }],
      context: [{
        id: 'location',
        content: [{ type: 'text', text: 'building=A' }],
      }],
      tools: [{
        name: 'lookup_location',
        description: 'Look up one location.',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
        },
      }],
      accounting: {
        approximateCharactersPerToken: 4,
        messageOverheadTokens: 4,
        imageTokenEstimate: 1,
      },
    }
    const expectedInputTokens = UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR
      .estimateInputTokens(input)
    const expectedTextTokens = UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR
      .estimateTextTokens('查找科室', input.accounting)

    for (const providerName of [
      'openai-codex-oauth',
      'openai-compatible-openai',
      'openai-compatible-deepseek',
      'openai-compatible-google',
      'openai-compatible-custom',
      'future-user-transport',
      'claude-code-sdk',
    ]) {
      const estimator = resolveHbsHarnessCoreInputTokenEstimator(providerName)
      expect(estimator?.estimateInputTokens(input)).toBe(expectedInputTokens)
      expect(estimator?.estimateTextTokens('查找科室', input.accounting)).toBe(expectedTextTokens)
    }
    expect(resolveHbsHarnessCoreInputTokenEstimator('openai-compatible-'))
      .toBe(HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR)
    expect(resolveHbsHarnessCoreInputTokenEstimator(undefined)).toBeUndefined()
    expect(resolveHbsHarnessCoreInputTokenEstimator('  ')).toBeUndefined()
  })

  it('admits model-only turns only with an actual raw model capability', () => {
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput())).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      hasRawHarnessModel: false,
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      allowedTools: ['file_read'],
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'future-user-transport',
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      executionRouteKind: 'external_agent',
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      contextWindowStatus: 'unknown',
    }))).toBe(true)
  })

  it('rejects only legacy notification prompt overlays, not projected Core context', () => {
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      hasLegacyRuntimeTaskNotificationPrompt: false,
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      hasLegacyRuntimeTaskNotificationPrompt: true,
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      hasLegacyRuntimeTaskNotificationPrompt: undefined,
    }))).toBe(true)
  })

  it('uses only the current user tail after observing Core ownership', () => {
    const messages = [{
      role: 'assistant' as const,
      content: '',
      toolCalls: [{
        id: 'historical-call',
        name: 'read',
        arguments: { path: 'notes.txt' },
        status: 'completed' as const,
        result: 'historical result',
      }],
    }, {
      role: 'user' as const,
      content: 'continue without tools',
    }]
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages,
      transcriptHistoryProvenance: 'host_history',
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages,
      transcriptHistoryProvenance: 'observed_core_v1',
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [...messages.slice(0, -1), {
        role: 'user',
        content: 'invalid current tail',
        toolCalls: [{
          id: 'current-call',
          name: 'read',
          arguments: {},
          status: 'pending',
        }],
      }],
      transcriptHistoryProvenance: 'observed_core_v1',
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [...messages, { role: 'assistant', content: 'not a current user tail' }],
      transcriptHistoryProvenance: 'observed_core_v1',
    }))).toBe(false)
  })

  it('admits supported image projections without requiring a token upper bound', () => {
    const imageMessage = {
      role: 'user' as const,
      content: 'Where am I?',
      images: [promptImage()],
    }
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [imageMessage],
      providerVisionCapability: 'supported',
      providerImageMediaTypes: ['image/png'],
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'openai-codex-oauth',
      messages: [imageMessage],
      providerVisionCapability: 'supported',
      providerImageMediaTypes: ['image/png'],
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'xai-responses',
      messages: [imageMessage],
      providerVisionCapability: 'supported',
      providerImageMediaTypes: ['image/png'],
      providerImageTokenUpperBound: undefined,
    }))).toBe(true)
  })

  it('admits unknown image capability with an exact wire media subset', () => {
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [{
        role: 'user',
        content: 'Inspect this image',
        images: [promptImage()],
      }],
      providerVisionCapability: 'unknown',
      providerImageMediaTypes: ['image/png'],
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [{
        role: 'user',
        content: 'Inspect this image',
        images: [promptImage()],
      }],
      providerVisionCapability: 'unsupported',
      providerImageMediaTypes: ['image/png'],
    }))).toBe(false)
  })

  it('requires auto image detail when the OpenAI Codex model is unknown', () => {
    const imageProof = {
      providerVisionCapability: 'supported' as const,
      providerImageMediaTypes: ['image/png' as const],
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    }
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'openai-codex-oauth',
      messages: [{ role: 'user', content: 'inspect', images: [promptImage('high')] }],
      ...imageProof,
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'openai-codex-oauth',
      externalContext: [{
        id: 'map-context',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
          detail: 'original',
        }],
      }],
      ...imageProof,
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      providerName: 'openai-codex-oauth',
      messages: [{ role: 'user', content: 'inspect', images: [promptImage('auto')] }],
      externalContext: [{
        id: 'map-context',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
        }],
      }],
      ...imageProof,
    }))).toBe(true)
  })

  it('keeps new-upload count limits out of admitted current-user and external context', () => {
    const imageProof = {
      providerVisionCapability: 'supported' as const,
      providerImageMediaTypes: ['image/png' as const],
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    }
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      messages: [{
        role: 'user',
        content: 'inspect all maps',
        images: Array.from({ length: 8 }, () => promptImage()),
      }],
      externalContext: [{
        id: 'ninth-map',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
        }],
      }],
      ...imageProof,
    }))).toBe(true)
  })

  it('applies the same image admission proof to external context', () => {
    const externalContext = [{
      id: 'map-context',
      content: [{
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          mediaType: 'image/png',
          data: ONE_PIXEL_PNG_BASE64,
        },
        detail: 'auto' as const,
        width: 1,
        height: 1,
      }],
    }]
    const imageProof = {
      providerVisionCapability: 'supported' as const,
      providerImageMediaTypes: ['image/png' as const],
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
    }

    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      externalContext,
      ...imageProof,
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      externalContext,
      ...imageProof,
      providerImageTokenUpperBound: undefined,
    }))).toBe(true)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      externalContext,
      ...imageProof,
      providerImageMediaTypes: ['image/jpeg'],
    }))).toBe(false)
    expect(isHarnessCoreModelOnlyDispatchEligible(modelOnlyInput({
      externalContext: [{
        id: 'remote-map',
        content: [{
          type: 'image',
          source: { type: 'url', url: 'https://example.test/map.png', mediaType: 'image/png' },
        }],
      }],
      ...imageProof,
    }))).toBe(false)
  })

  it('admits one exact issued Host tool binding and rejects set drift', () => {
    const base = {
      ...modelOnlyInput({
        messages: [{ role: 'user', content: 'read it' }],
        allowedTools: ['file_read', 'glob_files'],
      }),
      capabilityNames: ['file_read', 'glob_files'],
      mcpServerAssetCount: 0,
      hasIssuedHostToolBinding: true,
    }
    expect(isHarnessCoreHostToolDispatchEligible(base)).toBe(true)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...base,
      providerName: 'openai-compatible-deepseek',
    })).toBe(true)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...base,
      hasRawHarnessModel: false,
    })).toBe(false)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...base,
      capabilityNames: ['file_read'],
    })).toBe(false)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...base,
      allowedTools: ['file_read', 'file_read'],
    })).toBe(false)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...base,
      mcpServerAssetCount: 1,
    })).toBe(false)
    const withHistoricalToolCall = {
      ...base,
      messages: [{
        role: 'assistant' as const,
        content: '',
        toolCalls: [{
          id: 'historical-call',
          name: 'read',
          arguments: {},
          status: 'completed' as const,
          result: 'done',
        }],
      }, ...base.messages],
    }
    expect(isHarnessCoreHostToolDispatchEligible(withHistoricalToolCall)).toBe(false)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...withHistoricalToolCall,
      transcriptHistoryProvenance: 'observed_core_v1',
    })).toBe(true)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...withHistoricalToolCall,
      transcriptHistoryProvenance: 'observed_core_v1',
      capabilityNames: ['file_read'],
    })).toBe(false)
  })

  it.each([
    ['gpt-6.2-sol', 'high', true],
    ['gpt-6.2-sol', 'original', true],
    ['gpt-6.2-sol', 'low', true],
    ['gpt-5.4', 'high', true],
    ['gpt-5.5', 'original', true],
    ['gpt-5.6-sol', 'low', false],
    ['gpt-daybreak', 'original', true],
    ['codex-auto-review', 'original', true],
    ['gpt-4o', 'high', false],
    [undefined, 'high', false],
    [undefined, 'auto', true],
  ] as const)('uses the same Codex image capability for %s at %s with and without Host tools', (providerModelId, detail, expected) => {
    const input = modelOnlyInput({
      providerName: 'openai-codex-oauth', providerModelId,
      providerVisionCapability: 'supported', providerImageMediaTypes: ['image/png'],
      messages: [{ role: 'user', content: 'inspect', images: [promptImage(detail)] }],
    })
    expect(isHarnessCoreModelOnlyDispatchEligible(input)).toBe(expected)
    expect(isHarnessCoreHostToolDispatchEligible({
      ...input, allowedTools: ['file_read'], capabilityNames: ['file_read'], hasIssuedHostToolBinding: true,
    })).toBe(expected)
  })

  it('establishes the image bound only for verified official raw transports', () => {
    expect(resolveHbsHarnessCoreImageTokenUpperBound({
      providerName: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      endpoint: 'https://api.anthropic.com',
    })).toBe(HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND)
    expect(resolveHbsHarnessCoreImageTokenUpperBound({
      providerName: 'openai-codex-oauth',
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      endpoint: 'https://chatgpt.com/backend-api',
    })).toBe(HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND)
    expect(resolveHbsHarnessCoreImageTokenUpperBound({
      providerName: 'openai-codex-oauth', provider: 'openai-codex', model: 'gpt-5.6-sol', endpoint: 'https://chatgpt.com/backend-api',
    })).toBeUndefined()
    expect(resolveHbsHarnessCoreImageTokenUpperBound({
      providerName: 'openai-codex-oauth',
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      endpoint: 'https://proxy.example.test/v1',
    })).toBeUndefined()
    expect(resolveHbsHarnessCoreImageTokenUpperBound({
      providerName: 'xai-responses',
      provider: 'xai',
      model: 'grok-4',
      endpoint: 'https://api.x.ai',
    })).toBeUndefined()
  })

  it('estimates non-zero planning tokens for Gemini 4 native Office, CSV, audio, and video file parts', () => {
    const estimator = createHbsHarnessCorePlanningInputTokenEstimator({
      provider: 'google',
      model: 'gemini-4-hydrogen',
    })
    const base = estimator.estimateInputTokens({
      systemPrompt: undefined,
      tools: [],
      messages: [],
      context: [],
      accounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 0, imageTokenEstimate: 10_000 },
    })
    const withFiles = estimator.estimateInputTokens({
      systemPrompt: undefined,
      tools: [],
      messages: [{
        role: 'user',
        content: [
          {
            type: 'file',
            name: 'deck.pptx',
            detail: 'high',
            source: { type: 'url', url: 'hongbaoshu://stored-file/f1', mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
            slice: { pages: { startPage: 1, endPage: 3 } },
          },
          {
            type: 'file',
            name: 'clip.mp3',
            source: { type: 'url', url: 'hongbaoshu://stored-file/f2', mediaType: 'audio/mp3' },
            slice: { audio: { startOffsetSeconds: 0, endOffsetSeconds: 10 } },
          },
          {
            type: 'file',
            name: 'demo.mp4',
            detail: 'low',
            source: { type: 'url', url: 'hongbaoshu://stored-file/f3', mediaType: 'video/mp4' },
            slice: { video: { startOffsetSeconds: 0, endOffsetSeconds: 10, fps: 1, contentLayers: ['frames', 'audio'] } },
          },
          {
            type: 'file',
            name: 'table.csv',
            source: { type: 'url', url: 'hongbaoshu://stored-file/f4', mediaType: 'text/csv', byteLength: 8_000 },
          },
        ],
      }],
      context: [],
      accounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 0, imageTokenEstimate: 10_000 },
    })
    // 3 pages * 1120 + 10s * 32 + 10s * (1 * 70 + 32) + max(1120, 8000 / 4) = 3360 + 320 + 1020 + 2000 = 6700
    expect(withFiles - base).toBe(6_700)
  })
})
