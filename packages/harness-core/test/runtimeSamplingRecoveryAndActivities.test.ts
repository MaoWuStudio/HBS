// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createHarnessSessionBranchSnapshot,
  createInMemoryHarnessStorage,
  decodeHarnessSessionSnapshot,
  planHarnessSessionRegenerate,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessProviderActivity,
  type HarnessProviderContinuation,
  type HarnessTool,
} from '../src/index.js'
import { collectEvents, scriptedModel, text } from './support/harnessTestHelpers.js'

const continuation: HarnessProviderContinuation = {
  schemaVersion: 1,
  provider: 'test',
  protocol: 'native',
  data: { encrypted: 'private-native-state' },
}
const activity = (id: string, status: HarnessProviderActivity['status']): HarnessProviderActivity => ({
  id,
  nativeId: id,
  tool: 'web_search',
  provider: 'test',
  protocol: 'native',
  declared: true,
  query: 'same query',
  status,
})
const incomplete = { status: 'incomplete' as const, reason: 'hosted_search_unfinished', retryable: true }
const saveCall = { id: 'save-1', name: 'save', arguments: {}, argumentsJson: '{}' }
const saveTool = (execute: HarnessTool['execute']): HarnessTool => ({
  name: 'save',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execute,
})
const unusedTool = (): HarnessTool => ({
  name: 'unused_lookup',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execute: () => ({ status: 'completed', content: [text('unused')] }),
})

describe('Provider activities, durable outcomes, and sampling retries', () => {
  const input = { sessionId: 'provider-activities', message: [text('Research and save the result')] }

  it('does not classify a post-stream protocol failure as an interrupted search', async () => {
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'provider_activity', activity: activity('done', 'completed') }
          yield { type: 'text_delta', delta: 'Visible result' }
          yield { type: 'done', nextAction: 'provider_continuation' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...input, hostedTools: [{ capability: 'web.search', profileId: 'test:search' }] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_continuation_missing' })
    expect((await core.getSession(input.sessionId))?.turns[0]?.outcome).toBeUndefined()
    expect((await core.getSession(input.sessionId))?.messages.at(-1)?.content).toEqual([text('Visible result')])
  })

  it('offers a checkpoint retry when a declared hosted request disconnects before any activity arrives', async () => {
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'Opening retained' }
          yield { type: 'error', code: 'connection_reset', message: 'Connection reset after the opening.', retryable: true }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...input, hostedTools: [{ capability: 'web.search', profileId: 'test:web_search' }] }))
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed',
      outcome: { status: 'incomplete', reason: 'provider_activity_interrupted', retryable: true },
    })
    const snapshot = (await core.getSession(input.sessionId))!
    expect(snapshot.messages.at(-1)?.content).toEqual([text('Opening retained')])
    expect(snapshot.turns[0]?.samplingCheckpoint?.messageIds).toEqual([snapshot.messages[0]?.id])
  })

  it.each(['unknown', 'applied'] as const)('settles interrupted hosted sampling with %s native steering', async status => {
    const storage = createInMemoryHarnessStorage()
    const model: HarnessModel = {
      async *stream() {
        const inputs = [{ id: 'additional', message: [text('Update')] }]
        if (status === 'applied') yield { type: 'text_delta', delta: 'Partial' }
        yield { type: 'steering', status: 'accepted', inputs }
        yield { type: 'steering', status, inputs }
        yield { type: 'error', code: 'openai_websocket_delivery_unknown', message: 'Disconnected', retryable: false }
      },
    }
    const events = await collectEvents(createHarnessCore({ model, storage }).runTurn({
      ...input, ...(status === 'applied' ? {} : { assistantMessageId: 'terminal' }),
      hostedTools: [{ capability: 'web.search', profileId: 'test:web_search' }],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { reason: 'provider_activity_interrupted' } })
    const snapshot = decodeHarnessSessionSnapshot((await createHarnessCore({ model, storage }).getSession(input.sessionId))!)
    expect(snapshot.turns[0]).toMatchObject({ status: 'completed', steeringMessageIds: ['additional'] })
    expect(snapshot.messages.at(-2)?.id).toBe('additional')
    expect(snapshot.messages.at(-1)).toMatchObject({
      role: 'assistant', modelVisibility: 'history_only', outcome: { status: 'incomplete' },
    })
    if (status === 'applied') expect(snapshot.messages.at(-3)?.content).toEqual([text('Partial')])
    else expect(snapshot.messages.at(-1)?.id).toBe('terminal')
  })

  it('continues from an indeterminate Host effect without rewinding the hosted sampling checkpoint', async () => {
    const execute = vi.fn(() => ({ status: 'indeterminate' as const, content: [] }))
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      tools: [saveTool(execute)],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: saveCall }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'The save outcome is unknown; I will not repeat it.' }
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...input, hostedTools: [{ capability: 'web.search', profileId: 'test:web_search' }] }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: 'tool', toolResult: { status: 'indeterminate' } })
    expect(execute).toHaveBeenCalledOnce()
    expect((await core.getSession(input.sessionId))?.turns[0]?.outcome).toBeUndefined()
  })

  it('keeps Provider observations atomic with a structured final-output contract', async () => {
    const core = createHarnessCore({
      config: { retry: { maxAttempts: 1 } },
      model: {
        capabilities: { toolCalls: true, reasoning: true, finalOutputJsonSchema: true },
        async *stream() {
          yield { type: 'text_delta', delta: 'Unvalidated answer' }
          yield { type: 'provider_activity', activity: activity('a', 'completed') }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({
      ...input,
      finalOutput: { name: 'result', jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
      context: [{ id: '', label: '', content: [text('Keep supported empty optional labels.')] }],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'final_output_missing' })
    expect(events.some((event) => event.type === 'provider_activity' || event.type === 'text_delta')).toBe(false)
    expect((await core.getSession(input.sessionId))?.messages.some((message) => message.providerActivities?.length)).toBe(false)
  })

  it('preserves consumed external context and failure evidence without replay when a hosted stream disconnects', async () => {
    const requests: HarnessModelRequest[] = []
    const sourceContext = [{ id: 'notification', content: [text('A background task already finished: use its saved result.')] }]
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'text_delta', delta: 'Opening' }
            yield { type: 'provider_activity', activity: activity('a', 'running') }
            yield { type: 'provider_continuation', continuation }
            yield { type: 'error', code: 'provider_hosted_search_unsupported', message: 'Connection failed after search began.', retryable: true }
          } else {
            expect(request.context).toEqual(sourceContext)
            expect(request.messages).toEqual(requests[0]!.messages)
            yield { type: 'done' }
          }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ ...input, context: sourceContext }))
    expect(events.some((event) => event.type === 'attempt_reset' || event.type === 'retry_scheduled')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed',
      outcome: {
        status: 'incomplete',
        reason: 'provider_activity_interrupted',
        retryable: true,
        message: '[provider_hosted_search_unsupported] Connection failed after search began.',
      },
    })
    const failed = (await core.getSession(input.sessionId))!
    expect(failed.messages.at(-1)).toMatchObject({ modelVisibility: 'history_only', providerActivities: [{ status: 'incomplete' }] })
    await collectEvents(core.runTurn({ ...input, retryOf: failed.turns[0]!.samplingCheckpoint!.requestId }))
    expect(requests).toHaveLength(2)
  })

  it('deduplicates continued activity identity, retains unfinished ordering, and enforces turn budgets / cancellation', async () => {
    let dedupStep = 0
    const dedupCore = createHarnessCore({
      model: {
        async *stream() {
          if (dedupStep++ === 0) {
            yield { type: 'provider_activity', activity: activity('a', 'waiting_for_continuation') }
            yield { type: 'provider_continuation', continuation }
            yield { type: 'done', nextAction: 'provider_continuation' }
          } else {
            yield { type: 'provider_activity', activity: activity('a', 'completed') }
            yield { type: 'provider_activity', activity: activity('a', 'completed') }
            yield { type: 'done' }
          }
        },
      },
    })
    const dedupEvents = await collectEvents(dedupCore.runTurn(input))
    expect(new Set(dedupEvents.filter((event) => event.type === 'provider_activity').map((event) => event.activity.id)).size).toBe(1)
    expect((await dedupCore.getSession(input.sessionId))?.messages.at(-1)?.providerActivities).toHaveLength(1)

    // Three unfinished activities preserve ordering across serialization without Host execution.
    const execute = vi.fn()
    const multiCore = createHarnessCore({
      tools: [saveTool(execute)],
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'I will search.' }
          for (const id of ['a', 'b', 'c']) {
            yield { type: 'provider_activity', activity: activity(id, 'running') }
            yield { type: 'provider_activity', activity: activity(id, 'incomplete') }
          }
          yield { type: 'provider_continuation', continuation }
          yield { type: 'done', finishReason: 'stop', nextAction: 'incomplete', outcome: incomplete }
        },
      },
    })
    const multiEvents = await collectEvents(multiCore.runTurn({ ...input, assistantMessageId: 'visible-answer' }))
    expect(multiEvents.at(-1)).toMatchObject({ type: 'turn_completed', outcome: incomplete })
    const snapshot = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(await multiCore.getSession(input.sessionId))))
    const assistant = snapshot.messages.at(-1)!
    expect(assistant).toMatchObject({
      id: 'visible-answer',
      content: [text('I will search.')],
      providerContinuation: continuation,
      modelVisibility: 'history_only',
    })
    expect(assistant.providerActivities).toHaveLength(3)
    expect(assistant.assistantParts?.map((part) => part.type)).toEqual(['text', 'provider_activity', 'provider_activity', 'provider_activity'])
    expect(snapshot.turns[0]?.samplingCheckpoint?.messageIds).toEqual([snapshot.messages[0]?.id])
    expect(execute).not.toHaveBeenCalled()

    // Continuation counts against maxModelTurns and stops immediately on cancellation.
    let sampling = 0
    const budgetCore = createHarnessCore({
      config: { toolLoop: { maxModelTurns: 3 } },
      model: {
        async *stream(request) {
          sampling += 1
          expect(request.requestId).toBeTruthy()
          yield { type: 'provider_activity', activity: activity('a', 'waiting_for_continuation') }
          yield { type: 'provider_continuation', continuation }
          yield { type: 'done', nextAction: 'provider_continuation' }
        },
      },
    })
    const budgetEvents = await collectEvents(budgetCore.runTurn(input))
    expect(sampling).toBe(3)
    expect(budgetEvents.filter((event) => event.type === 'model_started')).toHaveLength(3)
    expect(new Set(budgetEvents.filter((event) => event.type === 'provider_activity').map((event) => event.activity.id)).size).toBe(1)
    expect(budgetEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'model_turn_limit_exceeded' })

    const controller = new AbortController()
    const stream = vi.fn(async function* () {
      yield { type: 'provider_activity' as const, activity: activity('a', 'waiting_for_continuation') }
      yield { type: 'provider_continuation' as const, continuation }
      yield { type: 'done' as const, nextAction: 'provider_continuation' as const }
    })
    const cancelCore = createHarnessCore({ model: { stream } })
    const iterator = cancelCore.runTurn({ ...input, signal: controller.signal })[Symbol.asyncIterator]()
    let next = await iterator.next()
    while (!next.done && next.value.type !== 'provider_activity') next = await iterator.next()
    controller.abort()
    const remaining: HarnessEvent[] = []
    for (let item = await iterator.next(); !item.done; item = await iterator.next()) remaining.push(item.value)
    expect(remaining.at(-1)?.type).toBe('turn_cancelled')
    expect(stream).toHaveBeenCalledTimes(1)
    expect((await cancelCore.getSession(input.sessionId))?.messages.at(-1)?.providerActivities?.[0]?.status).toBe('cancelled')
  })

  it('retries failed sampling after reload without replaying Host tools, and skips tools on incomplete mixed responses', async () => {
    const storage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Saved once')] }))
    let sampling = 0
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (sampling++ === 0) {
          yield { type: 'tool_call', call: saveCall }
          yield { type: 'done', nextAction: 'host_tools' }
        } else if (sampling === 2) {
          yield { type: 'text_delta', delta: 'Attempt that failed' }
          yield { type: 'provider_activity', activity: activity('a', 'incomplete') }
          yield { type: 'provider_continuation', continuation }
          yield { type: 'done', nextAction: 'incomplete', outcome: incomplete }
        } else {
          expect(request.messages).toEqual(requests[1]!.messages)
          expect(request.messages.some((message) => message.providerContinuation?.data.encrypted)).toBe(false)
          expect(request.messages.some((message) => message.toolResult?.callId === 'save-1')).toBe(true)
          yield { type: 'provider_activity', activity: activity('a', 'completed') }
          yield { type: 'text_delta', delta: 'Complete answer' }
          yield { type: 'done', nextAction: 'complete' }
        }
      },
    }
    let core = createHarnessCore({ model, storage, tools: [saveTool(execute)] })
    await collectEvents(core.runTurn(input))
    const failed = (await core.getSession(input.sessionId))!
    const retryOf = failed.turns[0]!.samplingCheckpoint!.requestId
    core = createHarnessCore({ model, storage, tools: [saveTool(execute)] })
    expect((await collectEvents(core.runTurn({ ...input, retryOf }))).at(-1)?.type).toBe('turn_completed')
    const recovered = (await core.getSession(input.sessionId))!
    expect(execute).toHaveBeenCalledTimes(1)
    expect(recovered.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(recovered.messages.find((message) => message.id === failed.messages.at(-1)!.id)).toEqual(failed.messages.at(-1))
    expect(recovered.turns[1]).toMatchObject({ retryOf, inputMessageId: recovered.turns[0]?.inputMessageId })
    expect(recovered.turns[1]?.outcome).toBeUndefined()
    expect(new Set(requests.map((request) => request.requestId)).size).toBe(3)
    expect(createHarnessSessionBranchSnapshot({
      snapshot: recovered,
      boundaryMessageId: failed.messages.at(-1)!.id,
      targetSessionId: 'failed-attempt-branch',
      createdAt: recovered.updatedAt,
    }).turns).toEqual(failed.turns)
    const regenerated = planHarnessSessionRegenerate({
      snapshot: recovered,
      boundaryMessageId: recovered.messages.at(-1)!.id,
      updatedAt: recovered.updatedAt,
      signal: new AbortController().signal,
    })
    expect(regenerated.snapshot.messages).toHaveLength(1)
    expect(regenerated.snapshot.turns).toEqual([])

    // Incomplete mixed response never executes Host calls, even across retry.
    const mixedExec = vi.fn()
    let mixedSampling = 0
    const mixedCore = createHarnessCore({
      tools: [saveTool(mixedExec)],
      model: {
        async *stream(request) {
          if (mixedSampling++ === 0) {
            yield { type: 'text_delta', delta: 'Partial' }
            yield { type: 'provider_activity', activity: activity('a', 'incomplete') }
            yield { type: 'tool_call', call: saveCall }
            yield { type: 'done', nextAction: 'incomplete', outcome: incomplete }
          } else {
            expect(request.messages).toHaveLength(1)
            yield { type: 'done' }
          }
        },
      },
    })
    const mixedEvents = await collectEvents(mixedCore.runTurn({ ...input, assistantMessageId: 'answer-one' }))
    expect(mixedEvents.at(-1)).toMatchObject({ type: 'turn_completed', outcome: incomplete })
    const mixedFailed = (await mixedCore.getSession(input.sessionId))!
    expect(mixedFailed.messages.find((message) => message.toolResult)?.metadata?.executed).toBe(false)
    await collectEvents(mixedCore.runTurn({ ...input, retryOf: mixedFailed.turns[0]!.samplingCheckpoint!.requestId, assistantMessageId: 'answer-two' }))
    expect(mixedExec).not.toHaveBeenCalled()
  })

  it('recovers durable streaming observations after restart and narrows rich UI activity objects at the boundary', async () => {
    const storage = createInMemoryHarnessStorage()
    const core = createHarnessCore({
      storage,
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'Preserve this opening' }
          yield { type: 'provider_activity', activity: activity('a', 'running') }
          yield { type: 'metadata', metadata: { providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 1 } } } }
          yield { type: 'done' }
        },
      },
    })
    const iterator = core.runTurn({ ...input, assistantMessageId: 'answer' })[Symbol.asyncIterator]()
    let event = await iterator.next()
    while (!event.done && event.value.type !== 'model_metadata') event = await iterator.next()
    expect((await core.getSession(input.sessionId))?.turns[0]?.pendingAssistant?.content).toEqual([text('Preserve this opening')])
    const recovered = (await createHarnessCore({ storage, model: { async *stream() { yield { type: 'done' } } } }).recoverSession(input.sessionId))!
    expect(recovered.messages.at(-1)).toMatchObject({
      id: 'answer',
      content: [text('Preserve this opening')],
      providerActivities: [{ status: 'incomplete' }],
      modelMetadata: [{ providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search_requests: 1 } } }],
    })
    expect(recovered.turns[0]).toMatchObject({ status: 'completed', outcome: { status: 'incomplete', retryable: true } })
    expect(recovered.turns[0]?.pendingAssistant).toBeUndefined()
    await iterator.return?.().catch(() => undefined)

    // Narrow rich UI source objects and undefined optional fields cleanly.
    const narrowCore = createHarnessCore({
      model: {
        async *stream() {
          yield {
            type: 'provider_activity',
            activity: {
              schemaVersion: 1,
              id: 'google_search',
              tool: 'web_search',
              provider: 'google',
              protocol: 'google-generate-content',
              status: 'completed',
              declared: true,
              query: undefined,
              sources: [{
                id: 'web-source:https://ai.google.dev/gemini-api/docs/google-search',
                url: 'https://ai.google.dev/gemini-api/docs/google-search',
                title: 'Grounding with Google Search',
                domain: 'ai.google.dev',
                snippet: 'Connects Gemini models to real-time web content.',
                openable: true,
              }],
              details: { outputIndex: 0, errorCode: undefined },
            } as unknown as HarnessProviderActivity,
          }
          yield { type: 'text_delta', delta: 'Grounded answer.' }
          yield { type: 'done' }
        },
      },
    })
    const narrowEvents = await collectEvents(narrowCore.runTurn({ ...input, sessionId: 'narrowed-provider-activity' }))
    expect(narrowEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    const decoded = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(await narrowCore.getSession('narrowed-provider-activity'))))
    expect(decoded.messages.at(-1)?.providerActivities?.[0]).toEqual({
      id: expect.stringContaining(':google_search'),
      requestId: expect.any(String),
      tool: 'web_search',
      provider: 'google',
      protocol: 'google-generate-content',
      status: 'completed',
      declared: true,
      sources: [{
        url: 'https://ai.google.dev/gemini-api/docs/google-search',
        title: 'Grounding with Google Search',
        snippet: 'Connects Gemini models to real-time web content.',
      }],
      details: { outputIndex: 0 },
    })
  })
})

describe('request recovery boundaries and retry budgets', () => {
  const runRecovery = (core: ReturnType<typeof createHarnessCore>) =>
    collectEvents(core.runTurn({ sessionId: 'recovery', message: [text('Continue')] }))

  it('respects upstream retry delays across unlimited retries, honors explicit budgets, and rejects unclassified loops', async () => {
    let attempts = 0
    const sleep = vi.fn(async (_delayMs: number) => {})
    const unlimitedEvents = await runRecovery(createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'usage', final: false, usage: { inputTokens: 10 } }
          yield { type: 'metadata', replaySafe: true, metadata: { transport: 'waiting' } }
          if (++attempts < 5) {
            yield { type: 'error', message: 'Capacity unavailable', code: 'rate_limit', retryable: true, retryAfterMs: 7_000 }
            return
          }
          yield { type: 'text_delta', delta: 'Recovered' }
          yield { type: 'done' }
        },
      },
      config: { retry: { maxAttempts: null, jitterRatio: 0.1 } },
      runtimeServices: { sleep },
    }))
    expect(unlimitedEvents.at(-1)?.type).toBe('turn_completed')
    expect(attempts).toBe(5)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([7_000, 7_000, 7_000, 7_000])

    let cappedAttempts = 0
    const cappedEvents = await runRecovery(createHarnessCore({
      model: {
        async *stream() {
          cappedAttempts += 1
          yield { type: 'error', code: 'http_503', message: 'Provider unavailable', retryable: true }
        },
      },
      config: { retry: { maxAttempts: 2 } },
      runtimeServices: { sleep: async () => {} },
    }))
    expect(cappedAttempts).toBe(2)
    expect(cappedEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'http_503', message: 'Provider unavailable' })

    const stream = vi.fn(() => { throw new Error('Unexpected internal failure') })
    const unclassifiedEvents = await runRecovery(createHarnessCore({
      model: { stream },
      config: { retry: { maxAttempts: null } },
    }))
    expect(unclassifiedEvents.at(-1)).toMatchObject({ type: 'turn_failed', message: 'Unexpected internal failure' })
    expect(stream).toHaveBeenCalledOnce()

    // Never roll back after an accepted steering receipt even under unlimited transient retries.
    let steerAttempts = 0
    const steerEvents = await runRecovery(createHarnessCore({
      model: {
        async *stream() {
          steerAttempts += 1
          yield { type: 'text_delta', delta: 'Already visible' }
          yield { type: 'steering', status: 'accepted', inputs: [{ id: 'steer', message: [text('Update')] }] }
          yield { type: 'error', message: 'Disconnected', retryable: true }
        },
      },
      config: { retry: { maxAttempts: null } },
    }))
    expect(steerEvents.at(-1)?.type).toBe('turn_failed')
    expect(steerAttempts).toBe(1)
  })

  it('preserves validated historical image identity across a tool hop and retry', async () => {
    const images: unknown[] = []
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          images.push(request.messages.find((message) => message.role === 'user')?.content.find((part) => part.type === 'image'))
          if (images.length === 1) {
            yield { type: 'tool_call', call: { id: 'lookup', name: 'read', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (images.length === 2) {
            yield { type: 'error', code: 'rate_limit', message: 'Busy', retryable: true }
          } else {
            yield { type: 'text_delta', delta: 'Done' }
            yield { type: 'done' }
          }
        },
      },
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ content: [text('result')], status: 'completed' }) }],
      runtimeServices: { sleep: async () => {} },
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'image-retry',
      message: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }],
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(images).toHaveLength(3)
    expect(images[0]).toBeDefined()
    expect(images[1]).toBe(images[0])
    expect(images[2]).toBe(images[0])
  })

  it('caps automatic transient retries with allowUnclassified=false and resumes from the failed step via retryOf', async () => {
    const unclassifiedStream = vi.fn(() => { throw new Error('Internal adapter bug') })
    const unclassifiedEvents = await runRecovery(createHarnessCore({
      model: { stream: unclassifiedStream },
      config: { retry: { maxAttempts: 4, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1 } },
    }))
    expect(unclassifiedStream).toHaveBeenCalledOnce()
    expect(unclassifiedEvents.at(-1)).toMatchObject({ type: 'turn_failed', message: 'Internal adapter bug' })

    let step1Calls = 0
    let step2Attempts = 0
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          if (!request.messages.some((msg) => msg.role === 'tool')) {
            step1Calls += 1
            yield { type: 'tool_call', call: { id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          step2Attempts += 1
          if (step2Attempts <= 4) {
            yield { type: 'error', code: 'openai_stream_early_eof', message: 'OpenAI Responses did not complete a valid model turn.', retryable: true }
            return
          }
          yield { type: 'text_delta', delta: 'Recovered on manual retry without re-running step 1!' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [text('tool-1-output')] }) }],
      config: { retry: { maxAttempts: 4, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
      runtimeServices: { sleep: async () => {} },
    })

    const initialEvents = await collectEvents(core.runTurn({
      sessionId: 'capped-retry',
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      message: [text('Run multi-step review')],
    }))
    expect(step1Calls).toBe(1)
    expect(step2Attempts).toBe(4)
    expect(initialEvents.filter((event) => event.type === 'retry_scheduled')).toHaveLength(3)
    expect(initialEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'openai_stream_early_eof', retryable: true })

    const checkpointId = (await core.getSession('capped-retry'))!.turns.at(-1)!.samplingCheckpoint!.requestId
    const retryEvents = await collectEvents(core.runTurn({
      sessionId: 'capped-retry',
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1-retry',
      retryOf: checkpointId,
      message: [text('Run multi-step review')],
    }))
    expect(retryEvents.at(-1)?.type).toBe('turn_completed')
    expect(step1Calls).toBe(1)
    expect(step2Attempts).toBe(5)
    expect((await core.getSession('capped-retry'))!.messages.at(-1)?.content)
      .toEqual([text('Recovered on manual retry without re-running step 1!')])
  })
})

describe('Host completion extensions', () => {
  it('samples derived history context, continues with extension context, and reserves the final assistant identity', async () => {
    const historyFake = scriptedModel([[{ type: 'text_delta', delta: 'done' }, { type: 'done' }]])
    const historyCore = createHarnessCore({ model: historyFake.model })
    const receipt = { id: 'current-stage', content: [text('current')] }
    const earlier = { id: 'earlier-stage', content: [text('history')] }
    const historyEvents = await collectEvents(historyCore.runTurn({
      sessionId: 'history-context',
      message: [text('go')],
      lifecycle: {
        beforeTurn: () => [receipt],
        projectContext: ({ messages, context, messageTimeline }) => {
          expect(messageTimeline.project(1)).toBe(messages.length)
          return [earlier, ...context]
        },
      },
    }))
    expect(historyEvents.at(-1)?.type).toBe('turn_completed')
    expect(historyFake.requests[0]?.context).toEqual([earlier, receipt])
    expect((await historyCore.getSession('history-context'))?.turns[0]?.samplingCheckpoint?.context).toEqual([receipt])

    const stopFake = scriptedModel([
      [{ type: 'text_delta', delta: 'draft' }, { type: 'done' }],
      [{ type: 'text_delta', delta: 'verified' }, { type: 'done' }],
    ])
    const stopCore = createHarnessCore({ model: stopFake.model })
    const states: boolean[] = []
    const stopEvents = await collectEvents(stopCore.runTurn({
      sessionId: 'stop-extension',
      assistantMessageId: 'final-answer',
      message: [text('finish the task')],
      lifecycle: {
        beforeStop: (boundary) => {
          states.push(boundary.stopHookActive)
          return states.length === 1 ? [{ label: 'Hook', content: [text('Verify the result first.')] }] : []
        },
      },
    }))
    expect(states).toEqual([false, true])
    expect(stopFake.requests).toHaveLength(2)
    expect(stopFake.requests[1]?.context.flatMap((item) => item.content)).toContainEqual(text('Verify the result first.'))
    const session = await stopCore.getSession('stop-extension')
    expect(session?.turns).toHaveLength(1)
    expect(session?.messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(session?.messages.find((message) => message.id === 'final-answer')?.content).toEqual([text('verified')])
    expect(stopEvents.filter((event) => event.type === 'turn_completed')).toHaveLength(1)
  })

  it('respects cancellation, retains steering received during beforeStop, and skips hooks on incomplete outcomes', async () => {
    const cancelFake = scriptedModel([[{ type: 'text_delta', delta: 'draft' }, { type: 'done' }]])
    const cancelController = new AbortController()
    const cancelEvents = await collectEvents(createHarnessCore({ model: cancelFake.model }).runTurn({
      sessionId: 'cancel-stop-extension',
      message: [text('work')],
      signal: cancelController.signal,
      lifecycle: { beforeStop: () => { cancelController.abort(); return [{ content: [text('continue')] }] } },
    }))
    expect(cancelFake.requests).toHaveLength(1)
    expect(cancelEvents.some((event) => event.type === 'turn_cancelled')).toBe(true)
    expect(cancelEvents.some((event) => event.type === 'turn_completed')).toBe(false)

    const steerFake = scriptedModel([
      [{ type: 'text_delta', delta: 'draft' }, { type: 'done' }],
      [{ type: 'text_delta', delta: 'new answer' }, { type: 'done' }],
    ])
    const steerCore = createHarnessCore({ model: steerFake.model })
    let queued = false
    let delivered = false
    await collectEvents(steerCore.runTurn({
      sessionId: 'steer-stop-extension',
      message: [text('initial')],
      receiveSteering: () => (queued && !delivered ? (delivered = true, [{ id: 'new-user-input', message: [text('use the new requirement')] }]) : []),
      lifecycle: { beforeStop: () => { queued = true; return [] } },
    }))
    expect(delivered).toBe(true)
    expect(steerFake.requests[1]?.messages.flatMap((message) => message.content)).toContainEqual(text('use the new requirement'))
    expect((await steerCore.getSession('steer-stop-extension'))?.messages.filter((message) => message.id === 'new-user-input')).toHaveLength(1)

    const beforeStop = vi.fn(() => [])
    await collectEvents(createHarnessCore({
      model: scriptedModel([[{
        type: 'done',
        nextAction: 'incomplete',
        outcome: { status: 'incomplete', reason: 'output_limit', message: 'truncated', retryable: true },
      }]]).model,
    }).runTurn({ sessionId: 'incomplete-stop-extension', message: [text('work')], lifecycle: { beforeStop } }))
    expect(beforeStop).not.toHaveBeenCalled()
  })
})

describe('bounded sampling recovery (truncation, malformed calls, content filters, offline)', () => {
  const cutoff = (reason: string, prefix: string): HarnessModelEvent[] => [
    { type: 'text_delta', delta: prefix },
    { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason, retryable: true } },
  ]
  const recoveryConfig = { toolLoop: { maxContentFilterRecoveries: 2, maxTruncatedToolCallRecoveries: 3 } }

  it('recovers once with incremental split guidance on truncated tool-call arguments and bounds infinite loops', async () => {
    const requests: HarnessModelRequest[] = []
    const executedFiles: string[] = []
    const editTool: HarnessTool = {
      name: 'edit_file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: async (context) => {
        const targetPath = String(context.arguments.path)
        executedFiles.push(targetPath)
        return { status: 'completed', content: [text(`updated:${targetPath}`)] }
      },
    }
    const core = createHarnessCore({
      tools: [editTool],
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 1 } },
      model: {
        capabilities: { toolCalls: true, reasoning: true },
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'text_delta', delta: 'Attempting bulk 4-file edit.' }
            yield { type: 'tool_call_delta', callId: 'bulk-1', name: 'edit_file', argumentsDelta: '{"path":"a.md"' }
            yield { type: 'tool_call_delta', callId: 'bulk-2', name: 'edit_file', argumentsDelta: '{"path":"b.md"' }
            yield { type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'max_tokens', message: 'truncated', retryable: true } }
            return
          }
          if (requests.length === 2) {
            yield { type: 'tool_call', call: { id: 'split-1', name: 'edit_file', arguments: { path: 'a.md' }, argumentsJson: '{"path":"a.md"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'Split update completed.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })

    const events = await collectEvents(core.runTurn({
      sessionId: 'auto-split-recovery',
      assistantMessageId: 'final-assistant',
      message: [text('Update all lore files.')],
    }))
    expect(requests).toHaveLength(3)
    expect(requests[0]?.trailingUserInstruction).toBeUndefined()
    expect(requests[1]?.trailingUserInstruction).toContain('splitting the work into smaller incremental steps')
    expect(requests[2]?.trailingUserInstruction).toBeUndefined()
    expect(executedFiles).toEqual(['a.md'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(events.at(-1)).not.toHaveProperty('outcome')
    const snapshot = decodeHarnessSessionSnapshot(await core.getSession('auto-split-recovery'))
    expect(snapshot.messages.find((msg) => msg.role === 'assistant' && msg.modelVisibility === 'history_only')).toMatchObject({
      content: [text('Attempting bulk 4-file edit.')],
      finishReason: 'length',
      modelVisibility: 'history_only',
    })
    expect(snapshot.messages.at(-1)).toMatchObject({ id: 'final-assistant', content: [text('Split update completed.')], finishReason: 'stop' })

    // Bounded recovery prevents infinite loops.
    let boundedCalls = 0
    const boundedCore = createHarnessCore({
      tools: [unusedTool()],
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 1 } },
      model: {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream() {
          boundedCalls += 1
          yield { type: 'tool_call_delta', callId: `draft-${boundedCalls}`, name: 'unused_lookup', argumentsDelta: '{' }
          yield { type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'max_tokens', message: 'still too large', retryable: true } }
        },
      },
    })
    const boundedEvents = await collectEvents(boundedCore.runTurn({
      sessionId: 'bounded-auto-split-recovery',
      assistantMessageId: 'terminal-cutoff',
      message: [text('Try huge edit')],
    }))
    expect(boundedCalls).toBe(2)
    expect(boundedEvents.at(-1)).toMatchObject({
      type: 'turn_completed',
      finishReason: 'length',
      outcome: { status: 'incomplete', reason: 'max_tokens', retryable: true },
    })
    expect(decodeHarnessSessionSnapshot(await boundedCore.getSession('bounded-auto-split-recovery')).messages.at(-1))
      .toMatchObject({ id: 'terminal-cutoff', modelVisibility: 'history_only', outcome: { reason: 'max_tokens' } })
  })

  it('recovers from pure-reasoning max_tokens exhaustion and malformed_function_call after visible prose', async () => {
    const reasoningRequests: HarnessModelRequest[] = []
    const executed: string[] = []
    let reasoningAttempt = 0
    const reasoningCore = createHarnessCore({
      tools: [{
        name: 'inspect_file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        execute: (ctx) => { executed.push(String(ctx.arguments.path)); return { status: 'completed', content: [text('ok')] } },
      }],
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 2 } },
      model: {
        capabilities: { toolCalls: true, reasoning: true },
        async *stream(request) {
          reasoningRequests.push(request)
          reasoningAttempt += 1
          if (reasoningAttempt === 1) {
            yield { type: 'reasoning_delta', delta: 'Deep internal analysis consuming the entire 65536 output budget...' }
            yield { type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'max_tokens', message: 'hit 65536 limit', retryable: true } }
            return
          }
          if (reasoningAttempt === 2) {
            yield { type: 'tool_call', call: { id: 'call-after-reasoning', name: 'inspect_file', arguments: { path: 'gc.py' }, argumentsJson: '{"path":"gc.py"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'Window cleanup verified.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const reasoningEvents = await collectEvents(reasoningCore.runTurn({
      sessionId: 'pure-reasoning-max-tokens-recovery',
      assistantMessageId: 'recovered-final',
      message: [text('Debug session window GC.')],
    }))
    expect(reasoningRequests).toHaveLength(3)
    expect(reasoningRequests[1]?.trailingUserInstruction).toContain('during internal reasoning before emitting a tool call')
    expect(reasoningRequests[2]?.trailingUserInstruction).toBeUndefined()
    expect(executed).toEqual(['gc.py'])
    expect(reasoningEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })

    const malformedRequests: HarnessModelRequest[] = []
    const generatedTitles: string[] = []
    let malformedAttempt = 0
    const malformedCore = createHarnessCore({
      tools: [{
        name: 'generate_image',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false },
        execute: (ctx) => { generatedTitles.push(String(ctx.arguments.title)); return { status: 'completed', content: [text('generated')] } },
      }],
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 2 } },
      model: {
        capabilities: { toolCalls: true, reasoning: true },
        async *stream(request) {
          malformedRequests.push(request)
          malformedAttempt += 1
          if (malformedAttempt === 1) {
            yield { type: 'text_delta', delta: '已完成三张原图对比分析，下面直接生成校准后的第三轮图像。' }
            yield {
              type: 'done',
              finishReason: 'malformed_function_call',
              nextAction: 'incomplete',
              outcome: { status: 'incomplete', reason: 'malformed_function_call', message: 'Google Gemini returned a malformed function call.', retryable: true },
            }
            return
          }
          if (malformedAttempt === 2) {
            yield { type: 'tool_call', call: { id: 'call-gen-v3', name: 'generate_image', arguments: { title: '苏婉凝 v3' }, argumentsJson: '{"title":"苏婉凝 v3"}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: '第三轮图像已生成完毕。' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const malformedEvents = await collectEvents(malformedCore.runTurn({
      sessionId: 'malformed-tool-call-recovery',
      assistantMessageId: 'final-malformed-recovered',
      message: [text('对比三张立绘并生成第三轮')],
    }))
    expect(malformedRequests).toHaveLength(3)
    expect(malformedRequests[1]?.trailingUserInstruction).toContain('MALFORMED_FUNCTION_CALL')
    expect(malformedRequests[1]?.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [text('已完成三张原图对比分析，下面直接生成校准后的第三轮图像。')],
    })
    expect(generatedTitles).toEqual(['苏婉凝 v3'])
    expect(malformedEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    const malformedSnapshot = decodeHarnessSessionSnapshot(await malformedCore.getSession('malformed-tool-call-recovery'))
    expect(malformedSnapshot.messages[1]?.modelVisibility).toBeUndefined()
    expect(malformedSnapshot.messages.at(-1)).toMatchObject({ id: 'final-malformed-recovered', content: [text('第三轮图像已生成完毕。')] })
  })

  it.each(['content_filter', 'recitation'])('retains one visible prefix and removes it on the second %s interruption', async (reason) => {
    const fake = scriptedModel([cutoff(reason, 'first prefix'), cutoff(reason, 'second prefix'), cutoff(reason, 'third prefix')])
    const core = createHarnessCore({ model: fake.model, config: recoveryConfig })
    const events = await collectEvents(core.runTurn({ sessionId: reason, message: [text('Please continue')] }))
    expect(fake.requests).toHaveLength(3)
    expect(fake.requests[1]?.messages.at(-1)?.content).toEqual([text('first prefix')])
    expect(fake.requests[1]?.trailingUserInstruction).toContain(reason)
    expect(fake.requests[2]?.messages.map((message) => message.role)).toEqual(['user'])
    expect(fake.requests[2]?.trailingUserInstruction).toContain(reason === 'recitation' ? 'RECITATION' : 'again')
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { reason, retryable: false } })
    const retained = (await core.getSession(reason))!.messages.slice(1)
    expect(retained.map((message) => message.modelVisibility)).toEqual(['history_only', 'history_only', 'history_only'])
    expect(retained.slice(0, 2).every((message) => !message.outcome)).toBe(true)
  })

  it.each(['content_filter', 'max_tokens'])('refreshes the %s budget after a completed tool step', async (reason) => {
    const fake = scriptedModel([
      cutoff(reason, 'section one'),
      [{ type: 'tool_call', call: { id: 'lookup', name: 'unused_lookup', arguments: {}, argumentsJson: '{}' } }, { type: 'done' }],
      cutoff(reason, 'section two'),
      [{ type: 'text_delta', delta: ' continued' }, { type: 'done' }],
    ])
    const core = createHarnessCore({
      model: fake.model,
      tools: [unusedTool()],
      config: { toolLoop: { maxContentFilterRecoveries: 1, maxTruncatedToolCallRecoveries: 1 } },
    })
    const events = await collectEvents(core.runTurn({ sessionId: reason, message: [text('Continue')] }))
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(fake.requests[3]?.messages.at(-1)?.content).toEqual([text('section two')])
    expect(fake.requests[3]?.trailingUserInstruction).toBe(fake.requests[1]?.trailingUserInstruction)
  })

  it('waits for local connectivity without spending regular attempts, stops at window limit, and retains tentative prefix on stop', async () => {
    const offline: HarnessModelEvent = { type: 'error', message: 'DNS', retryable: true, failure: { kind: 'network_unreachable' } }
    let now = 0
    let id = 0
    const core = createHarnessCore({
      model: scriptedModel([[offline], [offline], [{ type: 'error', message: 'busy', retryable: true, retryAfterMs: 50 }], [{ type: 'done' }]]).model,
      config: { retry: { maxAttempts: 2, maxUnreachableWindowMs: 30, baseDelayMs: 10, maxDelayMs: 20 } },
      runtimeServices: { now: () => now, createId: (kind) => `${kind}-${++id}`, sleep: async (ms) => { now += ms } },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'offline', message: [text('Start')] }))
    expect(events.filter((event) => event.type === 'retry_scheduled').map((event) => [event.code, event.delayMs])).toEqual([
      ['network_unreachable', 10],
      ['network_unreachable', 20],
      ['model_error', 50],
    ])
    expect(events.at(-1)?.type).toBe('turn_completed')

    // Uninterrupted offline wait stops at maxUnreachableWindowMs.
    let stopNow = 0
    const stopCore = createHarnessCore({
      model: { async *stream() { yield { type: 'error', message: 'offline', retryable: true, failure: { kind: 'network_unreachable' } } } },
      config: { retry: { maxAttempts: 6, maxUnreachableWindowMs: 25, baseDelayMs: 10, maxDelayMs: 30 } },
      runtimeServices: { now: () => stopNow, sleep: async (ms) => { stopNow += ms } },
    })
    const stopEvents = await collectEvents(stopCore.runTurn({ sessionId: 'still-offline', message: [text('Start')] }))
    expect(stopEvents.filter((event) => event.type === 'retry_scheduled').map((event) => event.delayMs)).toEqual([10, 15])
    expect(stopEvents.at(-1)?.type).toBe('turn_failed')

    // Retains tentative visible prefix when user stops during recovery.
    const prefixCore = createHarnessCore({
      model: scriptedModel([cutoff('recitation', 'written prefix'), [{ type: 'done' }]]).model,
      config: recoveryConfig,
    })
    for await (const event of prefixCore.runTurn({ sessionId: 'stop-after-prefix', message: [text('Write')] })) {
      if (event.type === 'model_started' && event.modelTurn === 2) {
        const pending = (await prefixCore.getSession('stop-after-prefix'))?.turns.at(-1)?.pendingAssistant
        expect(pending?.content).toEqual([text('written prefix')])
        expect(pending?.modelVisibility).toBeUndefined()
        break
      }
    }
    const snapshot = await prefixCore.getSession('stop-after-prefix')
    expect(snapshot?.turns.at(-1)?.status).toBe('cancelled')
    expect(snapshot?.messages.filter((message) => message.content.some((part) => part.type === 'text' && part.text === 'written prefix'))).toHaveLength(1)
  })
})
