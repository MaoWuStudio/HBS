// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import {
  createModelCacheHint,
  createModelHarnessCompactor,
  DEFAULT_COMPACTION_SYSTEM_PROMPT,
  type HarnessCompactionRequest,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessReasoningOptions,
  type JsonObject,
} from '../src/index.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import { collectEvents, createApproxHarnessCore } from './support/harnessTestHelpers.js'

function compactionRequest(
  overrides: Partial<HarnessCompactionRequest> = {},
): HarnessCompactionRequest {
  const messages = overrides.messages ?? [{
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'How do I get there?' }],
  }]
  return {
    sessionId: 'session-1',
    turnId: 'compaction:sample-1',
    inputCapacityTokens: 4_096,
    previousSummaryMessageCount: 0,
    sourceMessageCount: messages.length,
    tokenAccounting: {
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
      imageTokenEstimate: 1_024,
    },
    inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
    context: [],
    tools: [],
    messages,
    targetTokens: 512,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('model-backed compaction', () => {
  it.each(['incomplete', 'provider_continuation'] as const)('does not install a summary when the Provider requires %s', async (nextAction) => {
    const compactor = createModelHarnessCompactor({ async *stream() {
      yield { type: 'text_delta', delta: 'Only a partial summary.' }
      yield { type: 'done', finishReason: 'stop', nextAction }
    } })
    await expect(compactor.compact(compactionRequest())).rejects.toMatchObject({ code: 'compaction_summary_incomplete' })
  })
  it('accepts native response state while keeping it outside the public summary', async () => {
    const compactor = createModelHarnessCompactor({ async *stream() {
      yield { type: 'reasoning_delta', delta: 'Public thinking' }
      yield { type: 'text_delta', delta: 'Keep this summary.' }
      yield { type: 'provider_continuation', continuation: {
        schemaVersion: 1, provider: 'native', protocol: 'responses', data: { encrypted: 'private-state' },
      } }
      yield { type: 'done', finishReason: 'stop' }
    } })
    const result = await compactor.compact(compactionRequest())
    expect(result.summary).toEqual([{ type: 'text', text: 'Keep this summary.' }])
    expect(JSON.stringify(result)).not.toContain('private-state')
  })
  it('appends optional manual focus only to the trailing summary instruction', async () => {
    const requests: HarnessModelRequest[] = []
    const compactor = createModelHarnessCompactor({ async *stream(request) {
      requests.push(request)
      yield { type: 'text_delta', delta: 'Summary' }
      yield { type: 'done', finishReason: 'stop' }
    } })
    for (const focusInstruction of [undefined, '  ', ' Keep the API contract ']) await compactor.compact(compactionRequest(focusInstruction === undefined ? {} : { focusInstruction }))
    expect(requests).toHaveLength(3)
    expect(requests[1]!.trailingUserInstruction).toBe(requests[0]!.trailingUserInstruction)
    expect(requests[0]!.internalCompactionInstruction).toBe(true)
    expect(requests[0]!.trailingUserInstruction).toContain('内部上下文压缩指令')
    expect(requests[2]!.internalCompactionInstruction).toBeUndefined()
    expect(requests[2]!.trailingUserInstruction).toBe(requests[0]!.trailingUserInstruction + '\n\n用户希望重点保留的内容：\nKeep the API contract')
    expect(requests[2]!.messages).toEqual(requests[0]!.messages)
  })
  it('keeps a custom summary prompt on the summary request', async () => {
    let captured: HarnessModelRequest | undefined
    const model: HarnessModel = { async *stream(request) { captured = request; yield { type: 'text_delta', delta: 'Tool result summary.' }; yield { type: 'done', finishReason: 'stop' } } }
    const compactor = createModelHarnessCompactor(model, { instruction: 'Keep the exact tool outcome identifiers.' })
    await compactor.compact(compactionRequest())
    expect(captured?.trailingUserInstruction).toContain('Keep the exact tool outcome identifiers.')
    expect(captured?.messages).toEqual(compactionRequest().messages)
  })

  it.each([undefined, 0, 17])('forwards public system boundary %s and treats the summary size as advisory', async (systemPromptCachePrefixLength) => {
    let captured: HarnessModelRequest | undefined
    const completeSummary = 'Keep the user prohibition, exact file path, and unresolved execution outcome.'
    const model: HarnessModel = { async *stream(request) {
      captured = request
      yield { type: 'text_delta', delta: completeSummary }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const result = await createModelHarnessCompactor(model).compact(compactionRequest({
      systemPrompt: 'Stable instructions with a session suffix.',
      ...(systemPromptCachePrefixLength === undefined ? {} : { systemPromptCachePrefixLength }),
      targetTokens: 1,
    }))
    expect(captured?.systemPromptCachePrefixLength).toBe(systemPromptCachePrefixLength)
    expect(captured?.trailingUserInstruction).toContain('约 1 tokens 以内')
    expect(captured?.trailingUserInstruction).toContain('不是硬性上限')
    expect(captured?.maxOutputTokens).toBeUndefined()
    expect(result.summary).toEqual([{ type: 'text', text: completeSummary }])
  })

  it('preserves the Provider-visible prefix and appends one compaction instruction', async () => {
    let captured: HarnessModelRequest | undefined
    const model: HarnessModel = {
      async *stream(request) {
        captured = request
        yield { type: 'text_delta', delta: 'Keep the current ' }
        yield { type: 'text_delta', delta: 'location and destination.' }
        yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 8, cachedInputTokens: 600, cacheWriteInputTokens: 200, reasoningOutputTokens: 3 } }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const compactor = createModelHarnessCompactor(model)
    const systemPrompt = 'Keep the normal session instructions byte-for-byte.'
    const context = Object.freeze([Object.freeze({
      id: 'workspace-state',
      label: 'Workspace state',
      content: Object.freeze([Object.freeze({ type: 'text' as const, text: 'branch=main' })]),
    })])
    const tools = Object.freeze([Object.freeze({
      name: 'lookup',
      description: 'Look up a durable fact.',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({ query: Object.freeze({ type: 'string' as const }) }),
        required: Object.freeze(['query']),
        additionalProperties: false,
      }),
    })])
    const messages = Object.freeze([Object.freeze({
      role: 'user' as const,
      content: Object.freeze([Object.freeze({
        type: 'text' as const,
        text: 'How do I get there?',
      })]),
    })])
    const result = await compactor.compact(compactionRequest({
      systemPrompt,
      context,
      tools,
      messages,
    }))

    expect(result.summary).toEqual([{
      type: 'text',
      text: 'Keep the current location and destination.',
    }])
    expect(captured?.systemPrompt).toBe(systemPrompt)
    expect(captured?.tools).toEqual(tools)
    expect(captured?.context).toEqual(context)
    expect(captured?.reasoning).toBeUndefined()
    expect(captured?.maxOutputTokens).toBeUndefined()
    expect(captured?.messages).toEqual(messages)
    const instructionText = captured?.trailingUserInstruction ?? ''
    expect(instructionText).toContain(DEFAULT_COMPACTION_SYSTEM_PROMPT)
    expect(captured?.cacheHint).toEqual(createModelCacheHint({
      cacheIdentity: 'session-1',
      systemPrompt,
      messages: [
        ...messages,
        {
          role: 'user',
          content: [{ type: 'text', text: instructionText }],
        },
      ],
      tools,
    }))
    expect(captured?.cacheHint.stablePrefixMessageCount).toBe(messages.length)
    expect(result.metadata).toEqual({ inputTokens: 900, outputTokens: 8, cachedInputTokens: 600, cacheWriteInputTokens: 200, reasoningOutputTokens: 3 })
  })

  it('carries an existing checkpoint summary exactly once before the appended instruction', async () => {
    let captured: HarnessModelRequest | undefined
    const model: HarnessModel = {
      async *stream(request) {
        captured = request
        yield { type: 'text_delta', delta: 'updated continuation' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const previousSummary = Object.freeze({
      role: 'system' as const,
      content: Object.freeze([Object.freeze({
        type: 'text' as const,
        text: 'previous checkpoint summary',
      })]),
    })
    const messages = Object.freeze([
      previousSummary,
      Object.freeze({
        role: 'user' as const,
        content: Object.freeze([Object.freeze({ type: 'text' as const, text: 'continue' })]),
      }),
      Object.freeze({
        role: 'assistant' as const,
        content: Object.freeze([Object.freeze({ type: 'text' as const, text: 'new evidence' })]),
      }),
    ])

    await createModelHarnessCompactor(model).compact(compactionRequest({
      messages,
      previousSummaryMessageCount: 1,
      sourceMessageCount: 2,
    }))

    expect(captured?.messages).toEqual(messages)
    expect(captured?.messages.filter((message) => (
      message.role === 'system'
      && message.content.some((part) => (
        part.type === 'text' && part.text === 'previous checkpoint summary'
      ))
    ))).toHaveLength(1)
    expect(captured?.trailingUserInstruction).toContain(DEFAULT_COMPACTION_SYSTEM_PROMPT)
  })

  it('rejects tool calls and incomplete summaries', async () => {
    const toolCallingModel: HarnessModel = {
      async *stream() {
        yield {
          type: 'tool_call',
          call: {
            id: 'call-1',
            name: 'lookup',
            arguments: {},
            argumentsJson: '{}',
          },
        }
      },
    }
    await expect(createModelHarnessCompactor(toolCallingModel).compact(
      compactionRequest(),
    )).rejects.toThrow(/requested a tool/)
  })

  it('tries the complete summary source even when its estimate exceeds planning capacity', async () => {
    let captured: HarnessModelRequest | undefined
    let sampleCount = 0
    const model: HarnessModel = {
      async *stream(request) {
        sampleCount += 1
        captured = request
        yield { type: 'text_delta', delta: 'bounded summary' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const source = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'A'.repeat(120) }] },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'B'.repeat(120) }] },
    ]

    const result = await createModelHarnessCompactor(model).compact(compactionRequest({
      inputCapacityTokens: 140,
      maxOutputTokens: 64,
      messages: source,
      sourceMessageCount: source.length,
      targetTokens: 20,
    }))

    expect(sampleCount).toBe(1)
    expect(result.coveredSourceMessageCount).toBe(2)
    expect(captured?.messages).toEqual(source)
    expect(captured?.trailingUserInstruction).toContain(DEFAULT_COMPACTION_SYSTEM_PROMPT)
    expect(captured?.maxOutputTokens).toBe(64)
  })

  it('lets the Provider accept an indivisible tool unit above the estimated capacity', async () => {
    let sampleCount = 0
    const model: HarnessModel = {
      async *stream() {
        sampleCount += 1
        yield { type: 'text_delta', delta: 'The lookup completed.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const call = {
      id: 'call-1',
      name: 'oversized',
      arguments: { value: 'x'.repeat(1_000) },
      argumentsJson: JSON.stringify({ value: 'x'.repeat(1_000) }),
    }
    const source = [{
      role: 'assistant' as const,
      content: [],
      toolCalls: [call],
    }, {
      role: 'tool' as const,
      content: [{ type: 'text' as const, text: 'result' }],
      toolResult: {
        callId: call.id,
        toolName: call.name,
        status: 'completed' as const,
        isError: false,
      },
    }]

    await expect(createModelHarnessCompactor(model).compact(compactionRequest({
      inputCapacityTokens: 150,
      messages: source,
      sourceMessageCount: source.length,
    }))).resolves.toMatchObject({ coveredSourceMessageCount: source.length })
    expect(sampleCount).toBe(1)
  })

  it('reduces only whole source groups after a factual Provider overflow', async () => {
    const requests: HarnessModelRequest[] = []
    const call = { id: 'lookup-1', name: 'lookup', arguments: {}, argumentsJson: '{}' }
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'earliest goal' }] },
      { role: 'assistant' as const, content: [], toolCalls: [call] },
      { role: 'tool' as const, content: [{ type: 'text' as const, text: 'lookup result' }],
        toolResult: { callId: call.id, toolName: call.name, status: 'completed' as const, isError: false } },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'latest correction' }] },
    ]
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'error', code: 'provider_overflow', message: 'Observed input overflow',
            failure: { kind: 'context_window_exceeded' } }
          return
        }
        yield { type: 'text_delta', delta: 'Keep the earliest goal.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const result = await createModelHarnessCompactor(model).compact(compactionRequest({ messages }))

    expect(requests.map((request) => request.messages)).toEqual([messages, messages.slice(0, 1)])
    expect(result.coveredSourceMessageCount).toBe(1)
    expect(requests[1]?.cacheHint.key).toBe(requests[0]?.cacheHint.key)
  })

  it('can shrink the carry only after the Provider rejects it together with the next group', async () => {
    const requests: HarnessModelRequest[] = []
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'earlier summary' }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'next source group' }] },
    ]
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (request.messages.length > 1) {
          yield { type: 'error', message: 'Observed overflow',
            failure: { kind: 'context_window_exceeded' } }
          return
        }
        yield { type: 'text_delta', delta: 'short carry' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const result = await createModelHarnessCompactor(model).compact(compactionRequest({
      messages, previousSummaryMessageCount: 1, sourceMessageCount: 1,
    }))

    expect(requests.map((request) => request.messages)).toEqual([messages, messages.slice(0, 1)])
    expect(result).toMatchObject({ coveredSourceMessageCount: 0, summary: [{ type: 'text', text: 'short carry' }] })
  })

  it('preserves a real overflow when the smallest complete source still fails', async () => {
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        yield { type: 'metadata', metadata: { requestId: 'provider-request-1' } }
        yield { type: 'error', code: 'provider_overflow', message: 'Exact Provider failure',
          failure: { kind: 'context_window_exceeded' } }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(compactionRequest())).rejects.toMatchObject({
      code: 'provider_overflow', message: 'Exact Provider failure',
      details: { requestId: 'provider-request-1' }, failure: { kind: 'context_window_exceeded' },
    })
    expect(requests).toHaveLength(1)
  })

  it('does not infer overflow or retry from an error message or code', async () => {
    let attempts = 0
    const model: HarnessModel = {
      async *stream() {
        attempts += 1
        yield { type: 'error', code: 'context_window_exceeded', message: 'Unclassified error', retryable: true }
      },
    }
    const messages = Array.from({ length: 4 }, () => ({
      role: 'user' as const, content: [{ type: 'text' as const, text: 'source' }],
    }))

    await expect(createModelHarnessCompactor(model).compact(compactionRequest({ messages })))
      .rejects.toMatchObject({ code: 'context_window_exceeded', message: 'Unclassified error' })
    expect(attempts).toBe(1)
  })

  it('passes the normal reasoning configuration into every overflow attempt', async () => {
    const requests: HarnessModelRequest[] = []
    const reasoning = { enabled: true, effort: 'high' as const, summary: 'auto' as const }
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          yield { type: 'error', message: 'Observed overflow', failure: { kind: 'context_window_exceeded' } }
          return
        }
        yield { type: 'text_delta', delta: 'Summary' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const messages = Array.from({ length: 2 }, () => ({
      role: 'user' as const, content: [{ type: 'text' as const, text: 'source' }],
    }))

    await createModelHarnessCompactor(model).compact(compactionRequest({ messages, reasoning }))

    expect(requests).toHaveLength(2)
    expect(requests.every((request) => request.reasoning === reasoning)).toBe(true)
  })

  it('plans a large offered history without quadratic prefix rescans', async () => {
    let sampleCount = 0
    const model: HarnessModel = {
      async *stream() {
        sampleCount += 1
        yield { type: 'text_delta', delta: 'summary' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const messages = Array.from({ length: 5_000 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: [{ type: 'text' as const, text: `m${index}` }],
    }))

    const result = await createModelHarnessCompactor(model).compact(compactionRequest({
      inputCapacityTokens: 100_000,
      messages,
      sourceMessageCount: messages.length,
      targetTokens: 32,
    }))

    expect(sampleCount).toBe(1)
    expect(result.coveredSourceMessageCount).toBe(messages.length)
  })

  it('rejects a length-truncated summary as incomplete', async () => {
    let sampleCount = 0
    const model: HarnessModel = {
      async *stream() {
        sampleCount += 1
        yield { type: 'text_delta', delta: 'truncated summary' }
        yield { type: 'done', finishReason: 'length' }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(
      compactionRequest(),
    )).rejects.toMatchObject({ code: 'compaction_summary_incomplete' })
    expect(sampleCount).toBe(1)
  })

  it('accepts a non-empty completed summary without a finish-reason allowlist', async () => {
    const model: HarnessModel = {
      async *stream() {
        yield { type: 'text_delta', delta: 'complete summary' }
        yield { type: 'done', finishReason: 'future_provider_complete' }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(
      compactionRequest(),
    )).resolves.toMatchObject({
      summary: [{ type: 'text', text: 'complete summary' }],
    })
  })

  it('awaits iterator cleanup after cancellation', async () => {
    const controller = new AbortController()
    let startNext!: () => void
    const nextStarted = new Promise<void>((resolve) => { startNext = resolve })
    let startReturn!: () => void
    const returnStarted = new Promise<void>((resolve) => { startReturn = resolve })
    let finishReturn!: () => void
    const allowReturn = new Promise<void>((resolve) => { finishReturn = resolve })
    let returnCompleted = false
    const model: HarnessModel = {
      stream() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                startNext()
                return new Promise<IteratorResult<never>>(() => undefined)
              },
              async return() {
                startReturn()
                await allowReturn
                returnCompleted = true
                return { done: true, value: undefined }
              },
            }
          },
        }
      },
    }
    const compactPromise = createModelHarnessCompactor(model).compact(compactionRequest({
      signal: controller.signal,
    }))
    let settled = false
    void compactPromise.then(
      () => { settled = true },
      () => { settled = true },
    )

    await nextStarted
    controller.abort()
    await returnStarted
    expect(settled).toBe(false)
    finishReturn()
    await expect(compactPromise).rejects.toMatchObject({ name: 'HarnessAbortError' })
    expect(returnCompleted).toBe(true)
  })

  it('awaits iterator cleanup after the model timeout', async () => {
    let returnCompleted = false
    const model: HarnessModel = {
      stream() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => new Promise<IteratorResult<never>>(() => undefined),
              async return() {
                await new Promise((resolve) => setTimeout(resolve, 5))
                returnCompleted = true
                return { done: true, value: undefined }
              },
            }
          },
        }
      },
    }

    await expect(createModelHarnessCompactor(model, {
      modelTimeoutMs: 10,
      streamCleanupMs: 100,
    }).compact(compactionRequest())).rejects.toMatchObject({ name: 'HarnessTimeoutError' })
    expect(returnCompleted).toBe(true)
  })

  it.each([false, true])('retains Provider diagnostics across successful metadata events with usage=%s', async (includeUsage) => {
    const initialMetadata = { requestManifest: { prefixHash: 'stable-prefix' }, inputTokens: 999 }
    const model: HarnessModel = { async *stream() {
      yield { type: 'metadata', metadata: initialMetadata }
      initialMetadata.requestManifest.prefixHash = 'mutated-after-observation'
      yield { type: 'metadata', metadata: { responseCapture: { status: 'captured', recordId: 'capture-1' } } }
      yield { type: 'metadata', metadata: { responseCapture: { status: 'captured', recordId: 'capture-2' } } }
      if (includeUsage) yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 80 } }
      yield { type: 'text_delta', delta: 'A complete continuation summary.' }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const result = await createModelHarnessCompactor(model).compact(compactionRequest())
    expect(result.metadata?.modelMetadata).toEqual({
      requestManifest: { prefixHash: 'stable-prefix' },
      inputTokens: 999,
      responseCapture: { status: 'captured', recordId: 'capture-2' },
    })
    expect(result.metadata?.inputTokens).toBe(includeUsage ? 100 : undefined)
    expect(result.metadata?.cachedInputTokens).toBe(includeUsage ? 80 : undefined)
    expect(JSON.stringify(result.summary)).not.toContain('capture-')
  })

  it('snapshots and retains metadata from multiple events before a later error event', async () => {
    const metadata = { kind: 'provider_error', value: { status: 429 } }
    const model: HarnessModel = {
      async *stream() {
        yield { type: 'metadata', metadata }
        metadata.value.status = 401
        yield { type: 'metadata', metadata: { requestManifest: { prefixHash: 'request-prefix' } } }
        yield {
          type: 'error',
          code: 'provider_rate_limited',
          message: 'rate limited',
          retryable: true,
        }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(compactionRequest({
      sessionId: 'metadata-snapshot',
    }))).rejects.toMatchObject({
      code: 'provider_rate_limited',
      retryable: true,
      details: { kind: 'provider_error', value: { status: 429 }, requestManifest: { prefixHash: 'request-prefix' } },
    })
  })

  it.each([
    ['non-JSON-safe object', { value: () => undefined }],
    ['array', []],
    ['null', null],
    ['primitive', 'metadata'],
  ])('fails closed immediately for %s model metadata', async (_label, invalidMetadata) => {
    const model: HarnessModel = {
      async *stream() {
        yield { type: 'metadata', metadata: invalidMetadata as unknown as JsonObject }
        yield { type: 'error', code: 'late_error', message: 'must not replace metadata failure' }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(compactionRequest({
      sessionId: 'invalid-metadata',
    }))).rejects.toMatchObject({ code: 'invalid_model_metadata' })
  })

  it('rejects events after done and awaits iterator cleanup', async () => {
    let cleanedUp = false
    const model: HarnessModel = {
      async *stream() {
        try {
          yield { type: 'text_delta', delta: 'complete summary' }
          yield { type: 'done', finishReason: 'stop' }
          yield { type: 'text_delta', delta: 'must not be accepted' }
        } finally {
          cleanedUp = true
        }
      },
    }

    await expect(createModelHarnessCompactor(model).compact(
      compactionRequest(),
    )).rejects.toMatchObject({ code: 'model_event_after_done' })
    expect(cleanedUp).toBe(true)
  })

  it.each([-1, Number.POSITIVE_INFINITY, 1.5])(
    'rejects invalid usage value %s before it can enter metadata',
    async (inputTokens) => {
      const model: HarnessModel = {
        async *stream() {
          yield { type: 'usage', usage: { inputTokens } }
          yield { type: 'text_delta', delta: 'must not be accepted' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }

      await expect(createModelHarnessCompactor(model).compact(
        compactionRequest(),
      )).rejects.toMatchObject({ code: 'invalid_model_usage' })
    },
  )

  it.each([
    ['unknown discriminant', { type: 'future_model_event' }, 'unknown_model_event'],
    ['missing discriminant', { delta: 'invalid' }, 'invalid_model_event'],
  ])('rejects an event with an %s', async (_label, invalidEvent, expectedCode) => {
    const model: HarnessModel = {
      async *stream() {
        yield invalidEvent as never
      },
    }

    await expect(createModelHarnessCompactor(model).compact(
      compactionRequest(),
    )).rejects.toMatchObject({ code: expectedCode })
  })
})

describe('compaction reasoning request parity', () => {
  const reasoningCases: readonly HarnessReasoningOptions[] = [
    { enabled: true, effort: 'high', budgetTokens: 4_096, summary: 'auto' },
    { enabled: false, effort: 'none', summary: 'none' },
  ]

  it.each(reasoningCases)('preserves manual reasoning $effort through the model boundary', async (reasoning) => {
    const requests: HarnessModelRequest[] = []
    const core = createApproxHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: 'Continue editing the identified file.' }
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(core.runTurn({
      sessionId: 'manual-reasoning',
      message: [{ type: 'text', text: 'hello' }],
      reasoning,
    }))
    await core.compactSession({ sessionId: 'manual-reasoning', reasoning })

    expect(requests).toHaveLength(2)
    expect(requests[1]?.reasoning).toEqual(requests[0]?.reasoning)
    expect(requests[1]?.reasoning).toEqual(reasoning)
    expect(Object.isFrozen(requests[1]?.reasoning)).toBe(true)
    expect(requests[1]).not.toHaveProperty('finalOutput')
  })

  it.each(reasoningCases)('preserves automatic reasoning $effort and resumes the same turn', async (reasoning) => {
    const requests: HarnessModelRequest[] = []
    const core = createApproxHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          yield {
            type: 'text_delta',
            delta: requests.length === 1 ? 'A'.repeat(500) : 'Current task: finish the requested edit.',
          }
          yield { type: 'done' }
        },
      },
      config: { context: { minimumMessagesBeforeCompaction: 2, retainRecentMessages: 1 } },
    })
    await collectEvents(core.runTurn({
      sessionId: 'auto-reasoning',
      message: [{ type: 'text', text: 'Q'.repeat(500) }],
      automaticTokenCompaction: false,
    }))
    const events = await collectEvents(core.runTurn({
      sessionId: 'auto-reasoning',
      message: [{ type: 'text', text: 'Continue the edit.' }],
      autoCompactTriggerTokens: 1,
      reasoning,
    }))

    expect(events.some((event) => event.type === 'context_compacted')).toBe(true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(3)
    expect(requests[1]?.reasoning).toEqual(reasoning)
    expect(requests[2]?.reasoning).toEqual(reasoning)
    expect(requests[1]).not.toHaveProperty('finalOutput')
  })
})
